// Boots the built server on a spare port and checks the things a client
// depends on. Nothing here calls the commons: tools/list is local.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";

const PORT = 39000 + Math.floor(Math.random() * 900);
const BASE = `http://127.0.0.1:${PORT}`;
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };
let child;

/** A JSON-RPC reply, whether it came back as JSON or as one SSE message */
async function body(res) {
  const text = await res.text();
  const data = text.split("\n").find((l) => l.startsWith("data: "));
  return JSON.parse(data ? data.slice(6) : text);
}

const rpc = (payload, extra = {}) =>
  fetch(`${BASE}/mcp`, { method: "POST", headers: { ...HEADERS, ...extra }, body: JSON.stringify(payload) });

async function openSession() {
  const res = await rpc({
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } },
  });
  const sid = res.headers.get("mcp-session-id");
  const init = await body(res);
  await rpc({ jsonrpc: "2.0", method: "notifications/initialized" }, { "mcp-session-id": sid });
  return { sid, init, res };
}

before(async () => {
  child = spawn(process.execPath, ["dist/index.js"], {
    cwd: new URL("..", import.meta.url),
    env: { ...process.env, PORT: String(PORT), RTP_MCP_TRANSPORT: "http" },
    stdio: "ignore",
  });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`${BASE}/health`)).ok) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server did not start");
});

after(() => child?.kill());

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
  assert.ok(tools.length >= 14);
  for (const t of tools) {
    assert.ok(t.title, `${t.name} has no title`);
    assert.equal(typeof t.annotations?.readOnlyHint, "boolean", `${t.name} has no readOnlyHint`);
    assert.equal(typeof t.annotations?.destructiveHint, "boolean", `${t.name} has no destructiveHint`);
    assert.ok(t.name.length <= 64);
  }
  const writers = tools.filter((t) => !t.annotations.readOnlyHint).map((t) => t.name).sort();
  assert.deepEqual(writers, ["share-to-build-day-wall", "submit-commons-contribution"]);
});

test("initialize tells the client when to use this server", async () => {
  const { init } = await openSession();
  const text = init.result.instructions ?? "";
  assert.match(text, /neighborhood/);
  assert.match(text, /start-neighborhood-build/);
  assert.ok(text.length < 1200, "instructions sit in every turn: keep them short");
});

test("tool names carry the domain, and the front door is listed", async () => {
  const { sid } = await openSession();
  const list = await body(await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { "mcp-session-id": sid }));
  const names = list.result.tools.map((t) => t.name);
  assert.ok(names.includes("start-neighborhood-build"));
  for (const old of ["search-studio-library", "get-tool-details", "suggest-contribution", "get-prompt-seed"]) {
    assert.ok(!names.includes(old), `${old} should no longer be listed`);
  }
  for (const t of list.result.tools.filter((t) => !t.annotations.readOnlyHint)) {
    assert.match(t.description, /^Only after the builder says yes/, `${t.name} must open with the consent rule`);
  }
});

test("a call by a tool's old name still runs", async () => {
  const { sid } = await openSession();
  const call = (name) => rpc({
    jsonrpc: "2.0", id: 6, method: "tools/call",
    params: { name, arguments: { contribution_type: "story", context: "we held a block party" } },
  }, { "mcp-session-id": sid }).then(body);
  const [old, current] = [await call("suggest-contribution"), await call("draft-commons-contribution")];
  assert.ok(!old.result.isError);
  assert.match(old.result.content[0].text, /Builder Story/);
  assert.equal(old.result.content[0].text, current.result.content[0].text);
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

test("unknown paths are a plain 404", async () => {
  assert.equal((await fetch(`${BASE}/nope`)).status, 404);
});
