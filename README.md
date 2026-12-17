# RT MCP Server

Hosted MCP service for the [Relational Tech Project](https://relationaltechproject.org) — RTP methodology, neighborhood recipes, frameworks, and field references, accessible to any AI builder tool via URL.

> "We are the river — carrying stories, tools, learning, and relationships across many local gardens, while honoring that each garden must be tended by those who live there."

Made in the Outer Sunset, for neighborhoods everywhere.

---

## What This Does

The RT MCP Server is the hosted gateway to the **RTP global commons** — a shared library of neighborhood practice and relational tech knowledge that any MCP-compatible AI tool can query.

When you connect your AI tool to this server, you get access to **275+ canonical items** (and growing as Studios across the network contribute back):

- **8 RTP methodology docs** — the foundational frameworks (core principles, three layers, builder spectrum, embedded design, measurement, playbooks, challenges, network)
- **7 frameworks** — cross-practice patterns like the 10 Principles of Neighboring, 5 Cs of Community, Asset-Based Community Development
- **63 neighborhood recipes** — actionable how-tos with ingredients, steps, variations, and stories (block parties, mutual aid pods, repair cafes, restorative circles, skillshares, and many more)
- **197 field references** — practitioners' work, organizations, books, and research (Block Party USA, Priya Parker, Dean Spade, ABCD Institute, microsolidarity, and dozens more)

As of v0.2.0 the server queries the commons live — no hardcoded knowledge — so the catalog grows automatically as items are added.

The hosted endpoint is at **`https://mcp.relationaltechproject.org/mcp`**. For a local stdio version, set `RTP_MCP_TRANSPORT=stdio` when running the same code.

---

## For Builders: Connect Your AI Tool

Point your AI tool at the MCP endpoint. No API key, no signup.

### Claude (the app or claude.ai)

No config file. Open **Customize → Connectors**, choose **+ Add → Add custom connector**, name it *Relational Tech*, and paste `https://mcp.relationaltechproject.org/mcp`. Leave the sign-in fields empty. It then works in the browser, the desktop app, and on your phone. On a Team or Enterprise plan an owner adds it once under Organization settings → Connectors.

### Claude Code

```bash
claude mcp add --transport http relational-tech https://mcp.relationaltechproject.org/mcp
```

Or in a project's `.mcp.json`:

```json
{
  "mcpServers": {
    "relational-tech": {
      "type": "http",
      "url": "https://mcp.relationaltechproject.org/mcp"
    }
  }
}
```

### Cursor, Windsurf, Zed, Lovable, anything else MCP-compatible

Add a remote server by URL: `https://mcp.relationaltechproject.org/mcp`, Streamable HTTP transport. Nothing to install.

### Once you're connected

**Building a tool in your own stack?** Invoke the **`relational-builder-stance`** prompt. It loads the principles and working practices that [Relational Builder](https://relationalbuilder.org) builds by (the first build as the core loop alive, one seeded neighbor, every post opening a path to a person, a look that comes from the place) so Claude Code, Cursor, Lovable, or a plain chat builds from the same ground. The same text is available any time through `get-builder-guidance` and the `rtp://builder/*` resources.

**At a community build day with your own tools?** Invoke **`build-day`** with the event code from the room's slide. Your AI sets the Builder stance, looks at what the room has shared (`get-build-day-wall`), pulls the city's live open data when the day has some (`find-civic-data-endpoints`), and when something works pins it to the room's demo wall (`share-to-build-day-wall`) next to the builds made in the Builder itself. Builders who would rather email can send the project to the build day inbox on the slide with the event code in the subject line, a link, and a screenshot; it lands on the same wall.

**Keeping a studio, or hosting a build day?** Hand out the address with your key in it: `https://mcp.relationaltechproject.org/s/<key>/mcp`, where the key is the build day's event code or the studio's slug. The connection then starts inside your place: its instructions name it, `get-studio` returns your wall, your shelf, and (when the day belongs to a studio) the studio's principles and library, and the wall tools default to your room. See [Rooms](#rooms-one-address-per-studio-or-build-day).

**Built something outside a build day?** Ask your AI to share it (`share-build`). With no room it goes to the open wall at [relationalbuilder.org/show/OPEN](https://relationalbuilder.org/show/OPEN): the builder gives an email, a link arrives, and the card goes up when they open it.

**Working through a neighborhood question?** Try invoking the **`practice-guide`** prompt first — it puts your AI into a Neighboring Commons practice-guide stance for the rest of the conversation: relationships-first, asset-based, citing practitioners by name, calibrating confidence honestly, inviting contribution.

Then ask things like:

- "Help me design a fix-it fair for my neighborhood"
- "I want to start a mutual aid pod on my block — where do I begin?"
- "What's microsolidarity, and how does it differ from mutual aid?"
- "How do I host a block party? What does Vanessa Elias do at Block Party USA?"
- "I'm feeling burned out from community organizing — what do practitioners recommend?"

The server will surface relevant recipes, frameworks, methodology, and practitioner references, with attribution and source URLs so you can read the full work.

---

## What's Inside

### Resources (RTP methodology)

Nine RTP methodology docs are exposed as MCP resources at stable URIs. Content is fetched live from the commons on each request — update once in the commons, see it everywhere.

| Resource URI | What It Contains |
|---|---|
| `rtp://knowledge/core-principles` | Technology accountable to people, the river metaphor, relationships first, asset-based approach, speed of trust |
| `rtp://knowledge/relational-tech-practice` | The four dimensions: purpose, process (embedded design), math (1:100), path (scale deep, spread horizontal) |
| `rtp://knowledge/three-layers` | Neighborhood infrastructure layers — relational, information, action — with the Outer Sunset as reference |
| `rtp://knowledge/builder-spectrum` | Five stages of a builder's journey: curious → experimenting → building → sustaining → scaling |
| `rtp://knowledge/measurement` | Measuring what matters: agency, belonging, and trust |
| `rtp://knowledge/embedded-design` | Complete guide to the embedded design methodology |
| `rtp://knowledge/playbooks` | Step-by-step playbooks: communication channels, gatherings, calendars, mutual aid, asset mapping |
| `rtp://knowledge/challenges` | Navigating trust, burnout, scale, access, language barriers, conflict, momentum |
| `rtp://knowledge/network` | RTP network, adjacent movements, connection patterns for builders |

### Resources (Relational Builder's principles and practices)

Four more resources at `rtp://builder/*` carry what Relational Builder's own AI builds by. They are generated from the Builder's source on every deploy (`scripts/export-builder-knowledge.mjs` in the relational-builder repo) and served at `relationalbuilder.org/knowledge/*.md`, so this server never holds a stale copy.

| Resource URI | What It Contains |
|---|---|
| `rtp://builder/principles` | The principles block every Builder conversation starts from, ready to paste into any system prompt |
| `rtp://builder/practice` | How Relational Builder builds: what counts as a build, the first build as the core loop, seed one neighbor, relational mechanics, easy for a neighbor, personality from the place, working with the person |
| `rtp://builder/repo-norms` | What a repo for a neighborhood tool carries: README, `.reltech.yml`, license, no personal data, opt-in ways to be found, `.mcp.json` |
| `rtp://builder/frames` | Domain frames (civic media, practice-first, relational, microgrants, deliberative) to layer on for particular shapes of project |

### Tools (commons API)

| Tool | What It Does |
|---|---|
| `search-studio-library` | Full-text ranked search across the commons (recipes, frameworks, methodology, references, tools, stories). Filterable by kind. |
| `get-tool-details` | Full body + community notes + linked items for one item by name match |
| `find-patterns-by-context` | Describe a builder's situation (with stage/need); returns matched commons items + stage-specific guidance |
| `suggest-contribution` | Guided framework for shaping a builder's experience into a commons contribution |
| `submit-contribution` | Send a confirmed draft to the steward review queue (nothing publishes without a human) |
| `get-network-updates` | Recent activity across the relational tech network (from the Watcher feed) |

### Tools (Relational Builder bridge)

These reach the Builder's own backend through its `commons-bridge` edge function. No key; the demo wall takes the room's event code.

| Tool | What It Does |
|---|---|
| `start-here` | The stance as a tool: the Relational Builder way of building, the build day version (the default on a room address), or the Neighboring Commons practice guide. The same text as the `relational-builder-stance`, `build-day`, and `practice-guide` prompts, for clients that never show prompts or server instructions (ChatGPT, Codex, most hosts for local models) |
| `get-builder-guidance` | The `rtp://builder/*` documents as a tool call (`principles`, `practice`, `frames`, or `all`), for clients that only surface tools |
| `find-civic-data-endpoints` | A city's live open-data MCP endpoint (keyless, CORS-friendly, run by partner networks) and how to read it from an AI tool or a generated app |
| `find-place-commons` | A place's own commons (a Knowy place pack): local knowledge kept by neighbors, with a design brief, real records, and live endpoints for a build |
| `search-prompt-seeds` / `get-prompt-seed` | The seed library: plain-language prompts builders shared from Relational Builder, to grow a tool's own version elsewhere with the author credited |
| `get-build-day-wall` | One community build day's demo wall, by event code |
| `share-to-build-day-wall` | Pin a project to that wall from any tool, after the builder has seen the card and said yes |
| `share-build` | The same card anywhere: this room's wall on a room connection, otherwise the open wall, where the card goes up only after the builder opens a link mailed to them |
| `get-studio` | What a studio or build day keeps: the studio's principles in full, its shelf, the room's inspiration shelf, and the wall. Key = event code or studio slug; empty on a room connection |
| `get-studio-item` | One studio shelf item in full, by id |
| `offer-to-studio` | Offer an example, tool, recipe, prompt, or story to a studio's shelf. It lands in the Studio Admin's "Offered by members" list in Relational Builder; a person approves it or doesn't. Needs a live build day code from the studio |
| `get-repo-norms` | What a relational tech repo carries (README, `.reltech.yml` lineage, license, no personal data, opt-in ways to be found, `.mcp.json`), for the AI already in the repo to apply. In a room: that studio's lineage lines, plus any shelf item the studio tagged `repo-norms` |
| `find-builders` | Who else is building this, or near here, from the network watcher's public directory (`updates.relationaltechproject.org/projects.json`). A contact appears only for builders who put a `connect:` block in their own `.reltech.yml`; everyone else is a link to a public repo. No profiles, no relayed messages |

### Rooms: one address per studio or build day

`/mcp` is the whole commons. `/s/<key>/mcp` is the same server already standing inside one place. Nobody runs a second server; a host or Studio Admin hands out a URL.

- **The key** is a build day's event code (`/s/BUILDJAM/mcp`) or a studio's slug (`/s/thread/mcp`). An unknown key answers 404 at `initialize`.
- **What changes:** the server's `instructions` name the room and tell the AI to call `get-studio` first; `get-studio`, `get-studio-item`, `get-build-day-wall`, `share-to-build-day-wall`, `share-build`, and the `build-day` prompt default to the room. Every other tool is unchanged, and the global commons is still there.
- **A build day is a small studio.** It has a wall, a shelf, a place, and keepers. When its code names a studio, the room is that studio's and the library comes along. After the day ends the address still reads the wall and shelf; it stops taking cards.
- **Who sees a studio's private shelf:** whoever holds a live event code that names the studio, the same rule that seats a key holder in the studio at Relational Builder's door. A studio slug alone, or a lapsed code, sees only items a Studio Admin has shared. Pending offers never leave. The rule is enforced in the Builder's `commons-bridge`, not here.
- **Two doors, one room.** Relational Builder in the browser and this server are two interfaces onto the same build day or studio: the same wall, the same shelf, the same Studio Admin approving what joins it. A wall card goes up at once (the room key is the trust, and a host can take it down); a shelf offer waits for an admin.
- **A studio's own repo norms.** Tag a shelf item `repo-norms` and `get-repo-norms` serves it after the network's norms on that studio's room connections.
- **Locally:** `RTP_MCP_ROOM=<key>` scopes a stdio server the same way.

### Sharing, and the one rule about asking

The server's instructions and the `relational-builder-stance` prompt carry one rule for every client: when something works, ask once whether the builder wants to share it, nearest place first (their room's wall, then the open wall, then the commons), and take no for an answer. The open wall has no room key, so the builder's own inbox is the key: `share-build` sends a confirmation link and nothing is public until it is opened. A way to reach the builder goes on a card only when they offer it; that contact is the path between builders, and the server holds no profiles and carries no messages.

### Prompts (guided workflows)

| Prompt | What It Does |
|---|---|
| `practice-guide` | **Start here for questions.** Adopt the Neighboring Commons practice-guide stance for the conversation — relationships-first, asset-based, cite practitioners, calibrate confidence, invite contribution. |
| `relational-builder-stance` | **Start here for builds.** Build the way Relational Builder does, in any tool: principles as ground, the Builder's practices as method, commons and seeds searched first, the core loop built alive, credit carried. |
| `build-day` | At a community build day with your own tools: stance, the room's wall, live civic data, build day sizing, and the build pinned to the wall at the end. Takes the event code. |
| `design-neighborhood-tool` | Guided embedded design process for creating neighborhood-scale tools |
| `assess-relational-soil` | Assess agency, belonging, and trust in a neighborhood |
| `create-builder-action-plan` | Personalized action plan: this week, this month, this quarter |
| `remix-existing-tool` | Adapt an existing tool or recipe for a new neighborhood |

---

## Endpoints

| Path | Description |
|---|---|
| `/` | Landing page with connection instructions |
| `/mcp` | MCP Streamable HTTP endpoint (what AI tools connect to) |
| `/s/<key>/mcp` | The same endpoint scoped to one build day (event code) or studio (slug). See Rooms |
| `/health` | Health check returning JSON status, version, source, and the number of open sessions |

---

## Configuration

The server reads its commons connection from environment variables, all with sensible defaults so it works out of the box:

| Env Var | Default | Purpose |
|---|---|---|
| `RTP_COMMONS_URL` | `https://odowkowcinyoxejyzhwl.supabase.co` | Commons Supabase project URL |
| `RTP_COMMONS_ANON_KEY` | (baked in — public anon key) | Read-only access (RLS enforces canonical-only) |
| `PORT` | `3000` | HTTP port (most hosts set automatically) |
| `RTP_MCP_TRANSPORT` | `http` | Set to `stdio` for local CLI mode |
| `RTP_MCP_ROOM` | none | In stdio mode, a build day's event code or a studio's slug: scopes the server the way `/s/<key>/mcp` does |
| `RTP_BUILDER_SITE_URL` | `https://relationalbuilder.org` | Where the Builder publishes `/knowledge/*.md` |
| `RTP_MCP_SESSION_IDLE_MS` | `3600000` (one hour) | How long an unused session is kept before it is closed |
| `RTP_MCP_MAX_SESSIONS` | `2000` | Ceiling on open sessions; the longest-idle one goes first |
| `RTP_DIRECTORY_URL` | `https://updates.relationaltechproject.org/projects.json` | The network watcher's project directory, read by `find-builders` |
| `RTP_BUILDER_BRIDGE_URL` | the Builder project's `commons-bridge` function | The Builder's door for walls, rooms, civic endpoints, and seeds |

---

## Deploying

Standard Node 20+ HTTP server: `npm install && npm run build && npm start`.

`main` deploys to production. `npm test` builds the server, boots it on a spare port, and checks what clients depend on (the version, tool annotations, session handling, CORS, the landing page); CI runs it on every pull request and push to `main`.

**Sessions live in memory.** A deploy or restart forgets them, and the server answers a forgotten session id with `404`, which is what tells an MCP client to start a new session by itself. Idle sessions close after an hour.

**Releasing:** bump `version` in `package.json`. The server info, `/health`, and the landing page all read it. Adding a tool means adding its entry to `TOOL_META` in `index.ts` (a title, and whether it only reads); the tests fail without one.

### Railway

1. Connect this repo at [railway.app](https://railway.app)
2. Auto-detects Node.js — deploy
3. Endpoint at `https://your-app.up.railway.app/mcp`

### Render

1. New Web Service at [render.com](https://render.com)
2. Build: `npm install && npm run build`
3. Start: `npm start`

### Anywhere Node 20+

Respects `PORT`. No other configuration required.

---

## How It Fits Together

```
                     ┌─────────────────────────────────────┐
                     │  RTP COMMONS (Supabase)             │
                     │  275+ canonical items               │
                     │  commons_items + embeddings +       │
                     │  full-text search RPCs              │
                     └─────────────┬───────────────────────┘
                                   │ read (anon key, RLS)
                          ┌────────▼────────┐
                          │ rt-mcp-server   │
                          │ (this repo)     │
                          │                 │
                          │ mcp.relational  │
                          │ techproject.org │
                          └────────┬────────┘
                                   │ Streamable HTTP
                                   │
                ┌──────────────────┼──────────────────┐
                │                  │                  │
          Claude Code           Cursor          Claude Desktop
                                                 + any MCP client

     ┌──────────────────────────────────────────────────────┐
     │  RELATIONAL BUILDER (relationalbuilder.org)          │
     │  /knowledge/*.md — principles, practice, frames      │
     │  commons-bridge  — demo wall, civic endpoints, seeds │
     │                    + the build day inbox (Resend)    │
     └──────────────────────────────────────────────────────┘
                 read by the rt-mcp-server bridge tools
```

The commons also powers Sidekick in the Relational Tech Studio. Connect your AI to this server and you have access to the same library Sidekick draws from — plus the `practice-guide` prompt and the methodology resources at stable URIs.

---

## Contributing

This server is open source and part of the broader relational tech commons. PRs welcome.

The most useful contributions right now:

- **Better commons content**: contribute recipes, stories, or community notes via [studio.relationaltechproject.org/library](https://studio.relationaltechproject.org/library) — the commons grows from there
- **New MCP tools or prompts**: if you've found a useful query pattern, propose it
- **Bug reports**: anything broken in how the server formats responses, handles errors, or surfaces items
- **Civic commons integrations**: connecting more knowledge sources beyond what's in the commons today

---

## License

MIT — use freely, remix generously, tend your garden.

---

*Made by the [Relational Tech Project](https://relationaltechproject.org) · [Studio](https://studio.relationaltechproject.org) · hello@relationaltechproject.org*

## Builder

Josh Nesbit – co-founder of Relational Tech Project, building with neighbors in the Outer Sunset in SF.
Reach me by email: josh@relationaltechproject.org
