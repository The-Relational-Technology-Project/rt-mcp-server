// Boots the built server on a spare port and checks the things a client
// depends on. Nothing here calls the commons: tools/list is local, and the
// Builder's bridge is a stub in this file.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";

const PORT = 39000 + Math.floor(Math.random() * 900);
const BASE = `http://127.0.0.1:${PORT}`;
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };
let child;

// A stand-in for the Builder's commons-bridge: one build day (BUILDJAM,
// inside Test Studio), and a record of what was shared.
const BRIDGE_PORT = PORT + 1000;
const shared = [];
const ROOM = {
  room: { key: "BUILDJAM", kind: "event", name: "Build Jam", live: true, takes_cards: true, takes_offers: true, event_date: null, place: "Outer Sunset", studio: { slug: "test", label: "Test Studio", access: "gated" } },
  wall_url: "https://example.org/show/BUILDJAM",
  gallery_url: "https://example.org/gallery?shelf=event:BUILDJAM",
  wall: [{ project_name: "Fog Line", builder_name: "Ana", submitted_via: "mcp" }],
  shelf: [{ title: "Sunset Tool Shed", summary: "A lending library" }],
  library: { sees: "studio", principles: [{ id: "p1", title: "Start with a neighbor", summary: null, body: "Not with a feature." }], items: [{ id: "i1", kind: "example", title: "Stoop Swap", summary: "Swap shelf", url: null, attribution: null, tags: [] }, { id: "i2", kind: "recipe", title: "How we name repos", summary: null, url: null, attribution: null, tags: ["repo-norms"] }] },
};
// The same studio reached by its slug alone: principles and offers, no private shelf
const SLUG_ROOM = {
  room: { key: "test", kind: "studio", name: "Test Studio", live: false, takes_cards: false, takes_offers: true, event_date: null, place: null, studio: { slug: "test", label: "Test Studio", access: "gated" } },
  wall_url: null,
  gallery_url: "https://example.org/gallery?shelf=test",
  wall: [],
  shelf: [],
  library: { sees: "shared", principles: ROOM.library.principles, items: [] },
};
const offers = [];
const bridge = createServer((req, res) => {
  // It doubles as the Builder's site, for the one document the tests read
  if (req.method === "GET") {
    if (req.url === "/knowledge/builder-repo-norms.md") { res.writeHead(200, { "content-type": "text/markdown" }); return res.end("# Repo norms for relational tech\n\nA README a neighbor can read."); }
    if (req.url === "/projects.json") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ projects: [
        { name: "Sunset Tool Shed", full_name: "a/shed", url: "https://github.com/a/shed", description: "A tool lending library", neighborhood: "Outer Sunset", tags: ["lending"], connect: { reach: "maria@example.org", reach_kind: "email", name: "Maria", about: "Ask about late returns" } },
        { name: "Fix-it Shelf", full_name: "b/fixit", url: "https://github.com/b/fixit", description: "Tool lending for one block" },
        { name: "Block Calendar", full_name: "c/cal", url: "https://github.com/c/cal", description: "Events" },
      ] }));
    }
    res.writeHead(404); return res.end("nope");
  }
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const b = JSON.parse(raw || "{}");
    const send = (status, json) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(json)); };
    if (b.action === "room") {
      const k = String(b.key).toUpperCase();
      return k === "BUILDJAM" ? send(200, ROOM) : k === "TEST" ? send(200, SLUG_ROOM) : send(404, { error: "No build day or studio goes by that key." });
    }
    if (b.action === "share") {
      shared.push(b);
      return b.event_code
        ? send(200, { ok: true, event: { code: b.event_code, name: "Build Jam" }, wall_url: ROOM.wall_url, entry: { id: "x" } })
        : send(200, { ok: true, pending: true, event: { code: "OPEN", name: "The open wall" }, wall_url: "https://example.org/show/OPEN" });
    }
    if (b.action === "offer") { offers.push(b); return send(200, { ok: true, studio: ROOM.room.studio, item: { id: "o1" } }); }
    if (b.action === "studio_item") return send(200, { item: { id: b.id, title: "How we name repos", kind: "recipe", body: "Name the repo after the place.", visibility: "studio" }, studio: ROOM.room.studio });
    send(400, { error: "Unknown action" });
  });
});

/** A JSON-RPC reply, whether it came back as JSON or as one SSE message */
async function body(res) {
  const text = await res.text();
  const data = text.split("\n").find((l) => l.startsWith("data: "));
  return JSON.parse(data ? data.slice(6) : text);
}

const rpc = (payload, extra = {}, path = "/mcp") =>
  fetch(`${BASE}${path}`, { method: "POST", headers: { ...HEADERS, ...extra }, body: JSON.stringify(payload) });

async function openSession(path = "/mcp") {
  const res = await rpc({
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } },
  }, {}, path);
  const sid = res.headers.get("mcp-session-id");
  const init = await body(res);
  await rpc({ jsonrpc: "2.0", method: "notifications/initialized" }, { "mcp-session-id": sid });
  return { sid, init, res };
}

const call = async (sid, name, args) =>
  (await body(await rpc({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name, arguments: args } }, { "mcp-session-id": sid }))).result;

before(async () => {
  await new Promise((r) => bridge.listen(BRIDGE_PORT, "127.0.0.1", r));
  child = spawn(process.execPath, ["dist/index.js"], {
    cwd: new URL("..", import.meta.url),
    env: { ...process.env, PORT: String(PORT), RTP_MCP_TRANSPORT: "http", RTP_BUILDER_BRIDGE_URL: `http://127.0.0.1:${BRIDGE_PORT}`, RTP_BUILDER_SITE_URL: `http://127.0.0.1:${BRIDGE_PORT}`, RTP_DIRECTORY_URL: `http://127.0.0.1:${BRIDGE_PORT}/projects.json` },
    stdio: "ignore",
  });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`${BASE}/health`)).ok) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server did not start");
});

after(() => { child?.kill(); bridge.close(); });

test("health reports the package version", async () => {
  const h = await (await fetch(`${BASE}/health`)).json();
  assert.equal(h.status, "ok");
  assert.equal(h.version, pkg.version);
});

test("initialize opens a session and names the same version", async () => {
  const { sid, init } = await openSession();
  assert.ok(sid);
  assert.equal(init.result.serverInfo.version, pkg.version);
});

test("every tool has a title and says whether it only reads", async () => {
  const { sid } = await openSession();
  const list = await body(await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { "mcp-session-id": sid }));
  const tools = list.result.tools;
  assert.ok(tools.length >= 19);
  for (const t of tools) {
    assert.ok(t.title, `${t.name} has no title`);
    assert.equal(typeof t.annotations?.readOnlyHint, "boolean", `${t.name} has no readOnlyHint`);
    assert.equal(typeof t.annotations?.destructiveHint, "boolean", `${t.name} has no destructiveHint`);
    assert.ok(t.name.length <= 64);
  }
  const writers = tools.filter((t) => !t.annotations.readOnlyHint).map((t) => t.name).sort();
  assert.deepEqual(writers, ["offer-to-studio", "share-build", "share-to-build-day-wall", "submit-contribution"]);
});

test("a session id the server does not know gets 404, so clients start over", async () => {
  const res = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/list" }, { "mcp-session-id": "left-over-from-before-a-deploy" });
  assert.equal(res.status, 404);
  assert.equal((await body(res)).error.code, -32001);
});

test("a request with no session that is not initialize is refused, not crashed", async () => {
  const res = await rpc({ jsonrpc: "2.0", id: 4, method: "tools/list" });
  assert.equal(res.status, 400);
  assert.ok((await fetch(`${BASE}/health`)).ok);
});

test("DELETE ends a session", async () => {
  const { sid } = await openSession();
  const del = await fetch(`${BASE}/mcp`, { method: "DELETE", headers: { ...HEADERS, "mcp-session-id": sid } });
  assert.ok(del.status < 300);
  const res = await rpc({ jsonrpc: "2.0", id: 5, method: "tools/list" }, { "mcp-session-id": sid });
  assert.equal(res.status, 404);
});

test("browser clients are allowed: CORS on the preflight and on real replies", async () => {
  const pre = await fetch(`${BASE}/mcp`, { method: "OPTIONS", headers: { origin: "https://example.org" } });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("access-control-allow-origin"), "*");
  const { res } = await openSession();
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  assert.match(res.headers.get("access-control-expose-headers") ?? "", /mcp-session-id/i);
});

test("the landing page describes this server, not an older one", async () => {
  const html = await (await fetch(`${BASE}/`)).text();
  assert.ok(html.includes(`v${pkg.version}`));
  assert.ok(!html.includes("{{"), "an unfilled placeholder is showing");
  assert.ok(html.includes("Add custom connector"));
  assert.ok(html.includes("claude mcp add --transport http"));
  assert.ok(html.includes("share-to-build-day-wall"));
});

test("the landing page counts what the server really has", async () => {
  const { sid } = await openSession();
  const prompts = (await body(await rpc({ jsonrpc: "2.0", id: 6, method: "prompts/list" }, { "mcp-session-id": sid }))).result.prompts;
  const html = await (await fetch(`${BASE}/`)).text();
  assert.ok(html.includes(`<strong>${prompts.length} prompts</strong>`), "prompt count is stale");
  for (const name of ["start-here", "find-builders", "offer-to-studio"]) assert.ok(html.includes(name));
  assert.ok(!html.includes("\u2014"), "an em dash crept into the copy");
});

test("start-here hands over the stance to tools-only clients, and the build day one in a room", async () => {
  const plain = await openSession();
  const build = (await call(plain.sid, "start-here", { neighborhood: "Outer Sunset" })).content[0].text;
  assert.match(build, /get-builder-guidance/);
  assert.match(build, /Outer Sunset/);
  const practice = (await call(plain.sid, "start-here", { mode: "practice" })).content[0].text;
  assert.match(practice, /practice guide/);
  const room = await openSession("/s/BUILDJAM/mcp");
  const day = (await call(room.sid, "start-here", {})).content[0].text;
  assert.match(day, /community build day/);
  assert.match(day, /BUILDJAM/);
});

test("unknown paths are a plain 404", async () => {
  assert.equal((await fetch(`${BASE}/nope`)).status, 404);
});

test("a room address opens a session that knows where it is", async () => {
  const { sid, init } = await openSession("/s/BUILDJAM/mcp");
  assert.ok(sid);
  assert.match(init.result.instructions, /Build Jam/);
  assert.match(init.result.instructions, /Test Studio/);
  const studio = await call(sid, "get-studio", {});
  const text = studio.content[0].text;
  assert.match(text, /Start with a neighbor/);
  assert.match(text, /Stoop Swap/);
  assert.match(text, /Sunset Tool Shed/);
  assert.match(text, /Fog Line/);
});

test("the plain address carries no room, and says how to share", async () => {
  const { sid, init } = await openSession();
  assert.match(init.result.instructions, /ask once/);
  const res = await call(sid, "get-studio", {});
  assert.equal(res.isError, true);
});

test("a room address with a key nobody holds is a 404 that says so", async () => {
  const res = await rpc({
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } },
  }, {}, "/s/NOPE/mcp");
  assert.equal(res.status, 404);
  assert.equal((await body(res)).error.code, -32002);
});

test("share-build goes to the room's wall in a room, and never without a yes", async () => {
  const { sid } = await openSession("/s/BUILDJAM/mcp");
  const before = shared.length;
  const held = await call(sid, "share-build", { project_name: "Porch Light", builder_confirmed: false });
  assert.match(held.content[0].text, /Not shared yet/);
  assert.equal(shared.length, before);
  const done = await call(sid, "share-build", { project_name: "Porch Light", builder_confirmed: true });
  assert.match(done.content[0].text, /On the wall/);
  assert.equal(shared.at(-1).event_code, "BUILDJAM");
});

test("with no room, share-build is the open wall: an email, then a link only the builder can open", async () => {
  const { sid } = await openSession();
  const before = shared.length;
  const noEmail = await call(sid, "share-build", { project_name: "Porch Light", builder_confirmed: true });
  assert.equal(noEmail.isError, true);
  assert.equal(shared.length, before);
  const sent = await call(sid, "share-build", { project_name: "Porch Light", email: "ana@example.org", builder_confirmed: true });
  assert.match(sent.content[0].text, /confirmation link/);
  assert.equal(shared.at(-1).event_code, undefined);
});

test("an offer to a studio's shelf waits for a yes, then goes to the admin's list, not the shelf", async () => {
  const { sid } = await openSession("/s/BUILDJAM/mcp");
  const held = await call(sid, "offer-to-studio", { kind: "example", title: "Porch Light", builder_confirmed: false });
  assert.match(held.content[0].text, /Not offered yet/);
  assert.equal(offers.length, 0);
  const done = await call(sid, "offer-to-studio", { kind: "example", title: "Porch Light", builder_confirmed: true });
  assert.match(done.content[0].text, /Offered by members/);
  assert.equal(offers.at(-1).key, "BUILDJAM");
  const none = await call((await openSession()).sid, "offer-to-studio", { kind: "example", title: "Porch Light", builder_confirmed: true });
  assert.equal(none.isError, true);
});

test("a studio's own address carries its principles and takes offers, and keeps the private shelf", async () => {
  const { sid, init } = await openSession("/s/test/mcp");
  assert.match(init.result.instructions, /offer-to-studio/);
  const room = (await call(sid, "get-studio", {})).content[0].text;
  assert.match(room, /Start with a neighbor/);
  assert.match(room, /kept for members/);
  assert.doesNotMatch(room, /Stoop Swap/);
  assert.match(room, /offer-to-studio/);
  const done = await call(sid, "offer-to-studio", { kind: "example", title: "Porch Light", builder_confirmed: true });
  assert.match(done.content[0].text, /Offered by members/);
  assert.equal(offers.at(-1).key, "test");
});

test("repo norms come with the room's lineage and the studio's own norms", async () => {
  const plain = await call((await openSession()).sid, "get-repo-norms", {});
  assert.match(plain.content[0].text, /A README a neighbor can read/);
  assert.doesNotMatch(plain.content[0].text, /For this build/);
  const room = await call((await openSession("/s/BUILDJAM/mcp")).sid, "get-repo-norms", {});
  const text = room.content[0].text;
  assert.match(text, /studio: "test"/);
  assert.match(text, /Built at Build Jam/);
  assert.match(text, /Name the repo after the place/);
});

test("find-builders gives a contact only for people who asked to be reachable", async () => {
  const { sid } = await openSession();
  const text = (await call(sid, "find-builders", { about: "tool lending" })).content[0].text;
  assert.match(text, /Asked to be reachable[\s\S]*Sunset Tool Shed[\s\S]*maria@example.org/);
  assert.match(text, /have not asked to be contacted[\s\S]*Fix-it Shelf/);
  assert.doesNotMatch(text, /Block Calendar/);
  const only = (await call(sid, "find-builders", { about: "tool lending", reachable_only: true })).content[0].text;
  assert.doesNotMatch(only, /Fix-it Shelf/);
});
