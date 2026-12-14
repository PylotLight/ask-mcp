# ask-mcp

[![npm](https://img.shields.io/npm/v/@pylotlight/ask-mcp)](https://www.npmjs.com/package/@pylotlight/ask-mcp)
[![license MIT](https://img.shields.io/badge/license-MIT-blue)](package.json)
[![bun](https://img.shields.io/badge/runtime-bun%20%E2%89%A51.2-f9f1e1)](package.json)

An MCP tool that asks **you** questions — as real HTML forms in the browser. The agent calls `ask`, a form opens, and the call blocks until you answer. Approvals, choices, tables, markdown, short forms in; structured, validated answers out.

## How it works

1. The agent calls `ask` with a title, context blocks, and an input.
2. A form opens in your browser — or, on clients with MCP elicitation (opencode, Claude Desktop, Cursor…), a simple question renders natively in-chat. The tool call waits — minutes, not seconds.
3. You answer, cancel, or it times out. The agent gets validated structured data.

Built-in question tools (opencode's `question`, Claude Code's `AskUserQuestion`) render as inline chat chips: no room for context, loose free-text answers, nothing saved afterwards. ask-mcp gives every question a proper surface instead — with a live queue you can cancel from an admin panel, a history of every spec and response, and archived renders of exactly what you saw.

## Screenshots

**Choice cards** — multi-select grid over the starfield background.

![Choice cards](docs/screenshots/choice-cards.png)

**Free-text escape hatch** — the always-live input row over the dot-grid background.

![Other input](docs/screenshots/other-input.png)

**Plan approval** — long-form context with the sticky action bar over contour lines.

![Sticky bar](docs/screenshots/sticky-bar.png)

**Info blocks** — headings, tables, callouts, and diffs on minimal.

![Blocks](docs/screenshots/blocks.png)

## Install

Recommended — the client spawns the server over stdio (no port to manage; form pages still open over loopback HTTP):

```bash
bunx @pylotlight/ask-mcp@latest --stdio
```

Or install globally and run the same flag:

```bash
bun i -g @pylotlight/ask-mcp          # → `ask-mcp --stdio`
```

Requires Bun ≥ 1.2.

### Connect your client

One command — detects opencode, Claude Code, and Claude Desktop, adds the `ask` server to each, and installs `/ask-admin`:

```bash
bunx @pylotlight/ask-mcp@latest install
```

Existing entries are left alone unless `--force`; every touched file is backed up to `.bak` first.

- `--client opencode|claude-code|claude-desktop` — target one client (default: all detected)
- `--force` — overwrite an existing `ask` entry

The installer also sets opencode's `experimental.mcp_timeout`: blocking asks need a long tool timeout (client defaults ~30 s kill them — ten minutes is a good start; match it with `--timeout-ms`).

Other MCP clients: launch the package over stdio — command `bunx`, args `["@pylotlight/ask-mcp@latest", "--stdio"]` (the `install` command pins the exact installed version instead; bunx caches unpinned specs, so pinning is what keeps clients current). A small loopback HTTP server serves the form pages (falls back to a free port if 8787 is busy).

Running the agent on a NAS / container / remote pod? Same binary, hosted flags: `--host 0.0.0.0 --port <n> --base-url https://<public-origin>` plus tokens — see [docs/hosting.md](docs/hosting.md).

## Slash command (opencode / openchamber)

```bash
bunx @pylotlight/ask-mcp@latest install-commands   # installs /ask-admin
```

`/ask-admin` opens the admin panel in the browser. All `ask` flows stay agent-driven via the MCP tools. See [docs/commands.md](docs/commands.md).

## Admin panel

`/admin` just opens on the default localhost bind — no setup. Live asks with one-click cancel, the artifact history trail, a config editor (safe fields apply live), and template CRUD. A token (`--admin-token`, falling back to `--auth-token`) adds a sign-in gate for shared machines and network binds. See [docs/admin.md](docs/admin.md).

## Features

- **Five input kinds** — `approve`, `single_choice`, `multi_choice`, `text`, `form`, with type inference and server-side validation.
- **Free-text escape hatch** — every choice prompt renders a live text input under the options (opt out with `other: false`): pair it with a selection to add specifics, or answer with it alone. The answer arrives as `otherText`.
- **Native answers** — clients with MCP elicitation (opencode, Claude Desktop, Cursor…) answer block-free asks — approvals, single choice, text, short forms — in-chat; asks with context blocks always open the rendered form. `surface: "browser"` forces the form everywhere. Same result shape either way.
- **Progress** — blocking asks emit MCP progress notifications, so hosts show elapsed time instead of a dead spinner; pending pages also count down to expiry.
- **AFK-aware timeout** — the form's countdown *pauses while its tab is open and visible* (client heartbeat) and resumes when you're away; `--timeout-ms 0` waits for you forever. A timeout that follows contact reports when the user was last seen, so the agent can pick its next move.
- **Info blocks** — headings, paragraphs, markdown (safe subset), callouts, steps, option cards, tables, diffs, trees (branching flow or indented list), dividers.
- **Dry run** — `dryRun: true` validates, renders, and archives without blocking, opening, or prompting. Self-check a form before the real call.
- **Artifacts** — every ask persisted (`spec.json`, `response.json`, `render.html`) under `~/.config/ask-mcp/YYYY-MM-DD/<token>/`, with retention pruning.
- **Live pages** — status tracked over SSE; after answering, a settle view shows what was recorded plus a permalink, with auto-close countdown + Close now / Stay open / Copy link (`--settle-view-ms`, default 3 s; `0` stays open).
- **Keyboard-first** — `1`–`9` to pick, `Enter` to confirm, `⌘/Ctrl+Enter` from text areas.
- **Themes** — four monochrome form backgrounds (`minimal`, `starfield`, `dots`, `contour`) with tunable density and motion, per-install or live from the admin Config tab.
- **HTTP twin** — `POST /api/ask` + `GET /api/templates` give scripts and CI the same pipeline as the MCP tool.
- **Safe by construction** — escaped rendering, strict schemas, per-ask 128-bit capability tokens, strict CSP, loopback-by-default binding.

## Docs

- [docs/ask-tool.md](docs/ask-tool.md) — input kinds, inference rules, native elicitation, result shapes, templates
- [docs/admin.md](docs/admin.md) — the admin panel
- [docs/commands.md](docs/commands.md) — templates, HTTP API, slash command
- [docs/hosting.md](docs/hosting.md) — hosted / reverse-proxy mode (NAS, containers, OpenChamber)
- [docs/reference.md](docs/reference.md) — CLI flags, security model, development, roadmap
