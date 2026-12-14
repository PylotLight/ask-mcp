import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { z } from "zod"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { SurfaceMode } from "../config.js"
import {
  askOptionsSchema,
  infoBlockSchema,
  lenientInputSpecSchema,
  MAX_BLOCKS,
  type AskResult,
} from "../schema/index.js"
import type { ArtifactStore } from "../store/artifacts.js"
import type { PendingStore } from "../store/pending.js"
import type { TemplateStore } from "../store/templates.js"
import { summarizeResult } from "./summary.js"
import { dryRunAsk, formatAskError, resolveAskArgs, runAsk } from "./ask-flow.js"
import { tryElicitAsk } from "./elicit.js"
import { VERSION } from "../version.js"

export interface McpDeps {
  store: PendingStore
  artifacts: ArtifactStore
  templates: TemplateStore
  baseUrl: string
  openBrowser: boolean
  browser?: string
  surface: SurfaceMode
  timeoutMs: number
}

/** Injected into the system prompt by capable clients (e.g. opencode). */
export const SERVER_INSTRUCTIONS = `ask-mcp collects decisions and input from the user as rendered forms.

Authoring asks:
- Always pass a title; option_card block ids must match single_choice/multi_choice option ids so cards become the choices.
- One primary input per call; follow-ups go in subsequent calls.
- A free-text row renders under every choice ask by default (otherText supplements the selection); pass other: false to opt out.
- Use templates (ask_templates tool) for recurring decisions; explicit fields override the template.
- Simple asks (approve, single choice, text, form — no blocks) may render natively in the client via elicitation; asks with context blocks always open the rendered browser form.

Results come back structured (action + option ids/values/note). On timeout, treat the question as unanswered and proceed without re-asking.`

const PROGRESS_INTERVAL_MS = 20_000

function formatElapsed(ms: number): string {
  const totalSec = Math.floor(ms / 1000)
  const min = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  return min > 0 ? `${min}m ${sec}s` : `${sec}s`
}

export const ASK_TOOL_DESCRIPTION = `Show structured information (plans, options, diffs, tables) to the user in a rendered form and collect a decision or input.

Use whenever the user must review content and respond: approvals, choosing between alternatives, multi-selects, free text, or short forms. Do not use for pure questions that chat handles fine.

Guidance:
- Put alternatives in option_card blocks; reference the same ids in single_choice/multi_choice options.
- Use approve for a single recommended plan (reject usually warrants a note).
- Use form or text to collect data, not to choose between plans.
- Keep copy concise; do not dump entire conversation history into blocks.
- One primary input per call; ask follow-ups in subsequent calls.
- For recurring interactions, pass a template id (see the ask_templates tool) and override only what differs.

Blocks the tool call until the user responds, cancels, or the timeout is reached. Returns a structured result (action, selected ids/values, optional note). On timeout, treat the question as unanswered and proceed without pestering again.

The form URL opens in the user's browser automatically on local binds; on hosted binds (non-loopback or --no-open) it is logged instead — surface that URL to the user so they can open it manually.

On clients that support elicitation, block-free asks (approve, single choice, text, form) may be answered natively in-chat; asks with context blocks always open the rendered browser form. The returned result shape is identical either way.`

/**
 * Stateless pattern: a fresh server+transport pair per request, no session state.
 * The blocking `ask` handler keeps the HTTP response open until the user answers.
 */
export async function handleMcpRequest(deps: McpDeps, req: IncomingMessage, res: ServerResponse, body?: unknown): Promise<void> {
  const server = createMcpServer(deps, res)
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
  res.on("close", () => {
    void transport.close()
    void server.close()
  })
  await server.connect(transport)
  await transport.handleRequest(req, res, body)
}

/**
 * Build the MCP server (tools: ask, ask_templates). Shared by the HTTP
 * endpoint (stateless, per-request with `res` wired for disconnect cancels)
 * and the stdio transport (single long-lived instance, `res` undefined).
 */
export function createMcpServer(deps: McpDeps, res?: ServerResponse): McpServer {
  const server = new McpServer({ name: "ask-mcp", version: VERSION }, { instructions: SERVER_INSTRUCTIONS })

  server.registerTool(
    "ask",
    {
      title: "Ask the user",
      description: ASK_TOOL_DESCRIPTION,
      annotations: {
        // The tool blocks on a human and creates a pending interaction — not
        // read-only, not destructive, and not repeatable with the same effect.
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      // Intentionally lenient vs askArgsSchema: `input.type` may be omitted
      // (inferred server-side) so LLM callers can pass a minimal spec. With a
      // template id, even `title`/`blocks` can be omitted (the template fills them).
      inputSchema: {
        template: z
          .string()
          .max(100)
          .optional()
          .describe("Optional ask template id (see ask_templates): its spec supplies defaults; explicit fields here override it"),
        title: z.string().min(1).max(120).optional().describe("Short heading for the question surface (required unless a template supplies it)"),
        subtitle: z.string().max(200).optional().describe("Optional supporting line under the title"),
        blocks: z
          .array(infoBlockSchema)
          .max(MAX_BLOCKS)
          .optional()
          .describe("Info blocks shown to the user before they respond (context, options, tables, steps, diffs)"),
        input: lenientInputSpecSchema.describe(
          "The single primary input the user must respond with. `type` may be omitted: it is inferred from the other fields (options→single_choice, schema→form, text fields→text, otherwise approve).",
        ),
        options: askOptionsSchema.optional().describe("Presentation options (density, cancel button, locale)"),
        dryRun: z
          .boolean()
          .optional()
          .describe(
            "Validate and render the ask without delivering it: archives the spec and a standalone preview HTML, then returns immediately (no blocking, no browser, no user prompt). Use this to self-check an authored ask before the real call.",
          ),
      },
    },
    async (args, extra) => {
      let askArgs
      try {
        askArgs = await resolveAskArgs(args, deps.templates)
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `Invalid ask arguments: ${formatAskError(err)}` }],
        }
      }
      if (args.dryRun === true) {
        const preview = await dryRunAsk(deps, askArgs)
        return {
          content: [
            {
              type: "text",
              text: `Dry run succeeded — the ask validated and rendered. Preview saved to ${preview.renderPath} (standalone HTML; open it in a browser to inspect the form). No ask was created and nothing was delivered to the user; re-call without dryRun to send it.`,
            },
          ],
          structuredContent: preview as unknown as Record<string, unknown>,
        }
      }
      if (deps.surface !== "browser") {
        const elicited = await tryElicitAsk(server, askArgs, { artifacts: deps.artifacts, timeoutMs: deps.timeoutMs, signal: extra.signal })
        if (elicited) {
          return {
            content: [{ type: "text", text: summarizeResult(askArgs, elicited) }],
            structuredContent: elicited as unknown as Record<string, unknown>,
          }
        }
      }
      // Progress notifications keep clients from showing a dead spinner while the
      // form waits on the user (only meaningful when the client asked for them).
      const progressToken = extra._meta?.progressToken
      let progressTimer: ReturnType<typeof setInterval> | undefined
      if (progressToken !== undefined) {
        const started = Date.now()
        const sendProgress = (): void => {
          const elapsed = Date.now() - started
          void extra
            .sendNotification({
              method: "notifications/progress",
              params: {
                progressToken,
                progress: Math.min(elapsed / Math.max(1, deps.timeoutMs), 0.99),
                total: 1,
                message: `Waiting for the user — ${formatElapsed(elapsed)} elapsed`,
              },
            })
            .catch(() => {})
        }
        sendProgress()
        progressTimer = setInterval(sendProgress, PROGRESS_INTERVAL_MS)
      }
      let result: AskResult
      try {
        result = await runAsk(deps, askArgs, res, extra.signal)
      } finally {
        if (progressTimer) clearInterval(progressTimer)
      }
      return {
        content: [{ type: "text", text: summarizeResult(askArgs, result) }],
        structuredContent: result as unknown as Record<string, unknown>,
      }
    },
  )

  server.registerTool(
    "ask_templates",
    {
      title: "List ask templates",
      description: `List the reusable ask templates ("recipes") available on this ask-mcp server.

Each template is a hand-tuned, validated ask spec (title, blocks, input kind). Pass the id to the ask tool's \`template\` field and override only the parts that differ (e.g. fill in the change summary). Use this when a recurring decision (deploy gates, sign-offs, region picks) should look consistent instead of being re-authored per call.`,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {},
    },
    async () => {
      const templates = await deps.templates.list()
      const lines = templates.map((t) => `- **${t.id}** — ${t.title}${t.description ? `: ${t.description}` : ""}`)
      const text = templates.length ? `Available ask templates:\n${lines.join("\n")}` : "No ask templates are installed on this server."
      return {
        content: [{ type: "text", text }],
        structuredContent: {
          templates: templates.map((t) => ({ id: t.id, title: t.title, description: t.description })),
        },
      }
    },
  )

  return server
}
