# AGENTS.md — ask-mcp

Dev guide for coding agents working in this repo. Read this first; only open source files when you need the details behind a claim.

## What this is

`@pylotlight/ask-mcp` — a local MCP server whose one tool, `ask`, blocks the calling agent until the user answers: an HTML form in their browser, or — on elicitation-capable clients — a native in-chat form for simple asks. Same primitives are exposed over plain HTTP (`POST /api/ask`) and via an admin panel (`/admin`), so the interaction pipeline is shared, not duplicated. ESM TypeScript, zod v4, MCP SDK, Bun ≥ 1.2 (`bun check` / `bun test` / `bun build`).

Docs: `README.md` (usage) · `docs/admin.md` (panel + config file + admin API) · `docs/commands.md` (templates, /api/ask, /ask-admin) · `docs/admin-roadmap.md` (phased next steps) · `docs/feature-ideas.md` (giant expansion brainstorm — start here when picking new features) · `docs/surface-a-mcp-apps.md` (deferred MCP Apps design).

## Commands

```bash
bun run typecheck   # bun check — run before declaring done
bun run build       # bun build --target=bun → dist/index.js (single-file bundle, zero runtime deps)
bun run test        # bun test (tests import from bun:test)
bun src/index.ts [flags]   # run the server from source
```

`--help` on the server prints the full CLI; `src/config.ts` is the source of truth for flags/env.

## Architecture map

```
src/index.ts        entrypoint: config → stores → http server → signals; `--stdio` adds the stdin/stdout MCP transport (client-spawned). Dispatches `install-commands`.
src/config.ts       CLI > env > config file > defaults. zod-validated. writeConfigFile() saves with .bak.
src/version.ts      single VERSION constant (keep in sync with package.json).
src/schema/         zod schemas: blocks, input spec (lenient inference), args, results.
src/server/
  http.ts           routing: /mcp, /api/ask, /api/templates, /admin*, /f/:token/{submit,cancel,events,heartbeat} (form pages + visible-page heartbeat).
  mcp.ts            MCP endpoint: stateless Streamable HTTP transport; `ask` + `ask_templates` tools; server instructions; progress notifications.
  ask-flow.ts       THE shared pipeline: normalizeAskArgs (lenient→strict), resolveAskArgs (template merge), runAsk (block + artifacts + open browser). MCP tool and /api/ask both call runAsk.
  elicit.ts         native elicitation fast-path: block-free asks → elicitation form schema → AskResult; null = fall through to the browser form.
  admin.ts          /admin/api/* routes + cookie auth (sha256 digest cookie, constant-time compare, brute-force guard).
  api-ask.ts        POST /api/ask → resolveAskArgs → runAsk, streaming nothing until settled.
  http-util.ts      sendJson / readBody / sendHtml helpers.
src/store/
  pending.ts        in-memory single-shot ask store; event emitter (create|settle|consume) for SSE; extend() moves the deadline (heartbeat pause); timeoutMs 0 = never expire.
  artifacts.ts      day-partitioned JSON records: <dataDir>/<YYYY-MM-DD>/<token>/{spec.json,response.json,render.html} + retention pruning. Path regexes guard traversal.
  templates.ts      <dataDir>/templates/*.json; seeded on first run; validation reuses normalizeAskArgs.
src/render/         hand-rolled HTML/CSS/JS (no framework). styles.ts holds the glass design tokens; page.ts/client.ts are the ask form; admin.ts/adminClient.ts the panel.
src/commands/       install (client configs for opencode/claude-code/claude-desktop, launched via bunx) + install-commands (writes ask-admin.md to ~/.config/opencode/commands).
src/util/           token generation, open-in-browser.
```

Request flow: caller → validate lenient args → resolve template (explicit fields override template spec) → strict `askArgsSchema` → **native elicitation when the ask is block-free and the client supports it** → PendingStore.create → persist spec → open browser → caller awaits → user submits/cancels/expires (single-shot transition) → persist response → structured result.

## Invariants & conventions

- **Lenient at the edge, strict inside.** LLM-facing inputs (`input.type` omitted, `title`/`blocks` optional, templates fill gaps) are normalized then re-validated against `askArgsSchema`. Never loosen the strict schema without updating tests on purpose.
- **Two answer paths, one result.** `src/server/elicit.ts` maps block-free asks (approve/single_choice/text/form) onto MCP elicitation forms; anything else (blocks, multi_choice) or any failure falls through to the browser form. Both paths produce the same `AskResult`, artifacts, and timeout semantics — keep them in sync when changing either.
- **Single-shot store.** Every pending ask settles exactly once (submitted/cancelled/expired/consumed). Don't add code paths that mutate a terminal entry.
- **Visible pages keep asks alive.** The form heartbeats while its tab is visible and the store deadline moves with it; hidden tabs lapse and expire. Timeouts after contact carry `lastSeenAt` — keep that contract when touching store/summary.
- **Artifact persistence is best-effort.** Disk failures log and continue; a live interaction must never break on write errors (`bestEffort()` in ask-flow.ts).
- **No framework in render/**. Plain DOM + the design tokens in `src/render/styles.ts`. New UI reuses `pageStyles()` and existing block renderers.
- **Self-contained bundle.** `dist/index.js` is a single-file `bun build --target=bun` bundle with zero runtime deps (zod + SDK live in devDependencies for bundling/tests/typecheck only; `@types/bun` for `bun check`). Never add a runtime `dependencies` entry — ship it bundled instead.
- **No comments in code** unless the user asks; explain in commit messages or docs instead.
- Auth model: `authToken` guards `/mcp` + `/api/*` (Bearer); `adminToken` (falls back to authToken) unlocks `/admin` via hashed session cookie. Tokens are never echoed back by APIs and never editable through the panel.
- Config precedence CLI > env > file > defaults; `timeoutMs`/`retentionDays`/`settleViewMs`/`theme`/`themeStars`/`themeMotion`/`browser` apply live, `port`/`host`/`baseUrl`/`dataDir`/`surface` need restart.

## Testing

- All server tests start HTTP servers on port 0 with temp data dirs and **`openBrowser: false`** (otherwise tests spawn your browser via `src/util/open.ts`).
- `bun:test` + `fetch`. See `test/admin-http.test.ts` for the cookie-login helper pattern, `test/config.test.ts` for config precedence cases (hermetic via an explicit missing `--config`), and `test/elicit.test.ts` for the fake-transport elicitation harness.
- Manual smoke recipe (isolated, never pollutes `~/.config`):
  ```bash
  bun src/index.ts --port 8790 --data-dir /tmp/ask-smoke --config /tmp/ask-smoke.json --admin-token t --no-open
  curl -s localhost:8790/healthz    # {"ok":true,"version":…} — confirms the build actually running
  ```
  Then: `POST /api/ask` with `{"template":"deploy-confirm"}` (blocks ~10 min — background it with `nohup … & disown`, a plain `&` makes the shell wait), drive it via `/admin` or `POST /f/:token/submit`.
- After changing anything in `src/render/*`, restart the server before browser-checking — it serves the code loaded at boot (verify via `/healthz` version).

## Gotchas

- The user's real server usually runs on port 8787 from this checkout (`bun src/index.ts --port 8787 --timeout-ms 900000`, nohup'd); don't kill it casually — smoke-test on another port. Note opencode's stdio ask child grabs 8787 for its form pages when it finds the port free.
- Blocking calls (`POST /api/ask`, `runAsk`) honor `timeoutMs` (default 600000); use `curl --max-time` above that when testing.
- `~` in `dataDir` config values is NOT expanded — absolute paths only.
- The config file is a global singleton (`~/.config/ask-mcp/config.json` by default) — with a custom `--data-dir` it still writes to the default config path unless `--config` is passed. Bun's `os.homedir()` ignores runtime `$HOME` changes, so hermetic tests point `--config` at a missing file instead of faking HOME.
- Repo is clean-tree by policy; commit only when asked.
- **Version bumps**: patch (0.6.x) at agent discretion; the middle digit (0.x.y) — "major" in this 0.x series — only with user approval. Ask first; when in doubt, patch.
