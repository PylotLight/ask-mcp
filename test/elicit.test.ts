import { describe, expect, it } from "bun:test"
import { mkdtempSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js"
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js"
import { elicitEligible, elicitRequestFor, mapElicitResult, tryElicitAsk } from "../src/server/elicit.js"
import { normalizeAskArgs } from "../src/server/ask-flow.js"
import { ArtifactStore } from "../src/store/artifacts.js"
import type { AskArgs } from "../src/schema/index.js"

function args(input: Record<string, unknown>, blocks: unknown[] = []): AskArgs {
  return normalizeAskArgs({ title: "T", blocks, input }) as AskArgs
}

const twoOptions = [
  { id: "a", label: "Alpha" },
  { id: "b", label: "Beta" },
]

describe("elicitEligible", () => {
  it("accepts block-free simple asks only", () => {
    expect(elicitEligible(args({ type: "approve" }))).toBe(true)
    expect(elicitEligible(args({ type: "text" }))).toBe(true)
    expect(elicitEligible(args({ type: "single_choice", options: twoOptions }))).toBe(true)
    expect(elicitEligible(args({ type: "form", schema: { type: "object", properties: { x: { type: "string", title: "X" } } } }))).toBe(true)
    expect(elicitEligible(args({ type: "multi_choice", options: twoOptions }))).toBe(false)
    expect(elicitEligible(args({ type: "approve" }, [{ type: "paragraph", text: "context" }]))).toBe(false)
  })
})

describe("elicitRequestFor", () => {
  it("maps approve onto decision + optional note", () => {
    const req = elicitRequestFor(args({ type: "approve", noteRequired: "always", notePlaceholder: "why" }))!
    expect(req.message).toBe("T")
    const props = req.requestedSchema.properties as Record<string, Record<string, unknown>>
    expect(props.decision!.enum).toEqual(["approve", "reject"])
    expect(props.decision!.enumNames).toEqual(["Approve", "Reject"])
    expect(req.requestedSchema.required).toEqual(["decision", "note"])
    expect(props.note!.minLength).toBe(1)
  })

  it("maps single_choice with a custom field; drops OTHER when opted out", () => {
    const req = elicitRequestFor(args({ type: "single_choice", options: twoOptions, other: { placeholder: "own…" } }))!
    const props = req.requestedSchema.properties as Record<string, Record<string, unknown>>
    expect(props.choice!.enum).toEqual(["a", "b", "__other__"])
    expect(props.choice!.enumNames).toEqual(["Alpha", "Beta", "Other — write my own"])
    expect(props.custom!.description).toBe("own…")

    const optedOut = elicitRequestFor(args({ type: "single_choice", options: twoOptions, other: false }))!
    const props2 = optedOut.requestedSchema.properties as Record<string, Record<string, unknown>>
    expect(props2.choice!.enum).toEqual(["a", "b"])
    expect(props2.custom!.description).toBeUndefined()
  })

  it("maps form fields and returns null for multi_choice", () => {
    const req = elicitRequestFor(
      args({ type: "form", schema: { type: "object", properties: { n: { type: "integer", title: "N", minimum: 1 }, ok: { type: "boolean", title: "OK" } }, required: ["n"] } }),
    )!
    const props = req.requestedSchema.properties as Record<string, Record<string, unknown>>
    expect(props.n!.type).toBe("number")
    expect(props.n!.minimum).toBe(1)
    expect(props.ok!.type).toBe("boolean")
    expect(req.requestedSchema.required).toEqual(["n"])
    expect(elicitRequestFor(args({ type: "multi_choice", options: twoOptions }))).toBeNull()
  })

  it("includes the subtitle in the message", () => {
    const req = elicitRequestFor(normalizeAskArgs({ title: "T", subtitle: "S", blocks: [], input: { type: "approve" } }) as AskArgs)!
    expect(req.message).toBe("T\nS")
  })
})

describe("mapElicitResult", () => {
  it("maps approve accept/decline/cancel", () => {
    const a = args({ type: "approve" })
    expect(mapElicitResult(a, { action: "accept", content: { decision: "approve", note: " lgtm " } })).toEqual({ action: "approve", note: "lgtm" })
    expect(mapElicitResult(a, { action: "accept", content: { decision: "reject" } })).toEqual({ action: "reject", note: undefined })
    expect(mapElicitResult(a, { action: "decline" })).toEqual({ action: "reject" })
    expect(mapElicitResult(a, { action: "cancel" })).toEqual({ action: "cancel" })
    expect(mapElicitResult(a, { action: "accept", content: {} })).toBeNull()
  })

  it("maps choices; custom supplements a selection, OTHER needs text", () => {
    const a = args({ type: "single_choice", options: twoOptions })
    expect(mapElicitResult(a, { action: "accept", content: { choice: "a" } })).toEqual({ action: "choose", optionId: "a", otherText: undefined })
    expect(mapElicitResult(a, { action: "accept", content: { choice: "a", custom: " the blue one" } })).toEqual({ action: "choose", optionId: "a", otherText: "the blue one" })
    expect(mapElicitResult(a, { action: "accept", content: { choice: "__other__", custom: "x" } })).toEqual({ action: "choose", optionId: "__other__", otherText: "x" })
    expect(mapElicitResult(a, { action: "accept", content: { choice: "__other__" } })).toBeNull()
    expect(mapElicitResult(a, { action: "decline" })).toEqual({ action: "cancel" })
  })

  it("maps text and form values with coercion", () => {
    const t = args({ type: "text" })
    expect(mapElicitResult(t, { action: "accept", content: { response: "hi" } })).toEqual({ action: "submit", value: "hi" })
    expect(mapElicitResult(t, { action: "accept" })).toBeNull()

    const f = args({ type: "form", schema: { type: "object", properties: { n: { type: "integer", title: "N" }, ok: { type: "boolean", title: "OK" }, s: { type: "string", title: "S" } } } })
    expect(mapElicitResult(f, { action: "accept", content: { n: "3", ok: true, s: 5 } })).toEqual({ action: "submit", values: { n: 3, ok: true, s: "5" } })
    expect(mapElicitResult(f, { action: "accept" })).toEqual({ action: "submit", values: { n: null, ok: false, s: undefined } })
  })
})

/** Minimal transport that answers elicitation/create with a canned result. */
function fakeServer(answer?: (req: { params: Record<string, unknown> }) => unknown, initCaps: Record<string, unknown> = { elicitation: {} }): { server: McpServer; artifacts: ArtifactStore; dir: string } {
  const server = new McpServer({ name: "t", version: "0" })
  const dir = mkdtempSync(path.join(tmpdir(), "ask-elicit-"))
  const artifacts = new ArtifactStore(dir)
  const transport = {
    start: async () => {},
    close: async () => {},
    sessionid: undefined,
    onmessage: undefined as ((msg: JSONRPCMessage) => void) | undefined,
    onclose: undefined,
    onerror: undefined,
    send: async (msg: { method?: string; id?: string | number; params?: Record<string, unknown> }) => {
      if (msg.method === "elicitation/create" && answer) {
        const result = answer(msg as { params: Record<string, unknown> })
        setTimeout(() => transport.onmessage?.({ jsonrpc: "2.0", id: msg.id, result } as JSONRPCMessage), 0)
      }
    },
  }
  void server.connect(transport as unknown as Transport)
  if (initCaps) {
    transport.onmessage?.({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: initCaps, clientInfo: { name: "t", version: "0" } },
    } as JSONRPCMessage)
  }
  return { server, artifacts, dir }
}

describe("tryElicitAsk", () => {
  it("returns the mapped result and archives the trail", async () => {
    const { server, artifacts, dir } = fakeServer(() => ({ action: "accept", content: { decision: "approve" } }))
    const result = await tryElicitAsk(server, args({ type: "approve" }), { artifacts, timeoutMs: 1000 })
    expect(result).toEqual({ action: "approve", note: undefined })
    const dayDirs = readdirSync(dir)
    expect(dayDirs.length).toBeGreaterThan(0)
    const tokenDirs = readdirSync(path.join(dir, dayDirs[0]!))
    expect(tokenDirs.length).toBeGreaterThan(0)
    expect(readdirSync(path.join(dir, dayDirs[0]!, tokenDirs[0]!)).sort()).toContain("spec.json")
  })

  it("falls back (null) when the mapped result fails validation", async () => {
    const { server, artifacts } = fakeServer(() => ({ action: "decline" }))
    const result = await tryElicitAsk(server, args({ type: "approve", noteRequired: "on_reject" }), { artifacts, timeoutMs: 1000 })
    expect(result).toBeNull()
  })

  it("skips clients that declare no elicitation capability", async () => {
    const { server, artifacts } = fakeServer(() => ({ action: "accept", content: { decision: "approve" } }), {})
    const result = await tryElicitAsk(server, args({ type: "approve" }), { artifacts, timeoutMs: 1000 })
    expect(result).toBeNull()
  })

  it("honors the ask timeout like the browser path", async () => {
    const { server, artifacts } = fakeServer(undefined)
    const result = await tryElicitAsk(server, args({ type: "approve" }), { artifacts, timeoutMs: 30 })
    expect(result).toEqual({ action: "timeout" })
  })

  it("aborts into a browser fallback when the client cancels mid-elicitation", async () => {
    const { server, artifacts } = fakeServer(undefined)
    const controller = new AbortController()
    const pending = tryElicitAsk(server, args({ type: "approve" }), { artifacts, timeoutMs: 5_000, signal: controller.signal })
    await new Promise((r) => setTimeout(r, 20))
    controller.abort()
    expect(await pending).toBeNull()
  })

  it("passes through client errors (unsupported) as null", async () => {
    const { server, artifacts } = fakeServer(() => {
      throw new Error("method not found")
    })
    const result = await tryElicitAsk(server, args({ type: "approve" }), { artifacts, timeoutMs: 1000 })
    expect(result).toBeNull()
  })
})