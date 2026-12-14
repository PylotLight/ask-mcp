import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { ElicitRequestFormParams, ElicitResult } from "@modelcontextprotocol/sdk/types.js"
import { OTHER_ID } from "../schema/input.js"
import type { AskArgs, AskResult } from "../schema/index.js"
import type { ArtifactStore } from "../store/artifacts.js"
import { newFormToken, newRequestId } from "../util/tokens.js"
import { bestEffort } from "./ask-flow.js"
import { validateResultAgainstArgs } from "./validate.js"

/** Loose elicitation form schema — the SDK type is inferred from zod; we build it dynamically. */
export interface ElicitFieldSchema {
  type: "string" | "number" | "boolean"
  title?: string
  description?: string
  default?: string | number | boolean
  enum?: string[]
  enumNames?: string[]
  minLength?: number
  maxLength?: number
  minimum?: number
  maximum?: number
}
export interface ElicitFormRequest {
  message: string
  requestedSchema: { type: "object"; properties: Record<string, ElicitFieldSchema>; required?: string[] }
}

export interface ElicitDeps {
  artifacts: ArtifactStore
  timeoutMs: number
  /** Client cancellation (MCP request abort); propagates into the elicitation request. */
  signal?: AbortSignal
}

/** Simple asks (no context blocks) map cleanly onto a native elicitation form. */
export function elicitEligible(args: AskArgs): boolean {
  if (args.blocks.length > 0) return false
  const t = args.input.type
  return t === "approve" || t === "single_choice" || t === "text" || t === "form"
}

/** Map an ask onto an elicitation form request. Returns null when the input kind has no mapping. */
export function elicitRequestFor(args: AskArgs): ElicitFormRequest | null {
  const message = args.subtitle ? `${args.title}\n${args.subtitle}` : args.title
  const inp = args.input
  if (inp.type === "multi_choice") return null
  switch (inp.type) {
    case "approve": {
      const noteRequired = inp.noteRequired === "always"
      return {
        message,
        requestedSchema: {
          type: "object",
          properties: {
            decision: { type: "string", title: "Decision", enum: ["approve", "reject"], enumNames: [inp.approveLabel ?? "Approve", inp.rejectLabel ?? "Reject"] },
            note: { type: "string", title: "Note", description: inp.notePlaceholder, minLength: noteRequired ? 1 : undefined },
          },
          required: noteRequired ? ["decision", "note"] : ["decision"],
        },
      }
    }
    case "single_choice": {
      const ids = inp.options.map((o) => o.id)
      const names = inp.options.map((o) => o.label)
      const other = inp.other === false ? undefined : inp.other
      return {
        message,
        requestedSchema: {
          type: "object",
          properties: {
            choice: { type: "string", title: "Choice", enum: other ? [...ids, OTHER_ID] : ids, enumNames: other ? [...names, "Other — write my own"] : names },
            custom: { type: "string", title: "More detail (optional)", description: other?.placeholder },
          },
          required: ["choice"],
        },
      }
    }
    case "text":
      return {
        message,
        requestedSchema: {
          type: "object",
          properties: {
            response: { type: "string", title: "Answer", description: inp.placeholder, minLength: inp.minLength || undefined, maxLength: inp.maxLength },
          },
          required: ["response"],
        },
      }
    case "form": {
      const properties: Record<string, ElicitFieldSchema> = {}
      for (const [key, f] of Object.entries(inp.schema.properties)) {
        if (f.type === "boolean") {
          properties[key] = { type: "boolean", title: f.title, description: f.description, default: f.default }
        } else if (f.type === "number" || f.type === "integer") {
          properties[key] = { type: "number", title: f.title, description: f.description, default: f.default, minimum: f.minimum, maximum: f.maximum }
        } else {
          properties[key] = { type: "string", title: f.title, description: f.description, default: f.default, enum: f.enum, enumNames: f.enumNames, minLength: f.minLength, maxLength: f.maxLength }
        }
      }
      return { message, requestedSchema: { type: "object", properties, required: inp.schema.required } }
    }
  }
}

function asString(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined
}

/** Map an elicitation result onto an AskResult. Returns null when the content does not map. */
export function mapElicitResult(args: AskArgs, r: ElicitResult): AskResult | null {
  if (r.action === "cancel") return { action: "cancel" }
  if (r.action === "decline") return args.input.type === "approve" ? { action: "reject" } : { action: "cancel" }
  const c = (r.content ?? {}) as Record<string, string | number | boolean | string[] | undefined>
  const inp = args.input
  if (inp.type === "multi_choice") return null
  switch (inp.type) {
    case "approve": {
      if (c.decision !== "approve" && c.decision !== "reject") return null
      const note = asString(c.note)?.trim()
      return { action: c.decision, note: note || undefined }
    }
    case "single_choice": {
      const choice = asString(c.choice)
      if (!choice) return null
      const custom = asString(c.custom)?.trim()
      if (choice === OTHER_ID) return custom ? { action: "choose", optionId: OTHER_ID, otherText: custom } : null
      return { action: "choose", optionId: choice, otherText: custom || undefined }
    }
    case "text": {
      const v = asString(c.response)
      return v === undefined ? null : { action: "submit", value: v }
    }
    case "form": {
      const values: Record<string, unknown> = {}
      for (const [key, f] of Object.entries(inp.schema.properties)) {
        const v = c[key]
        if (f.type === "boolean") values[key] = v === true || v === "true"
        else if (f.type === "number" || f.type === "integer") values[key] = typeof v === "number" ? v : v === undefined || v === "" ? null : Number(v)
        else values[key] = asString(v) ?? (v === undefined ? undefined : String(v))
      }
      return { action: "submit", values }
    }
  }
}

/**
 * Try the native elicitation path for a simple ask. Returns null when the ask is
 * ineligible, the client declares no elicitation support, the request fails
 * (unsupported client), or the mapped result fails semantic validation — the
 * caller then falls through to the browser form. A user-facing timeout yields
 * `{ action: "timeout" }` exactly like the browser path.
 */
export async function tryElicitAsk(server: McpServer, args: AskArgs, deps: ElicitDeps): Promise<AskResult | null> {
  if (!elicitEligible(args)) return null
  const caps = server.server.getClientCapabilities()
  if (caps && !caps.elicitation) return null
  const request = elicitRequestFor(args)
  if (!request) return null
  const token = newFormToken()
  const requestId = newRequestId()
  await bestEffort(() => deps.artifacts.saveSpec(token, requestId, args), "spec")
  // The SDK defaults requests to 60s — far too short for a human. Give the
  // elicitation the ask's own timeout and cancellation signal; the gate abort
  // also tells the host to drop its form when we stop waiting for it.
  const gate = new AbortController()
  const signal = deps.signal ? AbortSignal.any([deps.signal, gate.signal]) : gate.signal
  const TIMEOUT = Symbol("timeout")
  let timer: ReturnType<typeof setTimeout> | undefined
  let elicit: ElicitResult | typeof TIMEOUT
  try {
    const pending = server.server.elicitInput(request as ElicitRequestFormParams, {
      timeout: deps.timeoutMs > 0 ? deps.timeoutMs + 2_000 : undefined,
      signal,
    })
    pending.catch(() => {})
    elicit = await Promise.race([
      pending,
      new Promise<typeof TIMEOUT>((resolve) => {
        if (deps.timeoutMs > 0) timer = setTimeout(() => resolve(TIMEOUT), deps.timeoutMs)
      }),
    ])
  } catch (err) {
    console.error(`[ask] elicitation unavailable (${err instanceof Error ? err.message : err}) — browser form instead`)
    return null
  } finally {
    if (timer) clearTimeout(timer)
    gate.abort()
  }
  if (elicit === TIMEOUT) {
    const timedOut: AskResult = { action: "timeout" }
    await bestEffort(() => deps.artifacts.saveResponse(token, requestId, timedOut), "response")
    console.error(`[ask] elicitation timed out: "${args.title}" (token=${token})`)
    return timedOut
  }
  const mapped = mapElicitResult(args, elicit)
  if (!mapped || validateResultAgainstArgs(args, mapped)) return null
  await bestEffort(() => deps.artifacts.saveResponse(token, requestId, mapped), "response")
  console.error(`[ask] elicited natively: "${args.title}" (token=${token}, action=${mapped.action})`)
  return mapped
}