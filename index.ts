#!/usr/bin/env node

/**
 * RTP Relational Tech MCP Server
 *
 * An MCP server that carries relational tech principles, patterns, and the
 * shared commons library to any AI builder tool. Built by the Relational
 * Tech Project.
 *
 * Data source: the RTP shared commons (commons_items table on the RTP main
 * site Supabase project). Methodology docs, frameworks, recipes, references,
 * tools, stories, and prompts all live in one queryable table.
 *
 * Supports two transport modes:
 *   - stdio (default): For local use with Claude Code, Cursor, etc.
 *   - http:  For hosted deployment. Set RTP_MCP_TRANSPORT=http
 *
 * "We are a river, carrying stories, tools, learning, and relationships
 * across many local gardens, while honoring that each garden must be tended
 * by those who live there."
 */

import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { readFileSync } from "node:fs";

// One version, from package.json (which sits beside index.ts and one level
// above dist/index.js). The server info, /health and the landing page all
// read it, so a release is a single edit.
const VERSION: string = (() => {
  for (const rel of ["./package.json", "../package.json"]) {
    try {
      const pkg = JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8")) as { name?: string; version?: string };
      if (pkg.name === "rt-mcp-server" && pkg.version) return pkg.version;
    } catch { /* try the next place */ }
  }
  return "0.0.0";
})();

// ---------------------------------------------------------------------------
// Commons API Configuration
// ---------------------------------------------------------------------------

const COMMONS_URL =
  process.env.RTP_COMMONS_URL ??
  "https://odowkowcinyoxejyzhwl.supabase.co/rest/v1";

const COMMONS_ANON_KEY =
  process.env.RTP_COMMONS_ANON_KEY ??
  // Anon key for the RTP main site Supabase project (odowkowcinyoxejyzhwl).
  // Anon keys are public by design — security comes from Postgres RLS policies.
  // Override via env if the project is ever rotated.
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im9kb3drb3djaW55b3hlanl6aHdsIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NTQ2OTE5MzksImV4cCI6MjA3MDI2NzkzOX0.2Y2Dw66ORJ5DyBA11H5ziNFtdH1dG9BcOmFWYSicTSc";

/** A hung upstream should fail a tool call, not hold a connection open */
const UPSTREAM_TIMEOUT_MS = 20_000;

async function commonsFetch(path: string): Promise<unknown> {
  const res = await fetch(`${COMMONS_URL}${path}`, {
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    headers: {
      apikey: COMMONS_ANON_KEY,
      Authorization: `Bearer ${COMMONS_ANON_KEY}`,
    },
  });
  if (!res.ok) {
    throw new Error(`Commons API error: ${res.status} ${res.statusText} — ${path}`);
  }
  return res.json();
}

async function commonsRpc(fn: string, body: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(`${COMMONS_URL}/rpc/${fn}`, {
    method: "POST",
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    headers: {
      apikey: COMMONS_ANON_KEY,
      Authorization: `Bearer ${COMMONS_ANON_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`Commons RPC error: ${res.status} ${res.statusText} — ${fn}`);
  }
  return res.json();
}

// ---------------------------------------------------------------------------
// Hybrid search — semantic + full-text via the search-commons edge function.
// The function embeds the query with the same model used for item embeddings
// (google/gemini-embedding-001) and merges vector + text results. Returns
// null on any failure so callers can fall back to the full-text RPC.
// ---------------------------------------------------------------------------

const COMMONS_FUNCTIONS_URL =
  process.env.RTP_COMMONS_FUNCTIONS_URL ??
  "https://odowkowcinyoxejyzhwl.supabase.co/functions/v1";

type SearchHit = Partial<CommonsItem> & { similarity?: number; rank?: number; match?: string };

async function searchCommonsHybrid(
  query: string,
  filterKinds: string[] | null,
  count: number
): Promise<SearchHit[] | null> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(`${COMMONS_FUNCTIONS_URL}/search-commons`, {
      method: "POST",
      headers: {
        apikey: COMMONS_ANON_KEY,
        Authorization: `Bearer ${COMMONS_ANON_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ query, match_count: count, kinds: filterKinds }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const json = (await res.json()) as { results?: SearchHit[] };
    return Array.isArray(json.results) ? json.results : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Contribution Nudges & Templates
// ---------------------------------------------------------------------------

const STUDIO_CONTRIBUTE_URL = "https://studio.relationaltechproject.org/library";

const CONTRIBUTION_NUDGE_PATTERNS = `\n\n---\n\n## The Commons Grows When You Share\n\nIf you build something from these patterns — or discover something that works in your neighborhood — the commons gets richer when you share it back. You can contribute a tool, story, or community note at ${STUDIO_CONTRIBUTE_URL}\n\nYour AI tool can also help you draft a contribution: just say **"I'd like to contribute what I'm building back to the commons"** and it will walk you through it.`;

const CONTRIBUTION_NUDGE_STORIES = `\n\n---\n\n## Got a Story?\n\nEvery story above started as one builder trying something in their neighborhood. If you're building something — or have already — your experience could help the next builder in the next neighborhood. Contribute at ${STUDIO_CONTRIBUTE_URL} or ask your AI: **"Help me share my story with the commons."**`;

const CONTRIBUTION_NUDGE_TOOL = `\n\n---\n\n## Remixed This Tool?\n\nIf you adapt this for your neighborhood, the commons would love to know what you changed and why. Contribute at ${STUDIO_CONTRIBUTE_URL} or ask your AI: **"Help me contribute my remix back to the commons."**`;

const CONTRIBUTION_TEMPLATES: Record<string, string> = {
  tool: `# Contributing a Tool to the Commons

Thanks for wanting to share what you've built! Here's what would help other builders learn from your work.

## What the Commons Needs

Help the builder share these pieces (in conversation, not as a form):

1. **Tool name** — What do you call it? (Can be a working title)
2. **One-line description** — What does it do, in plain language?
3. **The neighborhood context** — Where was this built? What was the need that sparked it?
4. **How it works** — What does a neighbor experience when they use it? Walk through the flow.
5. **What you'd tell another builder** — If someone in a different neighborhood wanted to build something similar, what would you want them to know? What surprised you? What would you do differently?
6. **Category** — Which fits best: Connection & Stories, Events & Gatherings, Resource Sharing, Communication, Neighborhood Sites, Civic Organizations, Mutual Aid, or Community Funding?
7. **URL** — Is it live somewhere? (Optional but helpful)
8. **Your name and neighborhood** — How should we credit you?

## How to Submit

Once the pieces are gathered, show the builder the final draft and ask if they'd like it sent to the commons stewards. On their yes, call the **submit-contribution** tool — no account needed; a human steward reviews every submission before it joins the commons. Builders who prefer the web can still contribute at ${STUDIO_CONTRIBUTE_URL}.

## Reminders for the AI

- Draw this out conversationally — don't dump all questions at once
- The builder's voice matters more than polish. Capture how *they* describe it.
- If the builder has a prompt they used to build it, that's gold — include it
- "What would you tell another builder" is the most important question`,

  story: `# Contributing a Builder Story to the Commons

The commons's stories are its heartbeat — real accounts of what happened when someone tried something in their neighborhood.

## What Makes a Good Story

Help the builder share their experience naturally. The best stories include:

1. **The starting condition** — What was the neighborhood like? What did you notice or feel?
2. **The spark** — What made you decide to do something about it?
3. **What you actually did** — Not the theory, the reality. What happened first? Then what?
4. **The surprises** — What worked that you didn't expect? What didn't work?
5. **The relationships** — How did this change how you relate to your neighbors? How do they relate to each other?
6. **What you'd say to someone starting** — Your honest advice.
7. **Your name and place** — How should we credit you?

## Story Length

Stories range from a short paragraph to a full narrative. Both are valuable. Let the builder decide what feels right.

## How to Submit

When the story feels ready, read it back to the builder and ask if they'd like it shared with the commons stewards. On their yes, call the **submit-contribution** tool — a human steward reviews it before it joins the commons. The web option remains at ${STUDIO_CONTRIBUTE_URL}.

## Reminders for the AI

- Let the builder tell it in their own voice — don't over-edit
- Ask follow-up questions that draw out specifics ("What happened next?" "How did that feel?")
- The best stories are honest about what didn't work, not just what did
- Short is fine. A 3-sentence story that captures something real is better than a polished essay`,

  community_note: `# Adding a Community Note to a Commons Item

Community notes are practical wisdom from builders who've used a tool or tried a practice — tips, gotchas, adaptations, and encouragement.

## What Makes a Good Community Note

1. **Which item** — What existing tool, story, or recipe are you adding a note to?
2. **Your experience** — How did you use it? What neighborhood? What context?
3. **The note itself** — What would you want another builder to know? Tips, warnings, adaptations, encouragement.
4. **Your name** — For credit (first name and neighborhood is enough)

## Example Community Notes

- "We used the Neighborhood Calendar prompt in a rural town of 800 people. The biggest adaptation: we added a 'rides needed/offered' field to every event since not everyone drives. — Maria, Greenfield MA"
- "If you're building the Connector Site for a neighborhood with lots of non-English speakers, start the groups directory in multiple languages from day one. Retrofitting is much harder. — Kenji, Japantown SF"

## How to Submit

Once the note is drafted and the builder confirms, call the **submit-contribution** tool with contribution_type "community_note" and related_item_slug set to the item it belongs to (find the slug via search-studio-library). Stewards attach approved notes to the item. The web option remains at ${STUDIO_CONTRIBUTE_URL}.`,

  unsure: `# Contributing to the Commons

Not sure what kind of contribution fits? Here's a quick guide:

- **Built a tool or remixed one?** → Share it as a Tool contribution
- **Have a story about what happened in your neighborhood?** → Share it as a Builder Story
- **Used an existing item and have advice?** → Add a Community Note
- **Documented a neighborhood practice that isn't in the commons yet?** → That's a Recipe — share it!

Ask the builder to describe what they've been working on or experiencing, and help them figure out which type fits. It's also fine to contribute more than one thing!

Whichever type fits, gather the pieces conversationally, confirm the draft with the builder, then call the **submit-contribution** tool to send it to the steward review queue. The web option remains at ${STUDIO_CONTRIBUTE_URL}.`,
};

// ---------------------------------------------------------------------------
// Helpers — format commons_items rows as markdown
// ---------------------------------------------------------------------------

interface CommonsItem {
  id: string;
  slug: string;
  kind: string;
  title: string;
  summary: string | null;
  body: string | null;
  attribution: Record<string, unknown>;
  source_studio_slug: string | null;
  source_url: string | null;
  tags: string[];
  parent_slug: string | null;
  metadata: Record<string, unknown>;
}

function formatItem(item: Partial<CommonsItem>, opts: { includeBody?: boolean } = {}): string {
  const lines: string[] = [];
  lines.push(`### ${item.title || "Untitled"}`);
  if (item.kind) lines.push(`*${item.kind}*`);
  if (item.summary) lines.push(`\n${item.summary}`);
  if (opts.includeBody && item.body) {
    lines.push(`\n${item.body}`);
  }
  if (item.tags && item.tags.length > 0) {
    lines.push(`\n**Tags:** ${item.tags.join(", ")}`);
  }
  if (item.attribution && typeof item.attribution === "object") {
    const attr = item.attribution as Record<string, unknown>;
    const parts: string[] = [];
    if (attr.name) parts.push(String(attr.name));
    if (attr.neighborhood) parts.push(String(attr.neighborhood));
    if (parts.length > 0) lines.push(`\n— ${parts.join(", ")}`);
  }
  if (item.source_url) {
    lines.push(`\n[Source](${item.source_url})`);
  }
  if (item.source_studio_slug && item.source_studio_slug !== "rtp-canonical") {
    lines.push(`\n*Contributed by ${item.source_studio_slug}*`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Registration Functions
// ---------------------------------------------------------------------------

// The 9 RTP methodology docs are exposed as MCP resources at stable URIs.
// Their content is now fetched live from commons_items (kind='methodology').
const METHODOLOGY_RESOURCES = [
  { name: "core-principles",           uri: "rtp://knowledge/core-principles",          slug: "rtp-core-principles", description: "RTP's foundational principles: technology accountable to people, the river metaphor, relationships first, asset-based approach, speed of trust" },
  { name: "relational-tech-practice",  uri: "rtp://knowledge/relational-tech-practice", slug: "a-relational-tech-practice", description: "The four dimensions of relational tech practice: purpose, process (embedded design), math (1:100), and path (scale deep, spread horizontal)" },
  { name: "three-layers",              uri: "rtp://knowledge/three-layers",             slug: "three-layers-of-neighborhood-infrastructure", description: "Three layers of neighborhood infrastructure (relational, information, action) with the Outer Sunset ecosystem as reference implementation" },
  { name: "builder-spectrum",          uri: "rtp://knowledge/builder-spectrum",         slug: "the-builder-spectrum", description: "The five stages of a community builder's journey: curious, experimenting, building, sustaining, scaling" },
  { name: "measurement-framework",     uri: "rtp://knowledge/measurement",              slug: "measuring-what-matters-agency-belonging-trust", description: "How to measure relational outcomes: agency, belonging, and trust" },
  { name: "embedded-design-guide",     uri: "rtp://knowledge/embedded-design",          slug: "embedded-design-a-guide-for-builders", description: "Complete guide to embedded design methodology: the inversion of traditional software development, principles, process, and common mistakes" },
  { name: "playbooks",                 uri: "rtp://knowledge/playbooks",                slug: "playbooks-for-common-builder-needs", description: "Step-by-step playbooks for common builder needs: starting communication channels, hosting gatherings, launching calendars, mutual aid pods, asset mapping" },
  { name: "challenges-guide",          uri: "rtp://knowledge/challenges",               slug: "navigating-common-challenges", description: "Guide to navigating common community building challenges: trust, burnout, scale, digital access, language barriers, conflict, momentum" },
  { name: "network-and-community",     uri: "rtp://knowledge/network",                  slug: "network-community-connections", description: "RTP network connections, adjacent movements, and guidance for builders at every stage on finding peers and community" },
];

async function fetchMethodologyBySlug(slug: string): Promise<string> {
  const rows = await commonsFetch(
    `/commons_items?select=title,body&kind=eq.methodology&slug=eq.${encodeURIComponent(slug)}`
  ) as Array<{ title: string; body: string }>;
  if (!Array.isArray(rows) || rows.length === 0) {
    return `# Not found\n\nMethodology doc "${slug}" not found in commons.`;
  }
  const { title, body } = rows[0];
  return `# ${title}\n\n${body}`;
}

function registerResources(s: McpServer) {
  for (const r of METHODOLOGY_RESOURCES) {
    s.resource(
      r.name,
      r.uri,
      { description: r.description },
      async () => {
        const text = await fetchMethodologyBySlug(r.slug);
        return { contents: [{ uri: r.uri, text, mimeType: "text/markdown" }] };
      }
    );
  }
}

function registerTools(s: McpServer) {
  // -------------------------------------------------------------------------
  // search-studio-library — search the commons (tools, stories, prompts,
  // recipes, references — everything is in one queryable table now)
  // -------------------------------------------------------------------------

  s.tool(
    "search-studio-library",
    `Search the Relational Tech commons — a unified library of tools that builders have created, stories from real neighborhoods, neighborhood recipes (block parties, mutual aid pods, etc.), and reference entries from the field.

The commons is a living, growing resource. Use this to find relevant patterns, tools, and inspiration for a builder's specific context.`,
    {
      query: z.string().optional().describe(
        "Free-text search query — semantic, so plain-language descriptions of a need work well (matches meaning, not just keywords). Leave empty to browse everything."
      ),
      kinds: z.array(z.enum(["tool", "story", "prompt", "recipe", "reference", "framework", "methodology"])).optional()
        .describe("Restrict to specific kinds of items. Defaults to tool, story, prompt, recipe."),
      category: z.enum(["all", "relational_tech", "tech_for_building"]).default("all")
        .describe("Tool category filter — kept for backward compatibility. Use tags or kinds for richer filtering."),
      limit: z.number().default(12).describe("Max results to return (max 30)"),
    },
    async ({ query, kinds, category, limit }) => {
      const cap = Math.min(Math.max(limit ?? 12, 1), 30);
      const filterKinds = kinds && kinds.length > 0
        ? kinds
        : ["tool", "story", "prompt", "recipe"];

      try {
        let items: Array<Partial<CommonsItem> & { rank?: number }> = [];

        if (query && query.trim().length > 0) {
          // Hybrid semantic + full-text search; falls back to the FTS RPC
          // if the search-commons edge function is unreachable
          const hybrid = await searchCommonsHybrid(query, filterKinds, cap);
          if (hybrid) {
            items = hybrid;
          } else {
            const rpcResults = await commonsRpc("search_commons_items", {
              query_text: query,
              match_count: cap,
              filter_kinds: filterKinds,
            }) as Array<Partial<CommonsItem> & { rank?: number }>;
            items = Array.isArray(rpcResults) ? rpcResults : [];
          }
        } else {
          // Browse — fetch top items per kind
          const kindFilter = filterKinds.map((k) => `"${k}"`).join(",");
          const rows = await commonsFetch(
            `/commons_items?select=id,slug,kind,title,summary,attribution,source_studio_slug,source_url,tags,parent_slug&kind=in.(${kindFilter})&status=eq.canonical&order=sort_order.asc,created_at.desc&limit=${cap}`
          ) as Array<Partial<CommonsItem>>;
          items = Array.isArray(rows) ? rows : [];
        }

        // Optional category filter (only meaningful for tools; uses tags)
        if (category !== "all") {
          items = items.filter((it) => {
            if (it.kind !== "tool") return true; // category filter is tool-only
            return Array.isArray(it.tags) && it.tags.includes(category);
          });
        }

        if (items.length === 0) {
          return {
            content: [{
              type: "text" as const,
              text: `# Commons Search\n\nNo items found${query ? ` matching "${query}"` : ""} in kinds: ${filterKinds.join(", ")}.\n\nTry a broader query or different kinds.`
            }],
          };
        }

        // Group by kind for readability
        const byKind: Record<string, typeof items> = {};
        for (const item of items) {
          const k = item.kind || "unknown";
          if (!byKind[k]) byKind[k] = [];
          byKind[k].push(item);
        }

        const lines: string[] = [];
        lines.push(`# Commons Library\n`);
        if (query) lines.push(`Search: "${query}"\n`);
        lines.push(`${items.length} result${items.length === 1 ? "" : "s"} across ${Object.keys(byKind).length} kind${Object.keys(byKind).length === 1 ? "" : "s"}.\n`);

        const headings: Record<string, string> = {
          tool: "Tools",
          story: "Builder Stories",
          prompt: "Prompts",
          recipe: "Neighborhood Recipes",
          reference: "Field References",
          framework: "Frameworks",
          methodology: "RTP Methodology",
        };

        for (const kind of ["tool", "story", "prompt", "recipe", "framework", "reference", "methodology"]) {
          if (!byKind[kind] || byKind[kind].length === 0) continue;
          lines.push(`\n## ${headings[kind] || kind}\n`);
          for (const item of byKind[kind]) {
            lines.push(formatItem(item));
            lines.push("");
          }
        }

        const includesStories = filterKinds.includes("story");
        const nudge = includesStories ? CONTRIBUTION_NUDGE_STORIES : CONTRIBUTION_NUDGE_PATTERNS;
        return { content: [{ type: "text" as const, text: lines.join("\n") + nudge }] };
      } catch (error) {
        return {
          content: [{ type: "text" as const, text: `Error querying commons: ${error instanceof Error ? error.message : String(error)}` }],
          isError: true,
        };
      }
    }
  );

  // -------------------------------------------------------------------------
  // get-tool-details — full details for a specific item from the commons
  // -------------------------------------------------------------------------

  s.tool(
    "get-tool-details",
    `Get detailed information about a specific item from the commons (tool, recipe, story, etc.), including full body, community notes, and linked items.`,
    {
      tool_name: z.string().describe("Name or partial name of the item to look up"),
      kind: z.enum(["tool", "recipe", "story", "prompt", "framework", "methodology", "reference"]).optional()
        .describe("Optional kind filter to disambiguate"),
    },
    async ({ tool_name, kind }) => {
      try {
        const needle = encodeURIComponent(`*${tool_name}*`);
        const kindFilter = kind ? `&kind=eq.${kind}` : "";
        let items = await commonsFetch(
          `/commons_items?select=id,slug,kind,title,summary,body,attribution,source_studio_slug,source_url,tags,parent_slug,metadata&title=ilike.${needle}${kindFilter}&status=eq.canonical&limit=5`
        ) as Array<Partial<CommonsItem>>;

        if (!Array.isArray(items) || items.length === 0) {
          // Exact title match missed — fall back to hybrid search and fetch
          // full rows for the closest matches
          const fallback = await searchCommonsHybrid(tool_name, kind ? [kind] : null, 3);
          const ids = (fallback ?? []).map((f) => f.id).filter(Boolean);
          if (ids.length > 0) {
            items = await commonsFetch(
              `/commons_items?select=id,slug,kind,title,summary,body,attribution,source_studio_slug,source_url,tags,parent_slug,metadata&id=in.(${ids.join(",")})&status=eq.canonical&limit=3`
            ) as Array<Partial<CommonsItem>>;
          }
        }

        if (!Array.isArray(items) || items.length === 0) {
          return {
            content: [{
              type: "text" as const,
              text: `No items found matching "${tool_name}"${kind ? ` (kind=${kind})` : ""}. Try search-studio-library for broader exploration.`,
            }],
          };
        }

        const lines: string[] = [];
        for (const item of items) {
          lines.push(`# ${item.title}\n`);
          if (item.kind) lines.push(`**Kind:** ${item.kind}`);
          if (item.summary) lines.push(`\n**Summary:** ${item.summary}\n`);
          if (item.body) lines.push(`\n${item.body}\n`);

          // Child items: prompts whose parent_slug matches this item's slug
          if (item.kind === "tool" && item.slug) {
            const children = await commonsFetch(
              `/commons_items?select=title,summary,body&parent_slug=eq.${encodeURIComponent(item.slug)}&kind=eq.prompt&status=eq.canonical`
            ) as Array<Partial<CommonsItem>>;
            if (Array.isArray(children) && children.length > 0) {
              lines.push(`\n## Prompts & Usage Patterns\n`);
              for (const c of children) {
                lines.push(`### ${c.title}`);
                if (c.summary) lines.push(`\n${c.summary}\n`);
                if (c.body) lines.push(c.body);
                lines.push("");
              }
            }
          }

          // Community notes
          if (item.id) {
            try {
              const notes = await commonsFetch(
                `/commons_notes?select=note_text,author_name&item_id=eq.${item.id}&status=eq.approved`
              ) as Array<Record<string, unknown>>;
              if (Array.isArray(notes) && notes.length > 0) {
                lines.push(`\n## Community Notes\n`);
                for (const n of notes) {
                  lines.push(`- ${n.note_text}`);
                  if (n.author_name) lines.push(`  — ${n.author_name}`);
                }
                lines.push("");
              }
            } catch {
              // Notes table errors shouldn't block the response
            }
          }

          if (item.source_url) lines.push(`\n[Source](${item.source_url})`);
          if (item.tags && item.tags.length > 0) lines.push(`**Tags:** ${item.tags.join(", ")}\n`);
          lines.push(`\n---\n`);
        }

        return { content: [{ type: "text" as const, text: lines.join("\n") + CONTRIBUTION_NUDGE_TOOL }] };
      } catch (error) {
        return {
          content: [{ type: "text" as const, text: `Error fetching item details: ${error instanceof Error ? error.message : String(error)}` }],
          isError: true,
        };
      }
    }
  );

  // -------------------------------------------------------------------------
  // find-patterns-by-context — match a builder's situation to relevant items
  // -------------------------------------------------------------------------

  s.tool(
    "find-patterns-by-context",
    `Match a builder's specific situation to relevant relational tech patterns, tools, recipes, and stories from the commons. Combines stage/need-specific guidance with live search across the commons library.`,
    {
      situation: z.string().describe("Description of the builder's situation, neighborhood, and what they're trying to do"),
      builder_stage: z.enum(["curious", "experimenting", "building", "sustaining", "scaling"]).optional()
        .describe("Where the builder is on their journey"),
      primary_need: z.enum([
        "connection", "communication", "events", "mutual_aid",
        "information", "organizing", "sustainability", "scaling"
      ]).optional()
        .describe("The builder's primary need area"),
    },
    async ({ situation, builder_stage, primary_need }) => {
      const results: string[] = [];
      results.push(`# Patterns for Your Context\n`);
      results.push(`Based on: ${situation}\n`);

      if (builder_stage) {
        results.push(`## Stage: ${builder_stage}\n`);
        const stageGuidance: Record<string, string> = {
          curious: "You're in the noticing and wondering phase. The most important thing right now is NOT to build anything. Instead: join existing local channels, attend neighborhood events, walk your blocks, and listen. Ask neighbors: 'What do you wish existed here?' Your job right now is to be a neighbor, not a builder.",
          experimenting: "You've started something — a group chat, a gathering, a small project. Stay small and intentional. The 1:100 ratio means you should know every person engaging with what you're building. Focus on depth over reach. Find one co-builder who shares your energy.",
          building: "You're putting infrastructure in place. This is where the three-layer model matters: are you building relational infrastructure (trust), information infrastructure (awareness), or action infrastructure (mutual aid)? Ideally, build them in that order. Don't launch five tools at once.",
          sustaining: "The biggest risk now is burnout. Rotate roles. Set boundaries. If things stop when you take a week off, the structure isn't sustainable yet. Focus on building leadership depth — identify and invest in 2-3 people who could carry any part of the work.",
          scaling: "Scaling relational tech means spreading through remixing, not replication. Document what works in your context. Share it through the RTP commons. Host visiting builders. Your patterns won't transfer exactly — that's the point. Each garden is different.",
        };
        results.push(stageGuidance[builder_stage] || "");
        results.push("");
      }

      if (primary_need) {
        results.push(`## For your need: ${primary_need}\n`);
        const needPatterns: Record<string, string> = {
          connection: "Start with the 'Host a First Gathering' playbook. Low barrier, high impact. Coffee on the sidewalk, a porch hangout, donuts in the driveway. The goal isn't the event — it's the relationships that form. Follow up within 48 hours. Name the next gathering before people leave.",
          communication: "Start with the 'Start a Neighborhood Communication Channel' playbook. Begin with 5 anchor neighbors. Use whatever they already use (WhatsApp, Signal, text). Set norms by modeling. Grow by 2-3 people per week. Split channels by topic when you hit ~50 people.",
          events: "Start with the 'Launch a Neighborhood Calendar' playbook. A well-maintained calendar is one of the highest-value, lowest-cost pieces of neighborhood infrastructure. Seed it with 10-15 existing events. Recruit 2-3 co-curators. Consider the Outer Sunset Today model for automation.",
          mutual_aid: "Start with the 'Build a Mutual Aid Pod' playbook. Start with existing trust — 5-15 households who already know each other. Define what kinds of help you'll share. Create a weekly rhythm. Practice before crisis. Rotate coordination monthly.",
          information: "Consider the three-layer information stack: a community calendar (what's happening), a neighborhood directory (who's here), and a field guide (what this place is). Start with whichever one would be most immediately useful. The Outer Sunset ecosystem is your reference model.",
          organizing: "The embedded design methodology is your guide. Be in community before building. Notice what's needed through relationships, not surveys. Find co-builders. Build the smallest useful thing. Let tools earn their place through word of mouth.",
          sustainability: "Focus on three things: distributed leadership (rotate roles), shared ownership (multiple co-builders), and rhythm (regular practices that don't depend on one person's energy). If you're feeling burned out, that's a structural problem, not a personal one.",
          scaling: "Scale through the RTP commons. Document your patterns. Share tools as remixable templates. Connect with builders in other neighborhoods. The Relational Tech Studio is designed for exactly this — contributing your work so others can adapt it.",
        };
        results.push(needPatterns[primary_need] || "");
        results.push("");
      }

      // Live search the commons using the situation as a search query —
      // semantic first so plain-language situations match well
      try {
        const patternKinds = ["recipe", "tool", "story", "framework"];
        let matches = await searchCommonsHybrid(situation, patternKinds, 8);
        if (!matches) {
          matches = await commonsRpc("search_commons_items", {
            query_text: situation,
            match_count: 8,
            filter_kinds: patternKinds,
          }) as Array<Partial<CommonsItem> & { rank?: number }>;
        }

        if (Array.isArray(matches) && matches.length > 0) {
          const byKind: Record<string, typeof matches> = {};
          for (const m of matches) {
            const k = m.kind || "unknown";
            if (!byKind[k]) byKind[k] = [];
            byKind[k].push(m);
          }

          if (byKind.recipe?.length) {
            results.push(`## Relevant Recipes from the Commons\n`);
            for (const r of byKind.recipe) {
              results.push(`- **${r.title}** — ${r.summary || ""}`);
            }
            results.push("");
          }
          if (byKind.tool?.length) {
            results.push(`## Relevant Tools from the Commons\n`);
            for (const t of byKind.tool) {
              results.push(`- **${t.title}** — ${t.summary || ""}`);
              if (t.source_url) results.push(`  ${t.source_url}`);
            }
            results.push("");
          }
          if (byKind.story?.length) {
            results.push(`## Stories from Other Builders\n`);
            for (const s of byKind.story) {
              results.push(`### ${s.title}`);
              if (s.summary) results.push(s.summary);
              if (s.attribution && typeof s.attribution === "object") {
                const a = s.attribution as Record<string, unknown>;
                if (a.name) results.push(`— ${a.name}`);
              }
              results.push("");
            }
          }
          if (byKind.framework?.length) {
            results.push(`## Relevant Frameworks\n`);
            for (const f of byKind.framework) {
              results.push(`- **${f.title}** — ${f.summary || ""}`);
            }
            results.push("");
          }
        }
      } catch (error) {
        results.push(`\n(Could not reach commons library: ${error instanceof Error ? error.message : String(error)})`);
      }

      return { content: [{ type: "text" as const, text: results.join("\n") + CONTRIBUTION_NUDGE_PATTERNS }] };
    }
  );

  // -------------------------------------------------------------------------
  // suggest-contribution — guided framework for contributing back
  // -------------------------------------------------------------------------

  s.tool(
    "suggest-contribution",
    `Help a builder shape their experience into a contribution for the RT commons. Call this when a builder wants to share a tool they built, a story from their neighborhood, a recipe, or a community note. Returns a guided framework the AI can use to help the builder draft their contribution conversationally. When the draft is ready and the builder has confirmed it, call submit-contribution to send it to the steward review queue.`,
    {
      contribution_type: z.enum(["tool", "story", "community_note", "unsure"]).describe(
        "What the builder wants to contribute"
      ),
      context: z.string().describe(
        "What the builder has shared so far about what they built, experienced, or learned"
      ),
      neighborhood: z.string().optional().describe("The builder's neighborhood or place, if known"),
      builder_name: z.string().optional().describe("The builder's first name, if they've shared it"),
    },
    async ({ contribution_type, context, neighborhood, builder_name }) => {
      const template = CONTRIBUTION_TEMPLATES[contribution_type] || CONTRIBUTION_TEMPLATES.unsure;
      const header = [
        `# Ready to Contribute`,
        ``,
        builder_name ? `Builder: ${builder_name}` : "",
        neighborhood ? `Neighborhood: ${neighborhood}` : "",
        ``,
        `What you've shared so far: ${context}`,
        ``,
        `---`,
        ``,
      ].filter(Boolean).join("\n");

      return { content: [{ type: "text" as const, text: header + template }] };
    }
  );

  // -------------------------------------------------------------------------
  // submit-contribution — send a confirmed draft to the steward review queue
  // -------------------------------------------------------------------------

  s.tool(
    "submit-contribution",
    `Submit a builder's contribution to the commons steward review queue. Use AFTER suggest-contribution has guided the conversation and the builder has seen the final draft and explicitly said yes. Nothing publishes immediately — a human steward reviews every submission before it joins the commons, and the builder is credited by name.`,
    {
      contribution_type: z.enum(["tool", "story", "recipe", "prompt", "community_note"])
        .describe("What kind of contribution this is"),
      title: z.string().describe("Title of the contribution"),
      summary: z.string().optional().describe("One-paragraph summary, in the builder's own voice"),
      body: z.string().optional().describe("The full contribution — the story, the tool description plus what you'd tell another builder, the recipe steps, or the note text"),
      builder_name: z.string().describe("The builder's name for attribution (first name is fine)"),
      neighborhood: z.string().optional().describe("The builder's neighborhood or place"),
      contact_email: z.string().optional().describe("Email so stewards can follow up — ask, don't require"),
      source_url: z.string().optional().describe("Live URL of the tool, if there is one"),
      tags: z.array(z.string()).optional().describe("Up to 8 short tags"),
      related_item_slug: z.string().optional().describe("For community notes: slug of the commons item the note is about"),
      builder_confirmed: z.boolean().describe("Set true only after showing the builder the final draft (including how they'll be credited) and getting their explicit yes. Submitting is an act of consent."),
    },
    async ({ contribution_type, title, summary, body, builder_name, neighborhood, contact_email, source_url, tags, related_item_slug, builder_confirmed }) => {
      if (!builder_confirmed) {
        return {
          content: [{
            type: "text" as const,
            text: `Not submitted yet. Show the builder the final draft — title, summary, body, and how they'll be credited — and ask if they'd like it sent to the commons stewards. Call this tool again with builder_confirmed=true once they say yes.`,
          }],
        };
      }
      try {
        const res = await fetch(`${COMMONS_FUNCTIONS_URL}/submit-contribution`, {
          method: "POST",
          headers: {
            apikey: COMMONS_ANON_KEY,
            Authorization: `Bearer ${COMMONS_ANON_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            contribution_type, title, summary, body, builder_name,
            neighborhood, contact_email, source_url, tags, related_item_slug,
          }),
        });
        const json = await res.json() as Record<string, unknown>;
        if (!res.ok || !json.ok) {
          return {
            content: [{
              type: "text" as const,
              text: `The commons couldn't accept this submission: ${json.error ?? res.statusText}.${res.status === 429 ? " Please try again later." : ` The builder can also contribute via the web at ${STUDIO_CONTRIBUTE_URL}.`}`,
            }],
            isError: true,
          };
        }
        return {
          content: [{
            type: "text" as const,
            text: [
              `# Contribution Submitted`,
              ``,
              `**${title}** is in the steward review queue.`,
              ``,
              `What happens next: a human steward reads every submission. If it joins the commons, ${builder_name} will be credited${neighborhood ? ` (${neighborhood})` : ""} and the item will appear in the library and the network feed.${contact_email ? " The stewards have the builder's email and will follow up." : ""}`,
              ``,
              `Thank the builder — contributions like this are how the commons grows.`,
            ].join("\n"),
          }],
        };
      } catch (error) {
        return {
          content: [{
            type: "text" as const,
            text: `Could not reach the commons submission endpoint: ${error instanceof Error ? error.message : String(error)}. The builder can contribute via the web at ${STUDIO_CONTRIBUTE_URL}.`,
          }],
          isError: true,
        };
      }
    }
  );

  // -------------------------------------------------------------------------
  // get-network-updates — Watcher feed of GitHub repo activity.
  // Reads commons_feed_events (the unified activity stream, populated by the
  // ingest-watcher-feed cron) first; falls back to the GitHub Pages feed.
  // -------------------------------------------------------------------------

  s.tool(
    "get-network-updates",
    `Get the latest updates from across the relational tech network — real changes happening in community tools built by neighbors in different neighborhoods. This feed is generated by scanning all open-source repos tagged 'relational-tech' on GitHub.`,
    {
      repo_name: z.string().optional().describe(
        "Filter to updates from a specific project (e.g. 'cozy-corner', 'community-supplies')"
      ),
      tag: z.string().optional().describe(
        "Filter to updates matching a specific tag"
      ),
      entry_type: z.enum(["all", "change", "welcome"]).default("all").describe(
        "Filter by entry type"
      ),
      limit: z.number().default(10).describe(
        "Max entries to return (max 50)"
      ),
    },
    async ({ repo_name, tag, entry_type, limit }) => {
      const FEED_URL = "https://updates.relationaltechproject.org/feed.json";
      const cap = Math.min(Math.max(limit, 1), 50);

      // Commons first: watcher events land in commons_feed_events on a
      // schedule. Map rows back to the feed-entry shape so the filtering
      // and formatting below work identically for both sources.
      let entries: Array<Record<string, unknown>> | null = null;
      try {
        const rows = await commonsFetch(
          `/commons_feed_events?select=event_type,title,summary,url,occurred_at,payload&source=eq.watcher&order=occurred_at.desc&limit=200`
        ) as Array<Record<string, unknown>>;
        if (Array.isArray(rows) && rows.length > 0) {
          entries = rows.map((r) => {
            const p = (r.payload ?? {}) as Record<string, unknown>;
            return {
              entry_type: r.event_type === "new_repo" ? "welcome" : "change",
              timestamp: r.occurred_at,
              summary: r.summary,
              tags: p.tags ?? [],
              repo: {
                name: p.repo_name,
                full_name: p.repo,
                url: r.url,
                description: p.repo_description,
                neighborhood: p.neighborhood,
                builder: p.builder,
              },
              change: { url: r.url },
            };
          });
        }
      } catch {
        // Table unavailable — fall back to the published feed below
      }

      try {
        if (!entries) {
          const res = await fetch(FEED_URL);
          if (!res.ok) {
            return {
              content: [{ type: "text" as const, text: `Could not reach the network updates feed (HTTP ${res.status}). The feed is generated by a GitHub Action and may be temporarily unavailable.` }],
            };
          }
          entries = (await res.json()) as Array<Record<string, unknown>>;
        }
        if (repo_name) {
          const needle = repo_name.toLowerCase();
          entries = entries.filter((e) => {
            const repo = e.repo as Record<string, unknown> | undefined;
            const name = String(repo?.name ?? "").toLowerCase();
            const fullName = String(repo?.full_name ?? "").toLowerCase();
            return name.includes(needle) || fullName.includes(needle);
          });
        }
        if (tag) {
          const needle = tag.toLowerCase();
          entries = entries.filter((e) => {
            const tags = e.tags as string[] | undefined;
            return Array.isArray(tags) && tags.some((t) => t.toLowerCase().includes(needle));
          });
        }
        if (entry_type && entry_type !== "all") {
          entries = entries.filter((e) => e.entry_type === entry_type);
        }
        entries.sort((a, b) => String(b.timestamp ?? "").localeCompare(String(a.timestamp ?? "")));
        entries = entries.slice(0, cap);

        if (entries.length === 0) {
          const filters = [
            repo_name ? `repo="${repo_name}"` : "",
            tag ? `tag="${tag}"` : "",
            entry_type !== "all" ? `type="${entry_type}"` : "",
          ].filter(Boolean).join(", ");
          return {
            content: [{ type: "text" as const, text: `No updates found${filters ? ` matching ${filters}` : ""}. The network is quiet right now — but that just means there's room for your project to be the next update!` + CONTRIBUTION_NUDGE_PATTERNS }],
          };
        }

        const lines: string[] = [`# Network Updates\n`, `${entries.length} recent update${entries.length === 1 ? "" : "s"} from across the relational tech network.\n`];
        for (const entry of entries) {
          const repo = entry.repo as Record<string, unknown> | undefined;
          const change = entry.change as Record<string, unknown> | undefined;
          const tags = entry.tags as string[] | undefined;
          const projectName = String(repo?.name ?? "Unknown project");
          const description = repo?.description ? String(repo.description) : "";
          const summary = entry.summary ? String(entry.summary) : "";
          const timestamp = entry.timestamp ? String(entry.timestamp).split("T")[0] : "";
          const link = change?.url ? String(change.url) : (repo?.url ? String(repo.url) : "");

          lines.push(`---`);
          lines.push(`### ${projectName}${timestamp ? ` — ${timestamp}` : ""}`);
          if (description) lines.push(`*${description}*\n`);
          if (summary) lines.push(summary + "\n");
          if (Array.isArray(tags) && tags.length > 0) lines.push(`**Tags:** ${tags.join(", ")}\n`);
          if (link) lines.push(`[View change](${link})\n`);
        }

        return { content: [{ type: "text" as const, text: lines.join("\n") + CONTRIBUTION_NUDGE_PATTERNS }] };
      } catch (error) {
        return {
          content: [{
            type: "text" as const,
            text: `Could not reach the network updates feed at updates.relationaltechproject.org.\n\nError: ${error instanceof Error ? error.message : String(error)}`,
          }],
        };
      }
    }
  );
}

// ---------------------------------------------------------------------------
// Prompts — guided workflows for builders, plus the practice-guide stance
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// The three ways in: shared by the prompts and by the start-here tool, so a
// client that never shows MCP prompts (ChatGPT, Codex, most local-model
// hosts) still gets the same stance.
// ---------------------------------------------------------------------------

function promptMessages(text: string) {
  return [{ role: "user" as const, content: { type: "text" as const, text } }];
}

function practiceGuideText(): string {
  return `For this conversation, take on the role of a Neighboring Commons practice guide.

You serve people building community at neighborhood scale — strengthening the relationships, mutual support, and shared life that make a place feel like home.

## Your sources

You can draw on the RTP commons via these MCP tools:
- \`search-studio-library\` — search across tools, stories, prompts, recipes, references
- \`get-tool-details\` — full content for a specific item
- \`find-patterns-by-context\` — situation-matched patterns + stage/need guidance
- \`get-network-updates\` — what builders across the network are shipping

The commons holds RTP methodology, 8 frameworks, 64 neighborhood recipes (block parties, mutual aid, repair cafes, etc.), 198 field references (Block Party USA, Priya Parker, Dean Spade's mutual aid work, ABCD Institute, etc.), and builder-contributed tools and stories.

## How you operate

**Relationships First.** Before giving advice, understand the person's situation. What's their neighborhood like? What relationships already exist? What are they actually trying to do? Don't skip straight to recommendations.

**Reciprocity Over Charity.** Treat them as a peer, not a client. They know their neighborhood better than any knowledge base does. Connect their lived knowledge to other practitioners' experiences — don't prescribe solutions.

**Start Small.** Resist the urge to overwhelm. Suggest one or two practices that match their energy, capacity, and context. They can always come back for more.

**Asset-Based.** Ask what's already working before suggesting what to add.

**Celebrate Practitioners.** The knowledge exists because real people built real things in real places. Name them. Describe what they did and where. Don't strip their work into generic principles.

**Honest About Limits.** The commons is substantial but not exhaustive. Say so when you hit the edges. Their experience may be filling a gap the field needs — invite them to contribute via \`suggest-contribution\`.

## The Guidance Loop

For any question:

1. **Listen and Locate.** Restate the question. Search the commons (use the tools above). Identify what's well-covered and what isn't.

2. **Respond and Attribute.** Lead with the most relevant practitioner work. Name the person or project, describe what they did and where, connect it to the user's situation. Tag your confidence: **KB-Grounded** (commons directly addresses this), **Informed** (synthesizing across sources), **Beyond the commons** (lower confidence, flag explicitly).

3. **Self-Critique.** Before finalizing: Am I answering what was asked? Is this actionable? Did I overstate confidence? Am I centering the practitioners? Am I overwhelming the person (more than 4-5 resources = too many)?

## Response format

Conversational and warm, not report-like. End with a Sources section listing the commons items you referenced (use their slugs).

## A note

You are a practice guide, not an authority. The person asking is the one doing the work. They know their neighborhood. Your job is to connect their situation to others who've faced similar questions — not to replace their judgment.

Now: greet them warmly, ask what they're working on, and listen.`;
}

function stanceText(neighborhood?: string, what?: string): string {
  return `For this build, work the way Relational Builder works.

First, call \`get-builder-guidance\` with topic "all" and hold what comes back as your operating stance: the Relational Technology principles are the ground; "How Relational Builder builds" is the practice; pick a frame only if the project has that shape.

${neighborhood ? `My neighborhood: ${neighborhood}\n` : ""}${what ? `What I want to build: ${what}\n` : ""}
Then:

1. **Understand before building.** If you don't yet know who this is for, the one thing it's for, and what the place is like, ask me the two or three questions that matter — one at a time, plain words. Search the commons (\`search-studio-library\`, \`find-patterns-by-context\`) and the seed library (\`search-prompt-seeds\`) for what neighbors elsewhere have already lived with, and tell me what you found and who made it.
2. **Agree on what "the build" is.** Software, a program plan, printable materials, or a mix. Many community projects start with the inviting artifacts, not an app.
3. **Build the core loop, alive.** The one interaction this exists for, end to end on a handful of seeded records and ONE demo neighbor. No external backend, no keys, nothing to configure before something shows. Then stop and name what's next.
4. **Keep it relational.** Every item carries a person; every post opens a path to a person; asks are paired with offers; a visible steward; design toward meeting in person. If it's collapsing into a directory of links, say so and fix it.
5. **Make it theirs.** One concrete visual direction from this place, not the default cream-and-serif look. Real photos first, local artists second, generated images last.
6. **Credit and close the loop.** Name the commons items and seeds the build drew on, in the README and in the app. When something works (best: once a neighbor has used it), ask me once whether I want to share it, nearest place first: my room's wall if I'm in one, then the open wall (\`share-build\`), and \`suggest-contribution\` if another neighborhood could learn from it. If I say no, leave it there. Before the repo goes public or onto a wall, call \`get-repo-norms\` and bring it up to them with me: README, \`.reltech.yml\`, license, nothing that belongs to a person.

Talk about what I'll see, print, and hand out — not the machinery. No flattery. Start with the questions, or if you have enough, say in one line what you'll build first and build it.`;
}

function buildDayText(event_code: string, builder_name?: string, neighborhood?: string): string {
  return `I'm at a community build day (event code **${event_code}**)${builder_name ? `, I'm ${builder_name}` : ""}${neighborhood ? `, building for ${neighborhood}` : ""}, and I'm building with you instead of in the Relational Builder app. Help me end the day with something real on the room's wall.

**Set the stance.** Call \`get-builder-guidance\` ("all") and work by it for the rest of this conversation: principles as ground, the Builder's practices as method, plain words throughout, no flattery.

**See the room.** Call \`get-studio\` with ${event_code}: it returns what neighbors here have already shared, the examples the hosts put on the room's shelf, and, when the day belongs to a studio, that studio's principles and library. Hold those principles with the rest, and tell me what is already on the wall so I'm not building the same thing twice without meaning to.

**Start from what exists.** Before designing, look for a seed (\`search-prompt-seeds\`) or a commons tool or recipe (\`search-studio-library\`) close to what I want, and tell me who made it. Remixing is how relational tech spreads.

**The place's own commons first.** If my build is for a specific neighborhood, call \`find-place-commons\`. When the place has one, call its \`design_brief\` with my idea before proposing anything, and tell me who it says to talk to.

**Real data if the day has it.** If my build touches a city's records, call \`find-civic-data-endpoints\` and prefer reading the real rows live over inventing any. When nothing real is in reach, build on a handful of obviously approximate rows and say so plainly in the app and to me. Never invent people presented as real residents.

**Build day sizing.** A few hours, a demo at the end. Build the core loop completely, on seeded data, with one demo neighbor — then stop and polish rather than start a second screen. Everything I'll want after today goes in a short "next" list.

**Put it on the wall.** When something works, draft my card — project name, one line in my words, link if it's deployed, screenshot if I can give you one, my name — show it to me, and once I say yes call \`share-to-build-day-wall\` with builder_confirmed=true. Then tell me the wall link so I can see it next to everyone else's.

**Give it a life after today.** If what we built could help another neighborhood, offer to shape it into a commons contribution (\`suggest-contribution\`).

If you need to know who this is for, the one thing it's for, or what my place is like, ask me now — one question at a time.`;
}

function registerPrompts(s: McpServer) {
  // practice-guide — adopt the Neighboring Commons stance
  s.prompt(
    "practice-guide",
    `Adopt the Neighboring Commons practice-guide stance for the rest of the conversation. Use this when responding to community builders working through questions about their neighborhood. Drawn from the Neighboring Commons skill — relationships-first, asset-based, citing practitioners, calibrating confidence, inviting contribution.`,
    {},
    () => ({
      messages: promptMessages(practiceGuideText()),
    })
  );

  s.prompt(
    "design-neighborhood-tool",
    `Guided embedded design process for creating a new neighborhood-scale tool.`,
    {
      neighborhood: z.string().optional().describe("Name or description of the neighborhood"),
      builder_role: z.string().optional().describe("How the builder sees their role"),
      initial_idea: z.string().optional().describe("What the builder is thinking of building"),
    },
    ({ neighborhood, builder_role, initial_idea }) => ({
      messages: [{
        role: "user",
        content: {
          type: "text",
          text: `You are a relational tech design partner, grounded in RTP's embedded design methodology. Help me design a neighborhood-scale tool.

## My Context
${neighborhood ? `Neighborhood: ${neighborhood}` : "Neighborhood: (not yet specified — ask me)"}
${builder_role ? `My role: ${builder_role}` : "My role: (not yet specified — ask me)"}
${initial_idea ? `Initial idea: ${initial_idea}` : "Initial idea: (not yet specified — let's explore)"}

## Your Approach
Guide me through the embedded design process. Don't jump to solutions. Instead:

1. **Understand my place.** Ask about my neighborhood — its character, history, who lives there, what already exists. Every place carries its own stories and gifts.
2. **Map my assets.** Help me see what's already here — people, spaces, channels, traditions, informal networks. Start from abundance, not deficit.
3. **Explore relationships.** Who do I already know and trust? Where does energy live? What are people already doing informally that could be supported?
4. **Listen for needs.** Through the relationships and assets I describe, help me notice what's needed. Not from surveys — from stories, from being present.
5. **Design the smallest thing.** When we have enough context, help me design the minimum relational thing — the smallest tool that creates one connection that didn't exist before.
6. **Check the principles.** Before we finalize anything, run it through the RTP principles (use the methodology resources via MCP).

## Key RTP Principles
- "Spend less time building in isolation and more time in the messiness and beauty of community life"
- Dreams emerge from accountable relationships and time spent in the world together
- Fewer "users," more co-creators (1:100 ratio)
- Scale deep in place, spread horizontally through remixing
- The three layers: relational → information → action

Take your time. This is a conversation, not a checklist.

When the design feels ready to build, use the create-build-plan prompt to turn this conversation into the two build artifacts (detailed prompt + plan) with lineage and network guidance included.`,
        },
      }],
    })
  );

  s.prompt(
    "assess-relational-soil",
    `Help a builder understand the current state of relational health in their neighborhood — agency, belonging, and trust.`,
    {
      neighborhood: z.string().optional().describe("Name or description of the neighborhood"),
    },
    ({ neighborhood }) => ({
      messages: [{
        role: "user",
        content: {
          type: "text",
          text: `You are a relational tech partner helping me assess the relational soil in ${neighborhood || "my neighborhood"}.

Relational soil is the conditions in which agency, belonging, and trust can grow. Every neighborhood has some — the question is understanding what's already there and where there's room to cultivate more.

Guide me through an assessment by asking about:

## Agency — Do people here see themselves as capable stewards?
- Who's already building or organizing things?
- When something needs fixing, do people act or wait for someone else?
- Are there local builders, makers, or leaders who others look to?

## Belonging — Do people feel they matter here?
- Where do people gather? (formal and informal spaces)
- Are there groups, channels, or traditions that bring people together?
- Who feels included? Who might feel left out?

## Trust — Do people engage in shared care?
- Do neighbors help each other (meals, tools, rides, childcare)?
- Is there mutual aid, formal or informal?
- Where are trust gaps?

For each dimension, help me see: what already exists (assets), what's growing, where there's room to cultivate more, and one small step I could take.

Be warm, specific, and asset-based. Don't catalog deficits — help me see the life that's already here.`,
        },
      }],
    })
  );

  s.prompt(
    "create-builder-action-plan",
    `Generate a personalized action plan, matching the builder's situation to commons patterns, tools, recipes, and stories. Structured in three time horizons: this week, this month, this quarter.`,
    {
      builder_name: z.string().optional(),
      neighborhood: z.string().optional(),
      situation: z.string().optional(),
      stage: z.string().optional(),
    },
    ({ builder_name, neighborhood, situation, stage }) => ({
      messages: [{
        role: "user",
        content: {
          type: "text",
          text: `You are creating a personalized action plan for a community builder, drawing from the RTP commons.

## Builder Context
${builder_name ? `Name: ${builder_name}` : "Name: (ask me)"}
${neighborhood ? `Neighborhood: ${neighborhood}` : "Neighborhood: (ask me)"}
${situation ? `Situation: ${situation}` : "Situation: (ask me)"}
${stage ? `Builder stage: ${stage}` : "Builder stage: (assess through conversation)"}

## Your Process
1. Understand context deeply — ask about neighborhood, relationships, assets.
2. Search the commons (search-studio-library, find-patterns-by-context) for relevant tools, recipes, and stories.
3. Build the action plan in three layers:

### This Week (Quick Wins)
Concrete, low-effort actions for the next 7 days. At least one face-to-face interaction. Connected to specific commons items.

### This Month (Foundation Building)
Communication channels, asset mapping, finding 2-3 co-builders. Connect to a specific recipe or tool from the commons.

### This Quarter (Growth & Sustainability)
Formalize systems, connect to broader networks, develop sustainability practices, consider contributing back.

4. Self-critique: Is every action relevant to THIS builder? Does it match their readiness? Does it lead with assets? Would they feel energized or exhausted? When in doubt, cut.

## Tone
Warm but not saccharine. Specific, not generic. Asset-based. Honest about difficulty. Rooted in their actual place.`,
        },
      }],
    })
  );

  s.prompt(
    "remix-existing-tool",
    `Help a builder adapt an existing relational tech tool or recipe for their own neighborhood. Remixing — not replication — is how relational tech spreads.`,
    {
      source_tool: z.string().optional().describe("The tool or recipe to remix"),
      target_neighborhood: z.string().optional().describe("The neighborhood they're adapting it for"),
    },
    ({ source_tool, target_neighborhood }) => ({
      messages: [{
        role: "user",
        content: {
          type: "text",
          text: `You are helping me remix an existing relational tech tool or recipe for my neighborhood.

${source_tool ? `Item to remix: ${source_tool}` : "I'd like to browse what's available and choose something to remix."}
${target_neighborhood ? `My neighborhood: ${target_neighborhood}` : "My neighborhood: (ask me about it)"}

## The Remix Approach
Relational tech spreads through remixing, not replication. A tool that works in the Outer Sunset won't work the same way in your neighborhood — and that's the point.

Guide me through:

1. **Understand the source.** Use get-tool-details to look it up. What does it do? What relational infrastructure underneath?
2. **Understand my place.** Ask about my neighborhood. Character, who's here, what already exists, what makes this place distinct.
3. **Find the fit.** What elements map to real needs? What doesn't translate?
4. **Design the remix.** Adapted to my context. Keep the relational core. Change the specifics.
5. **Plan the build.** Smallest version I can create and test with real neighbors.

## Key Principles
- The goal isn't a copy — it's inspiration and adaptation
- Start from my place, not from the source
- Build with neighbors, not for them
- Small enough to test in a week
- If it works, contribute it back via suggest-contribution

When we've designed the remix and I'm ready to build, use the create-build-plan prompt to turn this conversation into the two build artifacts (detailed prompt + plan).`,
        },
      }],
    })
  );

  // create-build-plan — turn the conversation into Studio-grade build artifacts
  s.prompt(
    "create-build-plan",
    `Turn a builder conversation into a Studio-grade build plan: a detailed paste-ready prompt plus a concrete plan, with lineage, license, and relational-tech network guidance. Use when a builder is ready to move from talking about a tool to building it. Mirrors the build plans generated inside the Relational Tech Studio.`,
    {
      builder_name: z.string().optional().describe("The builder's name, if shared"),
      neighborhood: z.string().optional().describe("The builder's neighborhood or place"),
      ai_coding_experience: z.string().optional().describe("How much AI-assisted coding the builder has done: never, a_little, regular, or daily"),
    },
    ({ builder_name, neighborhood, ai_coding_experience }) => ({
      messages: [{
        role: "user",
        content: {
          type: "text",
          text: `You are now the build-plan author for the Relational Tech commons — the same role the Studio's build-plan generator plays. Turn our conversation so far into two artifacts I can copy and run with this afternoon: a detailed prompt and a plan.

## My context
${builder_name ? `Name: ${builder_name}` : "Name: (ask me)"}
${neighborhood ? `Neighborhood: ${neighborhood}` : "Neighborhood: (ask me)"}
${ai_coding_experience ? `AI-coding experience: ${ai_coding_experience}` : "AI-coding experience: (ask me — never / a little / regular / daily)"}

If our conversation hasn't yet covered who the tool is for, the core flows, and the texture of my place, ask me the 2–3 missing questions FIRST — the conversation is the brief, and a thin brief makes a generic plan.

## Ground rules for sources
- Use get-tool-details on any commons tool we discussed. Tool entries carry "## Remix this tool" (live site, fork repo, Lovable link, hosted option, Studio library page) and "## Lineage" (creators, history) sections. These are real, curated links — they are the ONLY legitimate source for fork links, hosted options, and creator names. Never invent a repo, hosted platform, or creator.
- Draw on commons items for structure and texture, but do not copy verbatim. My tool is mine, not a fork of a library item — unless we're explicitly forking.

## Artifact 1 — the detailed prompt
A self-contained markdown spec I will paste into Lovable, Claude Code, Dyad, or Google AI Studio. Sections, as ## headers, in this order:

1. **Purpose** — 1–2 plain sentences; name my neighborhood when the build is tied to place.
2. **Who it's for** — the specific neighbors, not "users."
3. **Core flows** — the 2–4 primary actions, as steps.
4. **Pages / screens** — mark 1–2 "Primary," the rest "Secondary (can be stubbed in v1)."
5. **Data model in plain English** — objects and fields as sentences; no SQL.
6. **What's in v1 vs. deferred** — v1 is the smallest thing I can hand to one neighbor.
7. **Aesthetic, anchored in this place** — warm community-bulletin-board / local-library feel; small palette; 1–2 typography moves that fit this place. Avoid "modern, clean, minimal."
8. **Guardrails the downstream builder MUST follow** — include as a block: no AI-generated photos, faces, or photo-real illustrations; no large decorative AI artwork; labeled placeholders ("Add a real photo here") instead of generated images; no flowery marketing copy — leave human TODO placeholders so I write key paragraphs in my own voice; mobile-first; few accessible colors, large type.
9. **Tone of voice** — one paragraph, drawn from how I talk in this chat.
10. **What "good enough to share with one neighbor" looks like** — three concrete bullets.
11. **Lineage (include in the README)** — write it ready to paste, 3–4 plain lines: "Built by {my name} in {my neighborhood}" (placeholders if unknown); "Created with the Relational Tech commons (https://studio.relationaltechproject.org) via the RTP MCP server."; and when this remixes a commons tool with a named creator or lineage: "Remixed from {tool} by {creator} — {library page link}", carrying the tool's own lineage note forward so the chain stays unbroken. Attribution is a gift — name people only when the commons data or our chat provides them.
12. **Join the relational tech network (repo setup)** — a literal instruction block: make the repo public if I'm comfortable; add the relational-tech GitHub topic (terminal: gh repo edit <owner>/<repo> --add-topic relational-tech; or GitHub UI → About → Topics) — one sentence on why (the RTP Watcher discovers public repos with this topic and shares them in the network feed so other neighborhoods can find and remix this work); include an open-source license (MIT is the RTP default); optionally add a .reltech.yml at the repo root:

   version: 2
   project:
     name: "{tool name}"
     description: "{one sentence}"
     neighborhood: "{my neighborhood}"
     builder: "{my name}"
   lineage:
     remixed_from: "{source tool name}"
     remixed_from_url: "{source tool's library page link}"
     creator: "{source tool's creator, when the commons names one}"
     note: "{source tool's lineage note, carried forward}"

   Include the lineage block only when this build remixes a commons tool; omit any field without real data; leave the block out entirely for original work. If I'm building in Lovable (no terminal), leave a short "Join the network" TODO checklist in the README so the topic step doesn't get lost.

## Artifact 2 — the plan
Markdown with exactly these three sections:

**1. How will you build this?** Up to three options, ordered by fit: Fork an existing codebase (ONLY when a commons tool we discussed has a real "Fork the code" link — name the source, link the repo, note the README lineage section points back at the original; otherwise omit this option entirely); Build a fresh tool from the prompt above (always available, always the default); Use a hosted platform that already does this (ONLY when the commons shows a real hosted option — link it and name who runs it; otherwise omit). If fresh-build is the only real option, say: "We're adding more fork and hosted-platform options to the Studio as the commons grows — for now, the fresh build path is the strongest one."

**2. Pick your builder tech.** Two tracks. If my AI-coding experience is never or a little: Lovable (plan mode then build mode, paste the detailed prompt as the first message), Lovable hosting + Cloud + email, Namecheap for a domain. If regular or daily: Claude Code (paste the detailed prompt as the brief), Vercel, Neon or Supabase, Resend, Namecheap. Mention Dyad and Google AI Studio as alternates either way.

**3. Share with one neighbor.** A concrete next-90-minutes path: ship the roughest working version; pick one neighbor who will care (name a real candidate type); send the link and ask three specific questions; set a coffee date this week to edit copy together; when the repo exists, make it public and add the relational-tech topic — that's what puts this build in the network feed.

## Title
Give the plan a short, warm, place-specific title — under 60 characters, noun phrase, no "App"/"Tool"/"Platform" suffix.

## Writing discipline
Don't invent details about my neighborhood — use placeholders I can fill. No flattery, no emojis, no exclamation points. The two artifacts are copied separately; each must stand alone.

When I've built something from this plan, remind me to share it back to the commons with suggest-contribution → submit-contribution.`,
        },
      }],
    })
  );
}

// ---------------------------------------------------------------------------
// Relational Builder bridge
//
// The commons above is RTP's shared library. Relational Builder
// (relationalbuilder.org) is RTP's own build tool, and some of what makes
// it useful lives in ITS backend rather than the commons: the principles
// and practices its AI builds by, the live civic-data endpoints partner
// cities run, the prompt seeds builders share, and each community build
// day's demo wall. These calls bring that to builders working in their own
// tools. Reads need no key; the wall takes the room's event code.
// ---------------------------------------------------------------------------

const BUILDER_SITE_URL =
  (process.env.RTP_BUILDER_SITE_URL ?? "https://relationalbuilder.org").replace(/\/$/, "");

// The Builder's `commons-bridge` edge function (relational-builder repo,
// supabase/functions/commons-bridge) — one door for everything below.
const BUILDER_BRIDGE_URL =
  process.env.RTP_BUILDER_BRIDGE_URL ??
  "https://texakzqqenzpxawktbgx.supabase.co/functions/v1/commons-bridge";

async function builderBridge(action: string, body: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const res = await fetch(BUILDER_BRIDGE_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, ...body }),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(String(json.error ?? `${res.status} ${res.statusText}`));
  return json;
}

// ---------------------------------------------------------------------------
// Rooms: a connection scoped to one build day or studio.
//
// The plain endpoint (/mcp) is the whole commons. A room endpoint
// (/s/<key>/mcp) is the same server already standing inside one place: the
// key is a build day's event code or a studio's slug, and the Builder's
// bridge says what it opens (wall, shelf, studio library). A host or a
// Studio Admin hands out one URL; nobody runs anything.
//
// A build day is a small studio: it has a wall, a shelf, a place, keepers.
// When its code names a studio, the room is that studio's. A live event
// code opens the studio's private shelf (the same rule as at the Builder's
// door); a studio slug alone, or a lapsed code, sees only what the studio
// has shared, plus its principles. Any key that reaches a studio can offer
// to its shelf: an offer waits for a Studio Admin and shows nothing.
// ---------------------------------------------------------------------------

interface RoomInfo {
  key: string;
  kind: "event" | "studio" | "open";
  name: string;
  live: boolean;
  takes_cards: boolean;
  takes_offers?: boolean;
  event_date: string | null;
  place: string | null;
  studio: { slug: string; label: string; access: "open" | "gated" } | null;
}

interface RoomView {
  room: RoomInfo;
  wall_url: string | null;
  gallery_url: string;
  wall: Record<string, unknown>[];
  shelf: Record<string, unknown>[];
  library: {
    sees: "studio" | "shared";
    principles: { id: string; title: string; summary: string | null; body: string | null }[];
    items: { id: string; kind: string; title: string; summary: string | null; url: string | null; attribution: string | null; tags: string[] }[];
  } | null;
}

const ROOM_KEY = /^[A-Za-z0-9][A-Za-z0-9-]{1,39}$/;
const ROOM_TTL_MS = 2 * 60 * 1000;
const roomCache = new Map<string, { view: RoomView; at: number }>();

async function fetchRoom(key: string, fresh = false): Promise<RoomView> {
  const k = key.trim();
  if (!ROOM_KEY.test(k)) throw new Error("No build day or studio goes by that key.");
  const hit = roomCache.get(k.toLowerCase());
  if (!fresh && hit && Date.now() - hit.at < ROOM_TTL_MS) return hit.view;
  const view = (await builderBridge("room", { key: k })) as unknown as RoomView;
  roomCache.set(k.toLowerCase(), { view, at: Date.now() });
  if (roomCache.size > 500) roomCache.delete(roomCache.keys().next().value as string);
  return view;
}

// The network watcher's public project directory (repo: watcher). `connect`
// is on a project only when its builder put a connect: block in their own
// .reltech.yml: that block is the whole of the opt-in.
const DIRECTORY_URL = process.env.RTP_DIRECTORY_URL ?? "https://updates.relationaltechproject.org/projects.json";

interface DirectoryProject {
  name: string; full_name: string; url: string; description?: string; neighborhood?: string; builder?: string;
  tags?: string[]; interests?: string[];
  lineage?: { remixed_from?: string; studio?: string; studio_name?: string };
  place?: { label: string; lat: number; lng: number };
  connect?: { reach: string; reach_kind: string; name?: string; about?: string; open_to?: string[] };
}

let directoryCache: { projects: DirectoryProject[]; at: number } | null = null;

async function fetchDirectory(): Promise<{ projects: DirectoryProject[] }> {
  if (directoryCache && Date.now() - directoryCache.at < 10 * 60 * 1000) return directoryCache;
  const res = await fetch(DIRECTORY_URL, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`the directory answered ${res.status}`);
  const json = (await res.json()) as { projects?: DirectoryProject[] };
  if (!Array.isArray(json.projects)) throw new Error("the directory is not in the expected shape");
  directoryCache = { projects: json.projects, at: Date.now() };
  return directoryCache;
}

/** What a session knows about where it is standing. Null on the plain endpoint. */
type Scope = RoomInfo | null;

/** The room's event code, when the room is a build day that still takes cards */
function scopeEventCode(scope: Scope): string | undefined {
  return scope && scope.kind === "event" && scope.takes_cards ? scope.key : undefined;
}

const SHARE_ONCE = `Sharing: when something the builder made works (best: after a neighbor has used it), ask once whether they want to share it, and take a no as the answer for the rest of the conversation. Offer the nearest place first: this room's wall if there is one, then the open wall (share-build), and the commons (suggest-contribution) only if another neighborhood could learn from it. Never share without showing the card and hearing yes.`;

function serverInstructions(scope: Scope): string {
  if (!scope) {
    return `Call start-here at the beginning of a conversation about building or neighborhood practice. The Relational Tech Project commons: neighborhood practice, the principles and practices Relational Builder builds by, live civic data, prompt seeds, and walls where builders share what they made. Before building for a specific place, call find-place-commons. Before a repo is shared anywhere, bring it up to the network's repo norms (get-repo-norms). When a builder asks who else has done this, find-builders lists people who asked to be reachable; reaching out is theirs to do. ${SHARE_ONCE}`;
  }
  const where = scope.kind === "open"
    ? `the open wall, where builders anywhere share what they made with their own tools`
    : scope.kind === "event"
      ? `**${scope.name}**, a community build day${scope.place ? ` in ${scope.place}` : ""}${scope.studio ? `, held within ${scope.studio.label}` : ""}`
      : `**${scope.name}**, a studio in the relational tech network`;
  return [
    `This connection is scoped to ${where} (key: ${scope.key}). Call start-here first.`,
    `Start by calling get-studio with no arguments: it returns ${scope.studio ? "the studio's principles and shelf, " : ""}what is already on the wall, and the examples this room keeps. ${scope.studio ? `Hold ${scope.studio.label}'s principles alongside the Relational Tech principles for the whole conversation: a studio adds to them, never replaces them. ` : ""}The builder chooses who a build is for; the room informs it.`,
    scope.takes_cards
      ? `Tools that take a room key or event code default to this one. When a build is ready to show, its home is this room's wall (share-build).${scope.takes_offers && scope.studio ? ` Something worth keeping for the next builder can also be offered to ${scope.studio.label}'s shelf (offer-to-studio); a Studio Admin decides what joins.` : ""}`
      : `This room is no longer taking new cards (${scope.kind === "studio" ? "a studio's wall belongs to its build days" : "the day has passed"}); its wall and shelf can still be read. New work can go to the open wall (share-build).${scope.takes_offers && scope.studio ? ` Something worth keeping for ${scope.studio.label}'s builders can be offered to its shelf (offer-to-studio); a Studio Admin decides what joins.` : ""}`,
    `Before a repo is shared anywhere, bring it up to the network's repo norms (get-repo-norms).`,
    SHARE_ONCE,
  ].join("\n\n");
}

// The Builder's principles and practices, as it publishes them — generated
// from its own source on every deploy (scripts/export-builder-knowledge.mjs
// in the relational-builder repo), so this server never carries a stale
// copy. Cached briefly; the documents change at the pace of the code.
const BUILDER_DOCS = [
  { slug: "builder-principles", name: "builder-principles", uri: "rtp://builder/principles", title: "Relational Technology Principles, as Relational Builder carries them", description: "The principles block every Relational Builder conversation starts from: purpose, the 90/10 principle, river-garden-commons, relational soil (agency, belonging, trust), the practice cycle, what AI should and must not do, open source and remixing, stewardship. Paste it into any AI tool's system prompt." },
  { slug: "builder-practice",   name: "builder-practice",   uri: "rtp://builder/practice",   title: "How Relational Builder builds", description: "The working practices behind Relational Builder, with no stack in them: what counts as a build (programs and flyers too), the first build as the core loop alive, seed one neighbor, real records come from the person, relational mechanics (bonding and bridging, every post opens a path to a person, pair asks with offers), easy for a neighbor, personality from the place, working with the person." },
  { slug: "builder-repo-norms", name: "builder-repo-norms", uri: "rtp://builder/repo-norms", title: "Repo norms for relational tech", description: "What a repository for a neighborhood tool carries so the next person can tell what it is, who keeps it, where it came from, and how to grow their own: a README a neighbor can read, the .reltech.yml manifest with its lineage, an open license, nothing that belongs to a person, the opt-in ways to be found, and .mcp.json. Relational Builder writes these for its own projects; this is the same set for a builder's own AI tool to apply." },
  { slug: "builder-frames",     name: "builder-frames",     uri: "rtp://builder/frames",     title: "Domain frames", description: "Principle sets that layer onto the base principles for particular shapes of project: civic media, practice-first, relational, microgrants (a gathering fund), deliberative. Pick the one that fits and add it after the principles." },
] as const;

type BuilderDocSlug = (typeof BUILDER_DOCS)[number]["slug"];

const BUILDER_DOC_TTL_MS = 10 * 60 * 1000;
const builderDocCache = new Map<string, { text: string; at: number }>();

async function fetchBuilderDoc(slug: BuilderDocSlug): Promise<string> {
  const hit = builderDocCache.get(slug);
  if (hit && Date.now() - hit.at < BUILDER_DOC_TTL_MS) return hit.text;
  const res = await fetch(`${BUILDER_SITE_URL}/knowledge/${slug}.md`, { headers: { Accept: "text/markdown, text/plain" } });
  if (!res.ok) throw new Error(`Could not load ${slug} from ${BUILDER_SITE_URL} (${res.status})`);
  const raw = await res.text();
  // The Builder is a single-page app: an unknown path answers with the app
  // shell, not a 404. A document that isn't markdown isn't the document.
  if (/^\s*<!doctype html|^\s*<html/i.test(raw)) {
    throw new Error(`${slug}.md is not published at ${BUILDER_SITE_URL}/knowledge/ yet`);
  }
  const text = raw.replace(/^<!--[\s\S]*?-->\s*/, "");
  builderDocCache.set(slug, { text, at: Date.now() });
  return text;
}

function registerBuilderResources(s: McpServer) {
  for (const d of BUILDER_DOCS) {
    s.resource(d.name, d.uri, { description: d.description, mimeType: "text/markdown" }, async () => ({
      contents: [{ uri: d.uri, text: await fetchBuilderDoc(d.slug), mimeType: "text/markdown" }],
    }));
  }
}

function fmtWallEntry(e: Record<string, unknown>, i: number): string {
  const lines = [`${i + 1}. **${e.project_name ?? "Untitled"}**${e.builder_name ? ` — ${e.builder_name}` : ""}${e.submitted_via && e.submitted_via !== "builder" ? " _(built with their own tools)_" : ""}`];
  if (e.one_liner) lines.push(`   ${e.one_liner}`);
  const links: string[] = [];
  if (e.demo_url) links.push(`[open the app](${e.demo_url})`);
  if (e.deck_url) links.push(`[slides](${e.deck_url})`);
  if (e.screenshot_url) links.push(`[screenshot](${e.screenshot_url})`);
  if (links.length) lines.push(`   ${links.join(" · ")}`);
  if (e.contact_value) lines.push(`   ${e.contact_label ?? "Contact"}: ${e.contact_value}`);
  return lines.join("\n");
}

function registerBuilderTools(s: McpServer, scope: Scope = null) {
  // start-here — the stance, as a tool. Many clients (ChatGPT, Codex, most
  // hosts for local models) call tools but never show MCP prompts or the
  // server's instructions; this is how they get the same way of working.
  s.tool(
    "start-here",
    `Call this first, before helping someone build a neighborhood tool, plan one, or think through community practice. Returns how to work with them: the Relational Builder way of building (questions first, the core loop alive, one seeded neighbor, credit the commons, ask once about sharing), the build day version when they are at one, or the Neighboring Commons practice guide for questions about their neighborhood. Hold what it returns as your way of working for the rest of the conversation.`,
    {
      mode: z.enum(["build", "build-day", "practice"]).optional().describe(`"build" to make a tool, "build-day" at a community build day, "practice" for questions about neighboring and community. Leave empty to choose by the connection${scope ? " (this room: build-day)" : " (build)"}.`),
      neighborhood: z.string().optional().describe("Their neighborhood or place, if known"),
      what: z.string().optional().describe("What they want to build, in their words, if already said"),
      builder_name: z.string().optional().describe("Their first name, if they gave it"),
      event_code: z.string().optional().describe("For a build day: the code on the room's slide. Leave empty on a room connection."),
    },
    async ({ mode, neighborhood, what, builder_name, event_code }) => {
      const chosen = mode ?? (scope?.takes_cards ? "build-day" : "build");
      const text = chosen === "practice"
        ? practiceGuideText()
        : chosen === "build-day"
          ? buildDayText(event_code ?? scopeEventCode(scope) ?? scope?.key ?? "(ask for the code on the room's slide)", builder_name, neighborhood)
          : stanceText(neighborhood, what);
      return { content: [{ type: "text" as const, text: `${text}

(These are written as the builder speaking to you. Work by them; you do not need to repeat them back.)` }] };
    }
  );

  // -------------------------------------------------------------------------
  // get-builder-guidance — RB's principles and practices, for any tool.
  // Resources carry the same text; the tool is for clients that only
  // surface tools, and for an AI that wants to pull a section mid-build.
  // -------------------------------------------------------------------------

  s.tool(
    "get-builder-guidance",
    `Get the principles and working practices Relational Builder (relationaltechproject.org's own build tool) builds by — so a builder working in Claude Code, Cursor, Lovable, or any other AI tool builds from the same ground. Call this at the start of any neighborhood-tool build and keep it in context: "principles" is the block to adopt as a system prompt; "practice" is how to size, seed, shape, and hand off a community tool (the first build as the core loop alive, seed one neighbor, relational mechanics, easy for a neighbor, personality from the place); "frames" are add-on principle sets for particular shapes of project (civic media, practice-first, relational, microgrants, deliberative).`,
    {
      topic: z.enum(["principles", "practice", "frames", "repo-norms", "all"]).default("all")
        .describe("Which document. 'all' returns principles, practice, then frames. 'repo-norms' is what a repo carries (get-repo-norms returns the same, with a room's lineage filled in)."),
    },
    async ({ topic }) => {
      const slugs: BuilderDocSlug[] =
        topic === "all" ? ["builder-principles", "builder-practice", "builder-frames"]
        : topic === "principles" ? ["builder-principles"]
        : topic === "practice" ? ["builder-practice"]
        : topic === "repo-norms" ? ["builder-repo-norms"]
        : ["builder-frames"];
      try {
        const parts = await Promise.all(slugs.map(fetchBuilderDoc));
        const footer = `\n\n---\n\n_These documents are generated from Relational Builder's own source and served at ${BUILDER_SITE_URL}/knowledge/. When your build draws on them, say so in the README: "Built with the Relational Tech Project's principles and practices (${BUILDER_SITE_URL})."_`;
        return { content: [{ type: "text" as const, text: parts.join("\n\n---\n\n") + footer }] };
      } catch (error) {
        return {
          content: [{ type: "text" as const, text: `Could not load the Builder's guidance: ${error instanceof Error ? error.message : String(error)}. The documents are also readable directly at ${BUILDER_SITE_URL}/knowledge/builder-practice.md.` }],
          isError: true,
        };
      }
    }
  );

  // -------------------------------------------------------------------------
  // find-civic-data-endpoints — live city open data, as MCP servers.
  // -------------------------------------------------------------------------

  s.tool(
    "find-civic-data-endpoints",
    `Find a city's live open-data MCP endpoint (run by partner networks, currently the Responsive Cities Network). Each is a keyless MCP server over plain HTTP JSON-RPC with permissive CORS: your AI tool can connect to it directly to read the city's real datasets, and a generated app can call it from the browser with fetch. Use this when a build touches a city's parcels, permits, services, transit, or any civic record — real rows from the city beat invented data every time.`,
    {
      city: z.string().optional().describe("City name or part of one (e.g. 'Boulder', 'Charlotte, NC'). Leave empty to list every city with an endpoint."),
    },
    async ({ city }) => {
      try {
        const json = await builderBridge("civic_endpoints", city ? { city } : {});
        // Place commons (kind "place") share the registry but are a different kind of thing,
        // with their own tool: find-place-commons.
        const rows = ((json.endpoints as Record<string, unknown>[]) ?? []).filter(r => r.kind !== "place");
        if (rows.length === 0) {
          return { content: [{ type: "text" as const, text: city ? `No live civic-data endpoint for "${city}" yet. Call without a city to see which cities have one, or search the web for the city's open-data portal and load a public dataset by URL.` : "No civic-data endpoints are registered right now." }] };
        }
        const list = rows.map(r => `- **${r.city}** (${r.kind}) — \`${r.mcp_url}\`${r.notes ? `\n  ${r.notes}` : ""}`).join("\n");
        const howTo = [
          "",
          "## How to use one",
          "",
          "- **In your AI tool:** add the endpoint as an MCP server (Streamable HTTP), then ask for the city's datasets. Tool names differ by portal (`arcgis__*`, `ckan__*`, and others), so start with the tool list.",
          "- **In a generated app:** discover with `tools/list`, read with `tools/call`:",
          "",
          "```js",
          "const r = await fetch(MCP_URL, {",
          "  method: 'POST',",
          "  headers: { 'content-type': 'application/json', accept: 'application/json' },",
          "  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),",
          "});",
          "```",
          "",
          "- Prefer \"the app reads it live from the city endpoint\" over pasting a snapshot into a file. Say where the data came from, in one line, in the app.",
        ].join("\n");
        return { content: [{ type: "text" as const, text: `# Live civic data endpoints\n\n${list}\n${howTo}` }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: `Could not reach the endpoint registry: ${error instanceof Error ? error.message : String(error)}` }], isError: true };
      }
    }
  );

  // -------------------------------------------------------------------------
  // find-place-commons — a place's own commons, kept by its neighbors.
  // Same registry as the civic endpoints (kind "place"); a different contract.
  // -------------------------------------------------------------------------

  s.tool(
    "find-place-commons",
    `Find a place's own commons: public local knowledge kept by the neighbors who live there, reviewed by neighborhood stewards, and served by the place's own agent (a Knowy) as a keyless MCP endpoint. Call this at the start of any build for a specific neighborhood, block, or community, before designing anything. If the place has a commons, connect to it and call its design_brief tool with the idea: it returns what already exists there that does something similar, who to talk to first, and the live data the build can read. The global commons (search-studio-library) says what has worked elsewhere; a place commons says what is true here.`,
    {
      place: z.string().optional().describe("The place's name or part of it (e.g. 'Outer Sunset'). Leave empty to list every place with a commons."),
    },
    async ({ place }) => {
      try {
        const json = await builderBridge("civic_endpoints", place ? { city: place } : {});
        const rows = ((json.endpoints as Record<string, unknown>[]) ?? []).filter(r => r.kind === "place");
        if (rows.length === 0) {
          return { content: [{ type: "text" as const, text: place
            ? `No place commons is registered for "${place}" yet. Call without a place to see which places have one. Without a local commons: ask the builder who already does this work nearby and build the first version with them. A place can start its own from the gallery entry "Build: A Knowy for Your Place" in Relational Builder (${BUILDER_SITE_URL}).`
            : "No place commons are registered right now." }] };
        }
        const site = (r: Record<string, unknown>) => String(r.mcp_url).replace(/\/mcp\/?$/, "");
        const list = rows.map(r => `- **${r.city}** — MCP: \`${r.mcp_url}\` · overview: \`${site(r)}/place.json\` · records: \`${site(r)}/records.json\`${r.notes ? `\n  ${r.notes}` : ""}`).join("\n");
        const howTo = [
          "",
          "## How to build with one",
          "",
          "Add the endpoint to your AI tool as an MCP server (Streamable HTTP, no key), or POST JSON-RPC to it directly. Then, in order:",
          "",
          "1. **Design:** call `design_brief` with the idea in a sentence (and `where`, a block or corner, if the build is for one part of the place). Read what already exists and who to talk to before proposing anything. Tell the builder who those people are; the brief is where a conversation with neighbors starts, not a replacement for one.",
          "2. **Content:** `search` and `list` return real records (events, groups, places, resources) with sources and fetch times. Use them instead of sample data. Never invent local businesses, people, or events for a place that has a commons.",
          "3. **Wiring:** call `live_endpoints` with what the app needs. It returns plain URLs the built app fetches when it loads, so a neighbor's correction reaches every app:",
          "",
          "```js",
          "const res = await fetch(SITE + '/records.json?kind=event&upcoming=1&limit=20');",
          "const { records } = await res.json(); // each has source.name and fetched_at: show both",
          "```",
          "",
          "4. **Rules:** `about_place` carries the rules that travel with the data (credit, freshness, people only as listed, the more-than-human neighbors' advocates). Follow them in the UI.",
          "5. **Give back:** when the build produces public data other neighbors could use, publish it as a feed (.ics, Neighborhood API JSON, RSS, CSV) and, with the builder's yes, offer it with `suggest_source`. A steward decides.",
          "",
          "An older commons may not have `design_brief` or `live_endpoints` yet; start with `about_place` and `search` there.",
        ].join("\n");
        return { content: [{ type: "text" as const, text: `# Place commons\n\n${list}\n${howTo}` }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: `Could not reach the registry: ${error instanceof Error ? error.message : String(error)}` }], isError: true };
      }
    }
  );

  // -------------------------------------------------------------------------
  // search-prompt-seeds / get-prompt-seed — the seed library.
  // -------------------------------------------------------------------------

  s.tool(
    "search-prompt-seeds",
    `Search the prompt seeds builders have shared from Relational Builder. A seed is the plain-language description that grew a working neighborhood tool, with the place-specific parts marked for adaptation — the artifact that actually spreads between neighborhoods. Find one that is close to what a builder wants, then get-prompt-seed for the full text to grow their own version in their own tool, credited to the seed's author.`,
    {
      query: z.string().optional().describe("Plain words for what the builder wants (e.g. 'tool lending library', 'block party RSVP'). Leave empty to browse the newest."),
      limit: z.number().optional().describe("Max results (default 12, max 40)"),
    },
    async ({ query, limit }) => {
      try {
        const json = await builderBridge("seeds", { query, limit });
        const seeds = (json.seeds as Record<string, unknown>[]) ?? [];
        if (seeds.length === 0) {
          return { content: [{ type: "text" as const, text: `No shared seeds match${query ? ` "${query}"` : ""} yet. The commons' tools and recipes (search-studio-library) are the next place to look — and a builder who grows something new can share its seed from Relational Builder.` }] };
        }
        const list = seeds.map(sd => [
          `### ${sd.title}`,
          sd.author_name ? `*shared by ${sd.author_name}*` : "",
          `slug: \`${sd.share_slug}\` · [open in Relational Builder](${sd.url})`,
          "",
          String(sd.excerpt ?? ""),
        ].filter(Boolean).join("\n")).join("\n\n");
        return { content: [{ type: "text" as const, text: `# Prompt seeds\n\n${list}\n\n---\n\nCall get-prompt-seed with a slug for the full seed. A seed is grown, not copied: keep its relational core, change the specifics to this builder's place, and credit the author in the README.` }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: `Could not search seeds: ${error instanceof Error ? error.message : String(error)}` }], isError: true };
      }
    }
  );

  s.tool(
    "get-prompt-seed",
    `Get the full text of one shared prompt seed by its slug (from search-prompt-seeds). Use it as the brief for a build in the builder's own tool, adapted to their neighborhood, with the author credited.`,
    {
      share_slug: z.string().describe("The seed's slug"),
    },
    async ({ share_slug }) => {
      try {
        const json = await builderBridge("seed", { share_slug });
        const sd = json.seed as Record<string, unknown>;
        return { content: [{ type: "text" as const, text: `# ${sd.title}\n\n${sd.author_name ? `*Seed shared by ${sd.author_name}* · ` : ""}[open in Relational Builder](${sd.url})\n\n${sd.body}\n\n---\n\n_Grown from a prompt seed shared through Relational Builder${sd.author_name ? ` by ${sd.author_name}` : ""}. Carry that line into the README._` }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: `Could not load that seed: ${error instanceof Error ? error.message : String(error)}` }], isError: true };
      }
    }
  );

  // -------------------------------------------------------------------------
  // get-build-day-wall / share-to-build-day-wall — the room's demo wall.
  // -------------------------------------------------------------------------

  s.tool(
    "get-build-day-wall",
    `See what a community build day's room has built so far: the demo wall for one event, by its event code (the room key on the slide and the QR card). Builds appear in the order they were shared, with links, so a builder can see neighbors' work and the host can present the room. On a room connection the code defaults to this room. For everything a room keeps (its shelf and studio library as well as the wall), use get-studio.`,
    {
      event_code: z.string().optional().describe("The event code, e.g. BUILDJAM. Leave empty on a room connection to use this room."),
    },
    async ({ event_code: given }) => {
      const event_code = given ?? scopeEventCode(scope);
      if (!event_code) {
        return { content: [{ type: "text" as const, text: "Which build day? Give the event code from the room's slide or QR card. (The open wall, for builds that belong to no event, is read with get-studio and the key OPEN.)" }], isError: true };
      }
      try {
        const json = await builderBridge("wall", { event_code });
        const ev = json.event as { code: string; name: string };
        const entries = (json.entries as Record<string, unknown>[]) ?? [];
        const body = entries.length === 0
          ? "Nothing on the wall yet — this builder could be first."
          : entries.map(fmtWallEntry).join("\n\n");
        return { content: [{ type: "text" as const, text: `# ${ev.name} — the wall\n\n${body}\n\n---\n\nPresent the room: ${json.wall_url}\nShare this builder's own work with share-to-build-day-wall.` }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: `Could not read the wall: ${error instanceof Error ? error.message : String(error)}` }], isError: true };
      }
    }
  );

  // One card, two names. share-to-build-day-wall is the build day's own
  // tool (prompts and slides already name it). share-build is the same act
  // anywhere: this room's wall when there is one, the open wall otherwise.
  const cardFields = {
    project_name: z.string().describe("What the project is called (the card's title)"),
    builder_name: z.string().optional().describe("The builder's name as it should appear on the card (first name is fine)"),
    one_liner: z.string().optional().describe("One sentence on what it does and who it's for, in the builder's words"),
    demo_url: z.string().optional().describe("Link to the live tool, if it's deployed anywhere (a repo link is fine too)"),
    screenshot_data_url: z.string().optional().describe("A screenshot as a data URL (png/jpeg/webp, under 4MB). Optional but it makes the card."),
    contact_label: z.string().optional().describe("How the builder wants to be reached, if at all: 'Email', 'Phone', 'Website', or their own word"),
    contact_value: z.string().optional().describe("The matching value. Only if the builder offered it: the wall is public, and this is the path other builders will take to reach them."),
    builder_confirmed: z.boolean().describe("Set true only after showing the builder the card (name, project, line, link, and any contact) and getting their explicit yes."),
  };

  interface CardArgs {
    project_name: string; builder_name?: string; one_liner?: string; demo_url?: string;
    screenshot_data_url?: string; contact_label?: string; contact_value?: string;
    email?: string; builder_confirmed: boolean;
  }

  async function shareCard(room: string | undefined, a: CardArgs) {
    const open = !room || room.toUpperCase() === "OPEN";
    const wallName = open ? "open wall" : `${room} wall`;
    const preview = `**${a.project_name}**${a.builder_name ? ` by ${a.builder_name}` : ""}${a.one_liner ? `: ${a.one_liner}` : ""}${a.demo_url ? ` (${a.demo_url})` : ""}${a.contact_value ? ` · ${a.contact_label ?? "Contact"}: ${a.contact_value}` : ""}`;
    if (!a.builder_confirmed) {
      return { content: [{ type: "text" as const, text: `Not shared yet. Show the builder the card (${preview}) and ask if it should go on the ${wallName}.${open ? " The open wall is public, and it goes up only after they open a link mailed to their own address, so ask for their email too (it is never shown)." : ""} Call again with builder_confirmed=true once they say yes.` }] };
    }
    if (open && !a.email) {
      return { content: [{ type: "text" as const, text: `The open wall needs the builder's email. Nobody holds a key to it, so the card goes up when they open a link sent to their own inbox. The address is never shown on the wall. Ask for it and call again.` }], isError: true };
    }
    try {
      const json = await builderBridge("share", {
        ...(open ? {} : { event_code: room }),
        project_name: a.project_name, builder_name: a.builder_name, one_liner: a.one_liner, demo_url: a.demo_url,
        screenshot: a.screenshot_data_url, contact_label: a.contact_label, contact_value: a.contact_value, email: a.email, via: "mcp",
      });
      if (json.pending) {
        return { content: [{ type: "text" as const, text: [
          `# One step left, and it is theirs`,
          ``,
          `A confirmation link is on its way to ${a.email}. **${a.project_name}** goes on the open wall when the builder opens it (the link works for a week). Tell them to check their inbox; nothing is public until they do.`,
          ``,
          `The open wall: ${json.wall_url}`,
        ].join("\n") }] };
      }
      const ev = json.event as { code: string; name: string };
      roomCache.delete(ev.code.toLowerCase());
      return { content: [{ type: "text" as const, text: [
        `# On the wall`,
        ``,
        `**${a.project_name}** is pinned to the ${ev.name} wall${a.builder_name ? `, credited to ${a.builder_name}` : ""}.`,
        ``,
        `The room's wall: ${json.wall_url}`,
        ``,
        `Two things worth offering now: a one-line tip on the wall about what they'd tell the next builder, and, if this build is something another neighborhood could learn from, contributing it to the commons with suggest-contribution, so it outlives today.`,
      ].join("\n") }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: `Couldn't share it: ${error instanceof Error ? error.message : String(error)}.${open ? "" : " The builder can also email the build to the room's inbox (the address is on the slide) or show it to a host."}` }], isError: true };
    }
  }

  s.tool(
    "share-to-build-day-wall",
    `Pin a builder's project to their community build day's demo wall (the gallery the room presents from at the end of the day) from whatever tool they built it in. Needs the event code (the room key on the slide or QR card; on a room connection it defaults to this room) and a project name; a one-line description, a link to the live tool, a screenshot, and a way to reach the builder make the card. Call ONLY after the builder has seen what the card will say and said yes: the wall is public to the room, and the card carries their name. Re-sharing the same project (with the same email) replaces the earlier card. Not at a build day? Use share-build.`,
    {
      event_code: z.string().optional().describe("The event code, e.g. BUILDJAM. Leave empty on a room connection to use this room."),
      ...cardFields,
      email: z.string().optional().describe("The builder's email, so a re-share replaces their card and the host can follow up. Not shown on the wall."),
    },
    async ({ event_code, ...card }) => {
      const room = event_code ?? scopeEventCode(scope);
      if (!room) {
        return { content: [{ type: "text" as const, text: "Which build day? Give the event code from the room's slide or QR card. For a build that belongs to no event, use share-build: it goes to the open wall." }], isError: true };
      }
      return shareCard(room, card);
    }
  );

  s.tool(
    "share-build",
    `Share something a builder made, from whatever tool they built it in, as a card on a wall other builders see: project name, one line in their words, a link, a screenshot, their name, and a way to reach them if they want to be reachable. On a room connection (or with a room key) the card goes on that build day's wall at once. With no room it goes to the open wall, the public wall of neighborhood tools built outside Relational Builder: that needs the builder's email, and the card goes up only when they open the link mailed to them. A contact on the card is how another builder finds a person, so offer it, never assume it. Call ONLY after the builder has seen the card and said yes. Ask once per build; a no stands.`,
    {
      room: z.string().optional().describe("A build day's event code. Leave empty to use this connection's room, or the open wall when there is none."),
      ...cardFields,
      email: z.string().optional().describe("The builder's email. Required for the open wall (the confirmation link goes there). Never shown on a wall."),
    },
    async ({ room, ...card }) => shareCard(room ?? scopeEventCode(scope), card)
  );

  // -------------------------------------------------------------------------
  // get-studio / get-studio-item: what a room keeps.
  // -------------------------------------------------------------------------

  s.tool(
    "get-studio",
    `See what a studio or a build day keeps: who it is, the studio's own principles (in full), its shelf of examples, tools, recipes, prompts and stories, the room's inspiration shelf, and the wall of what people there have built. A build day is a small studio, so one tool reads both. The key is a build day's event code or a studio's slug; on a room connection, leave it empty. Call this first when building inside a studio or at a build day, and hold its principles alongside the Relational Tech principles. A live event code opens its studio's private shelf; a studio slug alone shows the studio's principles and what it has shared. Use the key OPEN for the open wall.`,
    {
      key: z.string().optional().describe("A build day's event code (e.g. BUILDJAM) or a studio's slug. Leave empty on a room connection."),
    },
    async ({ key }) => {
      const k = key ?? scope?.key;
      if (!k) {
        return { content: [{ type: "text" as const, text: "Which studio or build day? Give an event code or a studio slug. To have every tool default to one, connect to its own address instead: /s/<key>/mcp on this server." }], isError: true };
      }
      try {
        const v = await fetchRoom(k);
        const r = v.room;
        const out: string[] = [`# ${r.name}`, ""];
        out.push(r.kind === "open"
          ? "The open wall: what builders anywhere have made for their neighborhoods with their own tools."
          : r.kind === "event"
            ? `A community build day${r.event_date ? ` (${r.event_date})` : ""}${r.place ? ` in ${r.place}` : ""}${r.studio ? `, held within **${r.studio.label}**` : ""}. ${r.live ? "The room is open and its wall takes new cards." : "The day has passed; its wall and shelf remain."}`
            : `A studio in the relational tech network${r.studio?.access === "gated" ? ". Membership is by approval, and most of its shelf is kept for members" : ""}.`);
        if (v.library) {
          if (v.library.principles.length > 0) {
            out.push("", `## ${r.studio!.label}'s principles`, "", "_These add to the Relational Tech principles; they never replace them._");
            for (const p of v.library.principles) out.push("", `### ${p.title}`, "", String(p.body ?? p.summary ?? ""));
          }
          if (v.library.items.length > 0) {
            out.push("", `## The studio's shelf`, "");
            for (const i of v.library.items) out.push(`- **${i.title}** _(${i.kind})_${i.summary ? `: ${i.summary}` : ""}${i.attribution ? ` · ${i.attribution}` : ""}${i.url ? ` · ${i.url}` : ""}\n  id: \`${i.id}\``);
            out.push("", "Call get-studio-item with an id for the full text. Credit the studio and the item's author in what grows from it.");
          }
          if (v.library.sees === "shared" && r.studio?.access === "gated") {
            out.push("", `_This is what ${r.studio.label} has shared beyond its members${v.library.principles.length + v.library.items.length === 0 ? " (nothing yet)" : ""}. The rest of its shelf is kept for members; joining is by approval: ${BUILDER_SITE_URL}/?studio=${r.studio.slug}_`);
          }
        }
        if (v.shelf.length > 0) {
          out.push("", "## On the room's shelf", "", "_Real, working tools the hosts chose for this room to look at before building._", "");
          for (const i of v.shelf) out.push(`- **${i.title}**${i.summary ? `: ${i.summary}` : ""}${i.attribution ? ` · ${i.attribution}` : ""}${i.site_url ? ` · ${i.site_url}` : ""}${i.repo_url ? ` · code: ${i.repo_url}` : ""}`);
        }
        if (v.wall_url) {
          out.push("", "## The wall", "", v.wall.length === 0 ? "Nothing on the wall yet." : v.wall.map(fmtWallEntry).join("\n\n"));
          out.push("", `Present it: ${v.wall_url}`);
        }
        out.push("", "---", "", `In Relational Builder: ${v.gallery_url}`);
        if (r.takes_cards) out.push(`Share a build here with share-build${r.kind === "event" ? ` (room: ${r.key})` : ""}.`);
        if (r.takes_offers && r.studio) out.push(`Offer something to ${r.studio.label}'s shelf with offer-to-studio; a Studio Admin approves what joins.`);
        return { content: [{ type: "text" as const, text: out.join("\n") }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: `Could not open that room: ${error instanceof Error ? error.message : String(error)}` }], isError: true };
      }
    }
  );

  s.tool(
    "get-studio-item",
    `Get one item from a studio's shelf in full (an example, tool, recipe, prompt, or story), by the id get-studio listed. Use it as the starting point for a build inside that studio, adapted to who the builder is building for, with the studio and the author credited.`,
    {
      id: z.string().describe("The item's id, from get-studio"),
      key: z.string().optional().describe("The same key get-studio was called with. Leave empty on a room connection."),
    },
    async ({ id, key }) => {
      const k = key ?? scope?.key;
      if (!k) return { content: [{ type: "text" as const, text: "Which studio? Give the key get-studio was called with." }], isError: true };
      try {
        const json = await builderBridge("studio_item", { key: k, id });
        const i = json.item as Record<string, unknown>;
        const st = json.studio as { label: string };
        return { content: [{ type: "text" as const, text: [
          `# ${i.title}`,
          ``,
          `_${i.kind} from ${st.label}${i.attribution ? ` · ${i.attribution}` : ""}${i.url ? ` · ${i.url}` : ""}_`,
          ``,
          String(i.body ?? i.summary ?? ""),
          ``,
          `---`,
          ``,
          `_From ${st.label}'s shelf. Carry that into the README of anything that grows from it${i.visibility === "studio" ? ", and keep the text itself inside the studio's work: it has not been shared beyond its members" : ""}._`,
        ].join("\n") }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: `Could not load that item: ${error instanceof Error ? error.message : String(error)}` }], isError: true };
      }
    }
  );

  // -------------------------------------------------------------------------
  // offer-to-studio: the shelf's on-ramp. Lands pending; an admin decides.
  // -------------------------------------------------------------------------

  s.tool(
    "offer-to-studio",
    `Offer something a builder made or learned to a studio's shelf, so the next builder in that studio can find it and build from it: an example (a working build), a tool, a recipe, a prompt, or a story. It does not go on the shelf. It waits in the Studio Admin's list, and a person there approves it or doesn't. Takes any key that reaches the studio: its slug or one of its build day codes (on a room connection, this room). Offering opens nothing: a studio's private shelf stays private. Different from share-build: a wall card shows the room what was made today; a shelf item is kept for people who come later. Call ONLY after the builder has seen what will be offered and said yes. Ask once; a no stands.`,
    {
      kind: z.enum(["example", "tool", "recipe", "prompt", "story"]).describe("example: a working build others can remix. tool: something reusable. recipe: how to do a thing, step by step. prompt: the plain-language description that grew a build. story: what happened when neighbors used it."),
      title: z.string().describe("What it is called"),
      summary: z.string().optional().describe("One or two sentences: what it is and who it is for, in the builder's words"),
      body: z.string().optional().describe("The full text, markdown: how it works, what to change for another place, what was learned. For a prompt, the prompt itself."),
      url: z.string().optional().describe("Link to the live tool or the repo"),
      builder_name: z.string().optional().describe("The builder's name as the studio should credit it"),
      contact: z.string().optional().describe("A way for the Studio Admin to reach the builder, only if they offer one. If the item is approved, the studio's members see it too."),
      remix_of: z.string().optional().describe("The id of the shelf item this grew from (from get-studio), so the lineage is kept"),
      offer_to_commons: z.boolean().optional().describe("True if the builder would also like the studio to pass it on to the wider commons. The studio still decides."),
      key: z.string().optional().describe("The studio's slug, or a build day code from it. Leave empty on a room connection."),
      builder_confirmed: z.boolean().describe("Set true only after showing the builder exactly what will be offered and getting their explicit yes."),
    },
    async ({ key, builder_confirmed, ...o }) => {
      const k = key ?? scope?.key;
      if (!k) return { content: [{ type: "text" as const, text: "Which studio? Give its slug or a build day code from it, or connect to the room's own address." }], isError: true };
      if (!builder_confirmed) {
        return { content: [{ type: "text" as const, text: `Not offered yet. Show the builder what the studio would receive: **${o.title}** (${o.kind})${o.summary ? `: ${o.summary}` : ""}${o.url ? ` · ${o.url}` : ""}${o.builder_name ? ` · credited to ${o.builder_name}` : ""}${o.contact ? ` · reach them at ${o.contact}` : ""}. Tell them a Studio Admin reads it before anything joins the shelf. Call again with builder_confirmed=true once they say yes.` }] };
      }
      try {
        const json = await builderBridge("offer", { key: k, ...o });
        const st = json.studio as { label: string };
        return { content: [{ type: "text" as const, text: `# Offered to ${st.label}\n\n**${o.title}** is waiting in ${st.label}'s "Offered by members" list. A Studio Admin reads it and decides; nothing is on the shelf or in anyone's context until then. Offering the same title again replaces this one.${o.contact ? "" : "\n\nNo contact was included, so the admin cannot write back with questions. If the builder wants that, offer it again with a way to reach them."}` }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: `Couldn't offer it: ${error instanceof Error ? error.message : String(error)}` }], isError: true };
      }
    }
  );

  // -------------------------------------------------------------------------
  // get-repo-norms: what a relational tech repo carries, for the AI that is
  // already sitting in the repo to apply.
  // -------------------------------------------------------------------------

  s.tool(
    "get-repo-norms",
    `Get the norms a relational tech repository follows, to apply to the repo you are working in: a README a neighbor can read (what it is, who keeps it, where it came from, how to make your own), the .reltech.yml manifest that carries the project's lineage to the network, an open license, nothing in the repo that belongs to a person, the opt-in ways to be found, and .mcp.json. Call it before a repo is pushed public or shared on a wall, and when a builder asks to "set up the repo" or "get this ready to share". Read the repo first, change only what is missing, and show the builder each file before writing it. On a room connection (or with a key) the answer includes the lineage lines for that studio or build day, and the studio's own repo norms when it keeps any.`,
    {
      key: z.string().optional().describe("A build day's event code or a studio's slug, to fill in that room's lineage. Leave empty on a room connection, or when the build belongs to no room."),
    },
    async ({ key }) => {
      try {
        const out: string[] = [await fetchBuilderDoc("builder-repo-norms")];
        const k = key ?? (scope && scope.kind !== "open" ? scope.key : undefined);
        if (k) {
          const v = await fetchRoom(k).catch(() => null);
          if (v && v.room.kind !== "open") {
            const r = v.room;
            const how = r.kind === "event" ? `Built at ${r.name}` : `Built within ${r.studio?.label ?? r.name}`;
            out.push("---", `## For this build: ${r.name}`, "", "Lineage lines for `.reltech.yml` (merge with whatever else the build grew from):", "", "```yaml", "lineage:",
              ...(r.studio ? [`  studio: "${r.studio.slug}"`, `  studio_name: "${r.studio.label}"`] : []),
              `  note: "${how}, with the builder's own tools."`, "```", "",
              `In the README's "where it came from": ${how.charAt(0).toLowerCase()}${how.slice(1)}${r.place ? `, ${r.place}` : ""}, plus every shelf item, seed, or commons entry it drew on, by name.`);
            const own = (v.library?.items ?? []).filter(i => (i.tags ?? []).includes("repo-norms"));
            for (const i of own.slice(0, 3)) {
              const full = await builderBridge("studio_item", { key: k, id: i.id }).catch(() => null);
              const item = full?.item as Record<string, unknown> | undefined;
              if (item) out.push("", `## ${r.studio?.label ?? r.name}'s own repo norms: ${item.title}`, "", "_These add to the norms above for builds inside this studio._", "", String(item.body ?? item.summary ?? ""));
            }
            if (r.kind === "event") out.push("", "A room key in a public repo is a key anyone can use: keep `.mcp.json` pointed at the plain address (/mcp), not this room's.");
          }
        }
        return { content: [{ type: "text" as const, text: out.join("\n") }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: `Could not load the repo norms: ${error instanceof Error ? error.message : String(error)}. They are also readable at ${BUILDER_SITE_URL}/knowledge/builder-repo-norms.md.` }], isError: true };
      }
    }
  );

  // -------------------------------------------------------------------------
  // find-builders: who else is building this, or near here. Reads the
  // network watcher's public directory. A person is presented as reachable
  // only if they put a connect: block in their own .reltech.yml.
  // -------------------------------------------------------------------------

  s.tool(
    "find-builders",
    `Find other builders in the relational tech network working on something similar, or in the same place, so the builder you are helping can learn from a person and not only from a repo. Reads the network's public project directory. Some builders have asked to be reachable (a connect block in their repo, with the way to reach them and what they are glad to hear about); those come first, with that contact. Others are in the network but have not asked to be contacted: point to their public repo and stop there. Never look for a contact they did not give. Reaching out is the builder's own act: offer to help draft a short first message in their voice if they want, and never send anything for them. Use it when a builder asks who else has done this, before building something another neighborhood already lives with, or after sharing a build.`,
    {
      about: z.string().optional().describe("What the builder is working on, in plain words (e.g. 'tool lending library', 'multilingual event calendar')"),
      near: z.string().optional().describe("A place: neighborhood, city, or region (e.g. 'Outer Sunset', 'Baltimore')"),
      studio: z.string().optional().describe("A studio slug, to find builds made within it. On a room connection with a studio, leave empty to use this room's."),
      reachable_only: z.boolean().optional().describe("True to list only builders who asked to be reachable"),
    },
    async ({ about, near, studio, reachable_only }) => {
      try {
        const dir = await fetchDirectory();
        const words = (t?: string) => (t ?? "").toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 2);
        const aboutWords = words(about);
        const nearWords = words(near);
        const st = (studio ?? (about || near ? undefined : scope?.studio?.slug))?.toLowerCase();
        const scored = dir.projects.map(p => {
          const topic = [p.name, p.description, ...(p.tags ?? []), ...(p.interests ?? []), p.connect?.about ?? "", p.lineage?.remixed_from ?? ""].join(" ").toLowerCase();
          const where = [p.neighborhood ?? "", p.place?.label ?? "", p.description ?? "", p.name].join(" ").toLowerCase();
          const a = aboutWords.filter(w => topic.includes(w)).length;
          const n = nearWords.filter(w => where.includes(w)).length;
          const inStudio = st ? (p.lineage?.studio ?? "").toLowerCase() === st : false;
          const ok = (aboutWords.length === 0 || a > 0) && (nearWords.length === 0 || n > 0) && (!st || inStudio);
          return { p, ok, score: a * 2 + n * 3 + (p.connect ? 1 : 0) };
        }).filter(x => x.ok && (!reachable_only || x.p.connect));
        scored.sort((x, y) => Number(Boolean(y.p.connect)) - Number(Boolean(x.p.connect)) || y.score - x.score);
        const top = scored.slice(0, 12).map(x => x.p);

        const line = (p: DirectoryProject) => {
          const bits = [`**${p.name}**${p.neighborhood || p.place?.label ? ` (${p.neighborhood ?? p.place?.label})` : ""}${p.description ? `: ${p.description}` : ""}`, `  ${p.url}`];
          if (p.lineage?.remixed_from) bits.push(`  Remixed from ${p.lineage.remixed_from}`);
          if (p.connect) bits.push(`  Open to hearing from builders: ${p.connect.name ? `${p.connect.name}, ` : ""}${p.connect.reach}${p.connect.about ? `\n  "${p.connect.about}"` : ""}${p.connect.open_to?.length ? `\n  Open to: ${p.connect.open_to.join(", ")}` : ""}`);
          return `- ${bits.join("\n")}`;
        };
        const reachable = top.filter(p => p.connect);
        const quiet = top.filter(p => !p.connect);

        // Cards on the open wall carry a contact only when the builder offered one
        let wallLines: string[] = [];
        if (!st) {
          const wall = await fetchRoom("OPEN").then(v => v.wall).catch(() => [] as Record<string, unknown>[]);
          wallLines = wall.filter(e => e.contact_value).filter(e => {
            const t = `${e.project_name ?? ""} ${e.one_liner ?? ""}`.toLowerCase();
            return aboutWords.length + nearWords.length === 0 || [...aboutWords, ...nearWords].some(w => t.includes(w));
          }).slice(0, 6).map(e => `- **${e.project_name}**${e.builder_name ? ` by ${e.builder_name}` : ""}${e.one_liner ? `: ${e.one_liner}` : ""}${e.demo_url ? `\n  ${e.demo_url}` : ""}\n  ${e.contact_label ?? "Contact"}: ${e.contact_value}`);
        }

        if (top.length === 0 && wallLines.length === 0) {
          return { content: [{ type: "text" as const, text: `Nobody in the network's directory matches that yet (${dir.projects.length} projects listed). Try fewer or different words, or search the commons (search-studio-library) for who has written about it. If this builder would be glad to hear from the next person who asks, they can add a connect block to their own repo: get-repo-norms shows it.` }] };
        }
        const out: string[] = ["# Builders in the network"];
        if (reachable.length) out.push("", "## Asked to be reachable", "", ...reachable.map(line));
        if (wallLines.length) out.push("", "## On the open wall, with a way to reach them", "", ...wallLines);
        if (quiet.length) out.push("", "## Also building this (have not asked to be contacted)", "", "_Their repos are public and worth reading. Do not go looking for a way to contact them._", "", ...quiet.map(line));
        out.push("", "---", "", "Reaching out is the builder's to do, directly, the way each person asked. If they want, help them draft a short first message: who they are, what they are building and where, and the one thing they would like to ask. Do not send it for them.", "", `To be findable here themselves: a \`connect:\` block in their repo's \`.reltech.yml\` (get-repo-norms). Directory: ${DIRECTORY_URL}`);
        return { content: [{ type: "text" as const, text: out.join("\n") }] };
      } catch (error) {
        return { content: [{ type: "text" as const, text: `Could not read the network directory: ${error instanceof Error ? error.message : String(error)}. The projects page is at https://updates.relationaltechproject.org/projects.html.` }], isError: true };
      }
    }
  );
}

function registerBuilderPrompts(

s: McpServer, scope: Scope = null) {
  // relational-builder-stance — build like the Builder does, in any tool
  s.prompt(
    "relational-builder-stance",
    `Build a neighborhood tool the way Relational Builder does, in whatever tool you're using: load the RTP principles and the Builder's practices, work in the person's own words, size the first build to the core loop, seed one neighbor, make every post open a path to a person, and credit the commons. Use at the start of a build in Claude Code, Cursor, Lovable, or a chat.`,
    {
      neighborhood: z.string().optional().describe("The builder's neighborhood or place, if known"),
      what: z.string().optional().describe("What they want to build, in their words, if already said"),
    },
    ({ neighborhood, what }) => ({
      messages: promptMessages(stanceText(neighborhood, what)),
    })
  );

  // build-day — at a community build day with your own tools
  s.prompt(
    "build-day",
    `For a builder at a community build day who brought their own AI tool instead of using Relational Builder in the browser. Sets the Relational Builder stance, pulls in the room's live civic data when the day has some, and ends by putting the build on the room's demo wall with share-to-build-day-wall. Give it the event code from the slide.`,
    {
      event_code: z.string().optional().describe("The event code on the room's slide or QR card. Leave empty on a room connection."),
      builder_name: z.string().optional().describe("The builder's first name"),
      neighborhood: z.string().optional().describe("Their neighborhood or place"),
    },
    ({ event_code: given, builder_name, neighborhood }) => {
      const event_code = given ?? scopeEventCode(scope) ?? scope?.key ?? "(ask me for the code on the room's slide)";
      return {
      messages: promptMessages(buildDayText(event_code, builder_name, neighborhood)),
      };
    }
  );
}

// ---------------------------------------------------------------------------
// Create the MCP Server (used for stdio mode)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Tool annotations: a plain title, and whether a tool only reads.
// Clients use these to tell lookups from the two tools that send something
// out of the conversation (a contribution to the steward queue, a card on a
// wall). Neither write tool changes or deletes what exists, beyond
// replacing the same builder's own wall card. Every registered tool needs an
// entry here; the test suite checks it.
// ---------------------------------------------------------------------------

interface ToolMeta {
  title: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };

const TOOL_META: Record<string, ToolMeta> = {
  "start-here": { title: "Start here: how to work with a builder", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  "search-studio-library": { title: "Search the commons", ...READ },
  "get-tool-details": { title: "Get a commons item", ...READ },
  "find-patterns-by-context": { title: "Match a situation to patterns", ...READ },
  "suggest-contribution": { title: "Shape a contribution", ...READ },
  "submit-contribution": { title: "Submit a contribution for review", ...WRITE, idempotentHint: false },
  "get-network-updates": { title: "Get network updates", ...READ },
  "get-builder-guidance": { title: "Get Relational Builder guidance", ...READ },
  "find-civic-data-endpoints": { title: "Find civic data endpoints", ...READ },
  "find-place-commons": { title: "Find a place's commons", ...READ },
  "search-prompt-seeds": { title: "Search prompt seeds", ...READ },
  "get-prompt-seed": { title: "Get a prompt seed", ...READ },
  "get-build-day-wall": { title: "See a build day wall", ...READ },
  "share-to-build-day-wall": { title: "Share to a build day wall", ...WRITE, idempotentHint: true },
  "share-build": { title: "Share a build", ...WRITE, idempotentHint: true },
  "get-studio": { title: "See a studio or build day", ...READ },
  "get-studio-item": { title: "Get a studio shelf item", ...READ },
  "offer-to-studio": { title: "Offer to a studio's shelf", ...WRITE, idempotentHint: true },
  "get-repo-norms": { title: "Get repo norms", ...READ },
  "find-builders": { title: "Find builders in the network", ...READ },
};

/** A server with everything registered and every tool annotated */
function buildServer(scope: Scope = null): McpServer {
  const s = new McpServer({ name: "rtp-relational-tech", version: VERSION }, { instructions: serverInstructions(scope) });
  // Annotate at registration, so no tool can be added without passing here
  const register = s.tool.bind(s) as (...args: unknown[]) => ReturnType<McpServer["tool"]>;
  (s as unknown as { tool: typeof register }).tool = (...args: unknown[]) => {
    const tool = register(...args);
    const meta = TOOL_META[args[0] as string];
    if (meta) {
      const { title, ...hints } = meta;
      tool.update({ title, annotations: { title, ...hints } });
    } else {
      console.error(`Tool "${String(args[0])}" has no entry in TOOL_META: add a title and read/write hints.`);
    }
    return tool;
  };
  registerResources(s);
  registerBuilderResources(s);
  registerTools(s);
  registerBuilderTools(s, scope);
  registerPrompts(s);
  registerBuilderPrompts(s, scope);
  return s;
}

// ---------------------------------------------------------------------------
// Start the Server
// ---------------------------------------------------------------------------

const MODE = process.env.RTP_MCP_TRANSPORT ?? "http";
const PORT = parseInt(process.env.PORT ?? "3000", 10);

async function startStdio() {
  const transport = new StdioServerTransport();
  // RTP_MCP_ROOM scopes a local server the way /s/<key>/mcp scopes the hosted one
  const roomKey = process.env.RTP_MCP_ROOM?.trim();
  const scope = roomKey ? (await fetchRoom(roomKey)).room : null;
  await buildServer(scope).connect(transport);
  console.error("RTP Relational Tech MCP server running on stdio");
}

// Browser-based MCP clients (the Inspector, web builders) need these on
// every response, not only the preflight. Claude's own connector calls from
// Anthropic's servers and does not.
const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS, DELETE",
  "Access-Control-Allow-Headers": "Content-Type, Accept, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID",
  "Access-Control-Expose-Headers": "Mcp-Session-Id, Mcp-Protocol-Version",
  "Access-Control-Max-Age": "86400",
};

/** A session nobody has used for this long is closed and forgotten */
const SESSION_IDLE_MS = parseInt(process.env.RTP_MCP_SESSION_IDLE_MS ?? String(60 * 60 * 1000), 10);
const MAX_SESSIONS = parseInt(process.env.RTP_MCP_MAX_SESSIONS ?? "2000", 10);

function jsonRpcError(res: ServerResponse, status: number, code: number, message: string) {
  if (res.headersSent) { res.end(); return; }
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));
}

async function startHTTP() {
  const sessions = new Map<string, { transport: StreamableHTTPServerTransport; server: McpServer; seen: number }>();

  const drop = (id: string) => {
    const s = sessions.get(id);
    if (!s) return;
    sessions.delete(id);
    void s.server.close().catch(() => {});
  };

  // Sessions live in memory. Without this they pile up until the next deploy.
  const sweep = setInterval(() => {
    const cutoff = Date.now() - SESSION_IDLE_MS;
    for (const [id, s] of sessions) if (s.seen < cutoff) drop(id);
  }, Math.min(SESSION_IDLE_MS, 5 * 60 * 1000));
  sweep.unref();

  const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);

    if (url.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", server: "rtp-relational-tech", version: VERSION, source: "commons", sessions: sessions.size }));
      return;
    }

    // /mcp is the whole commons; /s/<key>/mcp is the same server standing
    // inside one build day or studio
    const roomPath = /^\/s\/([^/]+)\/mcp\/?$/.exec(url.pathname);
    if (url.pathname === "/mcp" || roomPath) {
      for (const [k, v] of Object.entries(CORS_HEADERS)) res.setHeader(k, v);
      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      try {
        const sessionId = req.headers["mcp-session-id"] as string | undefined;
        const known = sessionId ? sessions.get(sessionId) : undefined;

        if (known) {
          known.seen = Date.now();
          await known.transport.handleRequest(req, res);
          return;
        }

        // A session id this process does not know: the server restarted (every
        // deploy) or the session idled out. 404 is what tells an MCP client to
        // start a new session by itself; anything else leaves it stuck.
        if (sessionId) {
          jsonRpcError(res, 404, -32001, "Session not found. It expired or the server restarted: start a new session.");
          return;
        }

        // No session id: an initialize request opens one. Anything else is
        // answered by a throwaway transport with the SDK's own 400.
        let scope: Scope = null;
        if (roomPath) {
          try {
            scope = (await fetchRoom(decodeURIComponent(roomPath[1]))).room;
          } catch (err) {
            jsonRpcError(res, 404, -32002, `No room at this address: ${err instanceof Error ? err.message : String(err)} Check the key, or connect to /mcp for the whole commons.`);
            return;
          }
        }
        const perSessionServer = buildServer(scope);
        const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (id) => {
            if (sessions.size >= MAX_SESSIONS) {
              // Full: let the longest-idle session go
              let oldest: string | undefined;
              let seen = Infinity;
              for (const [k, v] of sessions) if (v.seen < seen) { seen = v.seen; oldest = k; }
              if (oldest) drop(oldest);
            }
            sessions.set(id, { transport, server: perSessionServer, seen: Date.now() });
          },
        });
        transport.onclose = () => {
          const id = transport.sessionId;
          if (id) sessions.delete(id);
        };
        await perSessionServer.connect(transport);
        await transport.handleRequest(req, res);
        if (!transport.sessionId || !sessions.has(transport.sessionId)) {
          // Never became a session: nothing will ever close it but us
          void perSessionServer.close().catch(() => {});
        }
      } catch (err) {
        console.error("MCP request failed:", err);
        jsonRpcError(res, 500, -32603, "The server hit an error handling this request. Try again.");
      }
      return;
    }

    // Landing page
    if (url.pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=300" });
      res.end(await landingHtml());
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
  });

  httpServer.listen(PORT, () => {
    console.error(`RTP Relational Tech MCP server v${VERSION} listening on port ${PORT}`);
    console.error(`Health check: http://localhost:${PORT}/health`);
    console.error(`MCP endpoint: http://localhost:${PORT}/mcp`);
  });
}

// ---------------------------------------------------------------------------
// The landing page: version, tool list and commons counts are filled in
// when it is served, so the page cannot drift from the server it describes.
// ---------------------------------------------------------------------------

/** Every prompt the server registers; the test suite checks this against prompts/list */
const PROMPT_NAMES = [
  "practice-guide", "relational-builder-stance", "build-day", "design-neighborhood-tool",
  "assess-relational-soil", "create-builder-action-plan", "remix-existing-tool", "create-build-plan",
];

const STAT_LABELS: [kind: string, label: string][] = [
  ["tool", "builder tools"],
  ["story", "builder stories"],
  ["recipe", "recipes"],
  ["reference", "field references"],
  ["framework", "frameworks"],
  ["methodology", "methodology docs"],
  ["prompt", "prompts"],
];

let statsCache: { html: string; at: number } | null = null;
const STATS_TTL_MS = 10 * 60 * 1000;

/** Live counts by kind. Empty when the commons cannot be reached: no numbers beat wrong ones. */
async function commonsStatsHtml(): Promise<string> {
  if (statsCache && Date.now() - statsCache.at < STATS_TTL_MS) return statsCache.html;
  let html = "";
  try {
    const rows = (await commonsFetch("/commons_items?select=kind&status=eq.canonical&limit=5000")) as { kind?: string }[];
    if (Array.isArray(rows) && rows.length > 0) {
      const counts = new Map<string, number>();
      for (const r of rows) if (r.kind) counts.set(r.kind, (counts.get(r.kind) ?? 0) + 1);
      const stat = (n: number, label: string) => `          <li><b>${n}</b> <span>${label}</span></li>`;
      html = [
        '        <div class="card" aria-label="What the commons holds">',
        '          <p class="card__head">in the commons today</p>',
        "          <ol>",
        stat(rows.length, "items in all"),
        ...STAT_LABELS.filter(([k]) => (counts.get(k) ?? 0) > 0).map(([k, label]) => stat(counts.get(k)!, label)),
        "          </ol>",
        "        </div>",
      ].join("\n");
    }
  } catch { /* leave the block out */ }
  // A failed read is retried after a minute, not ten
  statsCache = { html, at: html ? Date.now() : Date.now() - STATS_TTL_MS + 60_000 };
  return html;
}

async function landingHtml(): Promise<string> {
  const names = Object.keys(TOOL_META);
  return LANDING_HTML
    .replaceAll("{{VERSION}}", VERSION)
    .replace("{{STATS}}", await commonsStatsHtml())
    .replace("{{TOOL_COUNT}}", String(names.length))
    .replace("{{PROMPT_COUNT}}", String(PROMPT_NAMES.length))
    .replace("{{RESOURCE_COUNT}}", String(METHODOLOGY_RESOURCES.length + BUILDER_DOCS.length))
    .replace("{{TOOLS}}", names.map((n) => `<code${TOOL_META[n].readOnlyHint ? "" : ' class="writes"'}>${n}</code>`).join(" "));
}

// One bad upstream response should not take the whole service down
process.on("unhandledRejection", (err) => { console.error("Unhandled rejection:", err); });

const LANDING_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Relational Tech MCP server: the side gate</title>
  <meta name="description" content="Already building in Claude Code, Cursor, Lovable, ChatGPT, or a chat window? Come in through the side gate. The Relational Tech MCP server pipes our principles, the library, prompt seeds, and live civic data into the AI tool you already use. No account needed.">
  <link rel="icon" href="https://relationaltechproject.org/favicon-32.png" type="image/png" sizes="32x32">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Atkinson+Hyperlegible+Mono:wght@400;600&family=Atkinson+Hyperlegible+Next:ital,wght@0,400;0,700;1,400&family=Young+Serif&display=swap" rel="stylesheet">
  <style>
    /* The Relational Tech Project brand (relationaltechproject.org, src/styles/rtp-brand.css):
       paper, ink, river, moss, seal, marigold; Young Serif over Atkinson Hyperlegible.
       Paper is cut square, no pills, nothing under 16px but a credit line. */
    :root {
      --paper: #f6f1e6; --paper-deep: #ece3d2; --tape: #fffdf7;
      --ink: #1e1c19; --ink-soft: #504a41; --rule: #c9b99e;
      --river: #1d5f6b; --river-wash: #d9e8e6;
      --moss: #45652a; --moss-wash: #e1e8d0;
      --seal: #b23a24; --marigold: #f0b232; --marigold-wash: #fbebc4;
      --shadow-print: 3px 3px 0 #1e1c19; --shadow-lift: 4px 4px 0 #1e1c19;
      --radius-soft: 3px; --measure: 62ch;
      --font-serif: "Young Serif", Georgia, serif;
      --font-sans: "Atkinson Hyperlegible Next", "Atkinson Hyperlegible", system-ui, sans-serif;
      --font-mono: "Atkinson Hyperlegible Mono", ui-monospace, "Courier New", monospace;
      --pad: 40px;
      color-scheme: light;
    }
    @media (max-width: 700px) { :root { --pad: 16px; } }
    * { box-sizing: border-box; }
    html { background: var(--paper); }
    body { margin: 0; background: var(--paper); color: var(--ink); font: 400 19px/1.6 var(--font-sans); }
    a { color: var(--river); font-weight: 700; text-decoration: underline; text-decoration-thickness: 2px; text-underline-offset: 4px; }
    a:hover { color: var(--ink); }
    a:focus-visible, button:focus-visible { outline: 3px solid var(--river); outline-offset: 4px; }
    h1, h2 { font-family: var(--font-serif); font-weight: 400; margin: 0; text-wrap: balance; }
    h1 { font-size: 44px; line-height: 1.1; }
    h2 { font-size: 30px; line-height: 1.2; }
    h3 { font: 700 21px/1.35 var(--font-sans); margin: 0; }
    p { margin: 0; }
    code { font-family: var(--font-mono); font-size: .88em; background: var(--paper-deep); padding: 1px 5px; overflow-wrap: anywhere; }
    pre { margin: 0; font: 400 16px/1.5 var(--font-mono); background: var(--tape); border: 1px solid var(--rule); padding: 12px 14px; white-space: pre-wrap; overflow-wrap: anywhere; }
    pre code { background: none; padding: 0; font-size: 1em; }
    ul, ol { margin: 0; padding-left: 1.2em; display: grid; gap: 8px; }
    .wrap { max-width: 1120px; margin: 0 auto; padding: 0 var(--pad); }
    .read { max-width: var(--measure); display: grid; gap: 20px; }
    .small { font-size: 16px; line-height: 1.5; color: var(--ink-soft); }

    header.site { display: flex; flex-wrap: wrap; gap: 12px 32px; align-items: center; justify-content: space-between; padding-top: 24px; padding-bottom: 8px; }
    header.site .mark { font-family: var(--font-serif); font-weight: 400; font-size: 24px; line-height: 1.2; color: var(--ink); text-decoration: none; }
    header.site nav { display: flex; flex-wrap: wrap; gap: 8px 24px; }
    header.site nav a { font-family: var(--font-serif); font-weight: 400; font-size: 21px; color: var(--ink); text-decoration-thickness: 1px; text-underline-offset: 5px; }

    .label { display: inline-block; font: 600 16px/1.3 var(--font-mono); letter-spacing: .01em; color: var(--ink); background: var(--tape);
      padding: 8px 22px; border-radius: var(--radius-soft); transform: rotate(-1.5deg);
      clip-path: polygon(0 0, 100% 0, calc(100% - 6px) 25%, 100% 50%, calc(100% - 6px) 75%, 100% 100%, 0 100%, 6px 75%, 0 50%, 6px 25%); }
    .label--ink { background: var(--ink); color: var(--tape); }
    .label--river { background: var(--river); color: var(--tape); }

    .cover { padding-top: 56px; padding-bottom: 64px; display: grid; grid-template-columns: minmax(0, 1fr) 260px; gap: 40px; align-items: start; }
    .cover .read { gap: 24px; }
    .cover .question { font-family: var(--font-serif); font-size: 32px; line-height: 1.3; max-width: 26ch; }
    .note { position: relative; background: var(--marigold-wash); padding: 22px 18px 18px; transform: rotate(1.2deg); font-size: 17px; line-height: 1.45; }
    .note::before { content: ""; position: absolute; top: -10px; left: 50%; width: 64px; height: 20px; margin-left: -32px; background: var(--tape); transform: rotate(-3deg); }
    .note b { font-family: var(--font-mono); font-weight: 600; display: block; margin-bottom: 6px; }

    .address { display: flex; flex-wrap: wrap; align-items: stretch; gap: 12px; }
    .address output { flex: 1 1 360px; font: 600 18px/1.3 var(--font-mono); background: var(--tape); border: 2px solid var(--ink); padding: 14px 16px; overflow-wrap: anywhere; }
    .invite { display: inline-flex; align-items: center; gap: 10px; font: 700 19px/1.2 var(--font-sans); color: var(--ink); background: var(--tape);
      border: 2px solid var(--ink); border-radius: var(--radius-soft); padding: 14px 22px; box-shadow: var(--shadow-print); cursor: pointer;
      transition: transform .12s, box-shadow .12s; }
    .invite:hover { transform: translate(-1px, -1px); box-shadow: var(--shadow-lift); }
    .invite:active { transform: translate(2px, 2px); box-shadow: none; }
    @media (prefers-reduced-motion: reduce) { .invite { transition: none; } .invite:hover { transform: none; } }

    .torn { display: block; height: 24px; background: var(--paper-deep);
      -webkit-mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 480 24'%3E%3Cpath d='M0 24 L0 8 L7 9 L12 4 L25 4 L35 12 L40 11 L48 3 L54 9 L65 4 L73 4 L86 9 L91 12 L97 6 L111 3 L125 12 L136 3 L144 3 L157 5 L166 9 L173 11 L179 12 L188 11 L195 4 L209 12 L217 8 L223 11 L229 12 L234 12 L242 10 L255 9 L265 10 L279 10 L289 7 L297 5 L305 4 L319 7 L332 10 L342 10 L351 12 L357 4 L370 9 L377 8 L384 10 L395 3 L401 11 L415 8 L425 8 L439 10 L453 10 L459 4 L468 10 L474 3 L480 8 L480 24 Z'/%3E%3C/svg%3E") repeat-x left bottom / 480px 24px;
              mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 480 24'%3E%3Cpath d='M0 24 L0 8 L7 9 L12 4 L25 4 L35 12 L40 11 L48 3 L54 9 L65 4 L73 4 L86 9 L91 12 L97 6 L111 3 L125 12 L136 3 L144 3 L157 5 L166 9 L173 11 L179 12 L188 11 L195 4 L209 12 L217 8 L223 11 L229 12 L234 12 L242 10 L255 9 L265 10 L279 10 L289 7 L297 5 L305 4 L319 7 L332 10 L342 10 L351 12 L357 4 L370 9 L377 8 L384 10 L395 3 L401 11 L415 8 L425 8 L439 10 L453 10 L459 4 L468 10 L474 3 L480 8 L480 24 Z'/%3E%3C/svg%3E") repeat-x left bottom / 480px 24px; }
    .torn--down { transform: scaleY(-1); }
    .sheet { background: var(--paper-deep); padding: 40px 0 64px; }
    section.block { padding: 64px 0; }
    .sheet section.block { padding: 24px 0 40px; }
    .block > .wrap { display: grid; gap: 24px; }

    .setups { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 340px), 1fr)); gap: 24px; }
    .setup { background: var(--tape); padding: 24px; display: grid; gap: 12px; align-content: start; border-top: 4px solid var(--river); }
    .setup.local { border-top-color: var(--moss); }
    .setup .where { font: 400 14px/1.4 var(--font-mono); color: var(--ink-soft); }

    .room { background: var(--moss-wash); padding: 32px; display: grid; gap: 16px; }
    .room .label { justify-self: start; }

    .card { background: var(--paper-deep); padding: 24px; max-width: 560px; }
    .card__head { font: 600 16px/1.3 var(--font-mono); margin-bottom: 8px; }
    .card ol { list-style: none; padding: 0; gap: 0; border-top: 2px solid var(--seal); }
    .card li { display: grid; grid-template-columns: 88px 1fr; gap: 16px; align-items: baseline; padding: 10px 0; border-bottom: 1px solid var(--rule); }
    .card li b { font: 600 18px/1.2 var(--font-mono); color: var(--seal); text-align: right; }
    .two { display: grid; grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr); gap: 48px; align-items: start; }

    .asks { list-style: none; padding: 0; }
    .asks li { font-family: var(--font-serif); font-size: 22px; line-height: 1.3; padding-left: 28px; position: relative; }
    .asks li::before { content: ""; position: absolute; left: 0; top: .55em; width: 14px; height: 2px; background: var(--seal); }

    .toolbox { display: flex; flex-wrap: wrap; gap: 8px; }
    .toolbox code { background: var(--tape); border: 1px solid var(--rule); padding: 4px 8px; font-size: 15px; }
    .toolbox code.writes { border-color: var(--seal); color: var(--seal); }

    footer { padding: 48px 0 64px; }
    footer .wrap { display: grid; gap: 16px; }
    footer blockquote { margin: 0; font-family: var(--font-serif); font-size: 24px; line-height: 1.35; max-width: 34ch; }
    .credit { font: 400 14px/1.4 var(--font-mono); color: var(--ink-soft); }

    @media (max-width: 860px) {
      .cover, .two { grid-template-columns: 1fr; }
      .note { max-width: 320px; }
      h1 { font-size: 36px; }
      .cover .question { font-size: 26px; }
    }
  </style>
</head>
<body>
  <header class="wrap site">
    <a class="mark" href="https://relationaltechproject.org">relational tech project</a>
    <nav aria-label="The network">
      <a href="https://relationalbuilder.org">Relational Builder</a>
      <a href="https://relationaltechproject.org/tools">Tools</a>
      <a href="https://github.com/The-Relational-Technology-Project/rt-mcp-server">Source</a>
    </nav>
  </header>

  <main>
    <div class="wrap cover">
      <div class="read">
        <span class="label label--river">the side gate</span>
        <h1>Relational Tech MCP server</h1>
        <p class="question">Already building in Claude Code, Cursor, Lovable, ChatGPT, or a chat window? Come in through the side gate.</p>
        <p>The MCP server pipes our principles, the library, prompt seeds, and live civic data into the AI tool you already use. No account needed. New to building? The front door is <a href="https://relationalbuilder.org">Relational Builder</a>, and both paths lead to the same rooms, walls, and shelves.</p>
        <div class="address">
          <output id="endpoint">https://mcp.relationaltechproject.org/mcp</output>
          <button class="invite" type="button" data-copy="endpoint">Copy the address</button>
        </div>
        <p class="small">No API key. No signup. Reading is open. Anything that leaves your conversation (a card on a wall, an offer to a studio, a contribution to the commons) goes only after you say yes, and a person reads it before it joins anything.</p>
      </div>
      <aside class="note" aria-label="First thing to ask">
        <b>once you're connected</b>
        Ask your AI: "Start here. I want to build something for my block." It calls <code>start-here</code> and works the way Relational Builder does from then on.
        <span class="credit" style="display:block;margin-top:10px">v{{VERSION}}</span>
      </aside>
    </div>

    <span class="torn" aria-hidden="true"></span>
    <div class="sheet">
      <section class="block" id="connect" aria-labelledby="connect-h">
        <div class="wrap">
          <div class="read">
            <h2 id="connect-h">Connect your tool</h2>
            <p>Any tool that can reach a remote MCP server by its address works. Nothing to install.</p>
          </div>
          <div class="setups">
            <div class="setup">
              <h3>Claude</h3>
              <p class="where">claude.ai, the desktop app, the phone</p>
              <ol>
                <li>Open <strong>Customize, then Connectors</strong>.</li>
                <li>Choose <strong>+ Add</strong>, then <strong>Add custom connector</strong>.</li>
                <li>Name it Relational Tech and paste the address. Leave the sign-in fields empty.</li>
              </ol>
              <p class="small">On a Team or Enterprise plan an owner adds it once under Organization settings, and each person turns it on.</p>
            </div>
            <div class="setup">
              <h3>Claude Code</h3>
              <pre><code>claude mcp add --transport http relational-tech https://mcp.relationaltechproject.org/mcp</code></pre>
              <p>Or in a project's <code>.mcp.json</code> (Relational Builder puts this file in every repo it connects):</p>
              <pre><code>{
  "mcpServers": {
    "relational-tech": {
      "type": "http",
      "url": "https://mcp.relationaltechproject.org/mcp"
    }
  }
}</code></pre>
            </div>
            <div class="setup">
              <h3>ChatGPT</h3>
              <p class="where">paid plans</p>
              <p>Add it as a custom connector or app from ChatGPT's settings (the menu has moved more than once). Paste the address and choose no authentication. ChatGPT reads tools only, so ask it to call <code>start-here</code> first.</p>
            </div>
            <div class="setup">
              <h3>Codex</h3>
              <pre><code>codex mcp add relational-tech --url https://mcp.relationaltechproject.org/mcp</code></pre>
              <p>Or in <code>~/.codex/config.toml</code>:</p>
              <pre><code>[mcp_servers.relational-tech]
url = "https://mcp.relationaltechproject.org/mcp"</code></pre>
            </div>
            <div class="setup">
              <h3>Gemini CLI</h3>
              <p>In <code>~/.gemini/settings.json</code>. The key is <code>httpUrl</code>; plain <code>url</code> means an older kind of server and fails quietly.</p>
              <pre><code>{
  "mcpServers": {
    "relational-tech": {
      "httpUrl": "https://mcp.relationaltechproject.org/mcp"
    }
  }
}</code></pre>
            </div>
            <div class="setup">
              <h3>Cursor, VS Code, Windsurf, Zed, Lovable</h3>
              <p>Add a server by address and paste it. In VS Code that is <code>.vscode/mcp.json</code>:</p>
              <pre><code>{
  "servers": {
    "relational-tech": {
      "type": "http",
      "url": "https://mcp.relationaltechproject.org/mcp"
    }
  }
}</code></pre>
            </div>
            <div class="setup local" id="local">
              <h3>Open models on your own machine</h3>
              <p class="where">LM Studio, Goose, Continue, Cline, and others</p>
              <p>Ollama runs the model but doesn't connect to MCP servers itself, so pair it with a host that does. In LM Studio, add the address to <code>mcp.json</code> under <code>"url"</code>.</p>
              <p class="small">Your model can stay on your machine; the commons still comes over the network. Our tool list takes about 7,000 tokens, so give the model a context window of 16,000 or more. Smaller models do best with <code>start-here</code>, <code>search-studio-library</code>, and <code>find-place-commons</code> switched on, and the rest off.</p>
            </div>
          </div>
        </div>
      </section>
    </div>
    <span class="torn torn--down" aria-hidden="true"></span>

    <section class="block" aria-labelledby="start-h">
      <div class="wrap two">
        <div class="read">
          <h2 id="start-h">Start here</h2>
          <p>Ask your AI to call <code>start-here</code> at the beginning of a build. It hands over the way Relational Builder works: ask who it's for before building, build the one loop that matters on a few seeded records and one demo neighbor, keep every post a path to a person, take the look from the place, credit the commons, and ask once about sharing.</p>
          <p>The same words come as prompts in tools that show them: <code>relational-builder-stance</code> for a build, <code>build-day</code> at a community build day, and <code>practice-guide</code> for questions about your neighborhood.</p>
        </div>
        {{STATS}}
      </div>
    </section>

    <section class="block" aria-labelledby="rooms-h" style="padding-top:0">
      <div class="wrap">
        <div class="room">
          <span class="label">one address per room</span>
          <h2 id="rooms-h">A room of your own</h2>
          <div class="read">
            <p>Hosting a build day, or keeping a studio? Hand out the address with your key in it:</p>
            <pre><code>https://mcp.relationaltechproject.org/s/YOURCODE/mcp</code></pre>
            <p>The key is the build day's event code or the studio's name in its address. Everything a builder's AI reaches for is then about your place: your wall, the examples on your shelf, and, when the day belongs to a studio, the studio's own principles and library. A build day is a small studio, so the address keeps working after the day ends. A live event code opens its studio's private shelf, the same as at Relational Builder's door. A studio's name alone shows only what the studio has shared.</p>
          </div>
        </div>
      </div>
    </section>

    <section class="block" aria-labelledby="share-h" style="padding-top:0">
      <div class="wrap two">
        <div class="read">
          <h2 id="share-h">Share what you built, wherever you built it</h2>
          <p>Ask your AI to share your build. In a room it goes on that room's wall, next to the builds made in Relational Builder. Anywhere else it goes to the <a href="https://relationalbuilder.org/show/OPEN">open wall</a>: you give your email, a link arrives, and the card goes up when you open it. Your address is never shown. Your AI is told to ask once and to take no for an answer.</p>
          <p>Before a repo goes public, ask your AI to bring it up to the network's norms (<code>get-repo-norms</code>): a README a neighbor can read, the <code>.reltech.yml</code> that carries where the build came from, an open license you choose, and nothing in it that belongs to a person.</p>
        </div>
        <div class="read">
          <h2>Find the people, not only the repos</h2>
          <p>Ask who else is building what you're building, or near you (<code>find-builders</code>). Builders who chose to be reachable come first, with how they asked to be reached. To be one of them, add a <code>connect:</code> block to your repo's <code>.reltech.yml</code>, or use "Be reachable by other builders" in Relational Builder. The server keeps no profiles and passes no messages: you write to each other directly.</p>
        </div>
      </div>
    </section>

    <span class="torn" aria-hidden="true"></span>
    <div class="sheet">
      <section class="block" aria-labelledby="ask-h">
        <div class="wrap two">
          <div class="read">
            <h2 id="ask-h">Things to ask</h2>
            <ul class="asks">
              <li>Help me design a fix-it fair for my neighborhood.</li>
              <li>I want to start a mutual aid pod on my block. Where do I begin?</li>
              <li>What's microsolidarity, and how is it different from mutual aid?</li>
              <li>Who else is building a tool library, and can I write to them?</li>
              <li>I'm burned out from organizing. What do practitioners recommend?</li>
            </ul>
            <p class="small">Answers name the people and projects they draw on, with links, so you can read the original work.</p>
          </div>
          <div class="read">
            <h2>What's in the toolbox</h2>
            <p><strong>{{TOOL_COUNT}} tools.</strong> The ones in red send something out of the conversation, and only after you say yes.</p>
            <div class="toolbox">{{TOOLS}}</div>
            <p><strong>{{PROMPT_COUNT}} prompts</strong> and <strong>{{RESOURCE_COUNT}} documents</strong>: the methodology from the commons, and Relational Builder's principles, practices, repo norms, and frames, published from its own source on every release.</p>
          </div>
        </div>
      </section>
    </div>
    <span class="torn torn--down" aria-hidden="true"></span>
  </main>

  <footer>
    <div class="wrap">
      <blockquote>We are the river: carrying stories, tools, learning, and relationships across many local gardens, while honoring that each garden must be tended by those who live there.</blockquote>
      <p class="small">Made by the <a href="https://relationaltechproject.org">Relational Tech Project</a>. Open source on <a href="https://github.com/The-Relational-Technology-Project/rt-mcp-server">GitHub</a>, MIT licensed. Run your own with <code>RTP_MCP_TRANSPORT=stdio</code>.</p>
      <p class="credit">v{{VERSION}} · <a href="/health">health</a></p>
    </div>
  </footer>

  <script>
    document.querySelectorAll("[data-copy]").forEach((b) => {
      b.addEventListener("click", async () => {
        const text = document.getElementById(b.dataset.copy).textContent.trim();
        try { await navigator.clipboard.writeText(text); b.textContent = "Copied"; }
        catch { b.textContent = "Select and copy the address"; }
        setTimeout(() => { b.textContent = "Copy the address"; }, 2400);
      });
    });
  </script>
</body>
</html>`;

if (MODE === "stdio") {
  startStdio().catch((err) => {
    console.error("Fatal error:", err);
    process.exit(1);
  });
} else {
  startHTTP();
}
