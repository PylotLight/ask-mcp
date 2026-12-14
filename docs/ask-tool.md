# The `ask` tool

Reference for the `ask` MCP tool: example, input kinds, inference rules, result shapes, and templates.

## Example

```jsonc
{
  "title": "Deploy to production?",           // required, ≤ 120 chars
  "subtitle": "12 checks passed",             // optional
  "blocks": [                                 // context shown above the input
    { "type": "markdown", "markdown": "**3 files** changed (+142 −38)" },
    { "type": "option_card", "id": "now", "title": "Deploy now", "meta": "~4 min", "description": "Blue-green, instant rollback" },
    { "type": "option_card", "id": "later", "title": "Wait for Friday", "description": "Lower traffic window" }
  ],
  "input": {                                  // `type` optional — inferred
    "options": [
      { "id": "now", "label": "Deploy now" },
      { "id": "later", "label": "Later" }
    ]
  }
}
```

## Input kinds

Five kinds, chosen by `input.type` (optional — usually inferred):

- `approve` — a single recommended plan. Extras: `approveLabel`, `rejectLabel`, `noteRequired` (`never`/`on_reject`/`always`), `notePlaceholder`. A rejection reason flows through `note`.
- `single_choice` — pick one of `options`. A **free-text row renders under the options by default**: pair it with a selection to add specifics, or answer with it alone (`optionId: "__other__"`). `other: { placeholder }` customizes the row, `other: false` opts out.
- `multi_choice` — pick several. Extras: `min`/`max` (a filled free-text row counts as one selection toward them), plus the same `other` field. Never inferred — pass it explicitly.
- `text` — free text. Extras: `placeholder`, `multiline`, `minLength`, `maxLength`, `submitLabel`.
- `form` — typed fields via a JSON-schema-ish `schema` (string/number/integer/boolean, `enum`, `format`, bounds, `required`).

Put alternatives in `option_card` blocks and reference the same ids in choice options — cards become the clickable choices automatically. One primary input per ask; follow-ups go in subsequent calls. Keep blocks concise — this is a decision surface, not a report.

## Tree block

`tree` renders a hierarchy above the input — a plan, idea map, dependency tree, or file tree. `layout: "flow"` (default) draws a branching org-chart; `layout: "list"` renders a compact indented list. Nodes carry an optional `note`, `meta` badge, and `status` (`neutral`, `active`, `done`, `warn`, `muted`).

```jsonc
{
  "type": "tree",
  "layout": "flow",
  "root": {
    "title": "Ship the feature",
    "status": "active",
    "children": [
      { "title": "Renderer", "meta": "2 files", "status": "done" },
      { "title": "Docs", "children": [{ "title": "README" }] }
    ]
  }
}
```

Limits: 60 nodes, 5 levels, 8 children per node. On narrow screens the flow collapses to an indented list. Pair a tree with `single_choice` options when the user should pick a branch — nodes themselves are not interactive.

## Input inference

| Fields present | Resolved type |
| --- | --- |
| `schema` | `form` |
| `options` | `single_choice` |
| `placeholder` / `multiline` / `minLength` / `maxLength` / `submitLabel` | `text` |
| anything else (or nothing) | `approve` |

Submissions are re-validated server-side against the original ask before they're accepted.

## Native elicitation

Clients that declare MCP **elicitation** support (opencode, Claude Desktop, Cursor, VS Code…) can answer **block-free asks** — `approve`, `single_choice`, `text`, `form` — natively in-chat: the server maps the ask onto an elicitation form (decision/choice enums, notes, custom answers, form fields) and the host renders it. Asks with context blocks always open the rendered browser form; `multi_choice` does too (elicitations have no multi-select).

`--surface browser` forces the form everywhere; the default `auto` uses the native path whenever the client supports it. Result shape, artifacts, and the ask timeout are identical on both paths — on timeout the ask expires exactly like a browser ask.

## Timeouts

Browser forms **pause their countdown while the tab is open and visible**: the page heartbeats every 30 s (`POST /f/:token/heartbeat`) and the server resets the deadline. Hidden or closed tabs let it lapse, and the ask expires with `{action: "timeout"}`. `--timeout-ms 0` disables expiry entirely (the host's tool timeout and Cancel remain the backstop).

A timeout that follows contact carries `lastSeenAt`, and the summary line tells the agent when the form was last seen — so it can pick its next move instead of silently re-asking. Native elicitation forms live in the client, so they keep an absolute timeout.

## Results

`structuredContent` carries the machine-readable answer:

```jsonc
{ "action": "choose", "optionId": "now", "note": "optional" }
{ "action": "choose", "optionIds": ["a", "b"] }
{ "action": "choose", "optionId": "now", "otherText": "…specifics that refine the selection" }
{ "action": "choose", "optionId": "__other__", "otherText": "custom answer" }
{ "action": "submit", "value": "free text" }
{ "action": "submit", "values": { "field": "value", "count": 3, "ok": true } }
{ "action": "approve" | "reject" }        // note included when provided
{ "action": "cancel" }                    // user cancelled (nothing was sent)
{ "action": "timeout" }                   // treat the question as unanswered
```

`content[0].text` is a one-line summary (e.g. `User chose "Deploy now".`) for clients that surface text. If the client cancels the call, the pending ask is cancelled too instead of lingering until timeout. Pass `dryRun: true` to validate, render, and archive without blocking, opening, or prompting.

## Templates

Recurring asks live as named recipes (`~/.config/ask-mcp/templates/<id>.json`, editable in the admin panel) — explicit fields override the template:

```jsonc
{ "template": "deploy-confirm", "title": "Deploy to staging?" }
```

Discover them with the `ask_templates` tool. Recipe file format and the HTTP twin are in [commands.md](commands.md).
