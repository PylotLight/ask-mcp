import { newFormToken, newRequestId } from "../util/tokens.js"
import type { AskArgs, AskResult } from "../schema/index.js"

export type PendingStatus = "pending" | "submitted" | "consumed" | "expired" | "cancelled"

export interface PendingEntry {
  requestId: string
  token: string
  args: AskArgs
  createdAt: number
  /** Wall-clock deadline for the answer (createdAt + timeoutMs at creation; extended by heartbeats). */
  expiresAt: number
  /** Last heartbeat/contact timestamp, when the page has talked to us. */
  lastSeenAt?: number
  status: PendingStatus
  result?: AskResult
}

interface Internal extends PendingEntry {
  resolve: (result: AskResult) => void
  timeout: ReturnType<typeof setTimeout> | undefined
}

export type StoreEvent = "create" | "settle" | "consume"
export type StoreListener = (event: StoreEvent, entry: PendingEntry) => void

/** Terminal entries are kept this long so late page loads/SSE subscribers see the outcome. */
const TERMINAL_TTL_MS = 10 * 60 * 1000

export class PendingStore {
  private entries = new Map<string, Internal>()
  private listeners = new Set<StoreListener>()

  constructor(private timeoutMs: number) {}

  /** Subscribe to store lifecycle events (admin SSE). Returns an unsubscribe function. */
  subscribe(listener: StoreListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emit(event: StoreEvent, entry: PendingEntry): void {
    for (const listener of this.listeners) {
      try {
        listener(event, entry)
      } catch {
        // A broken admin subscriber must never affect ask state transitions.
      }
    }
  }

  /** Runtime-adjustable ask timeout (admin config updates). 0 = never expire. */
  setTimeout(ms: number): void {
    if (ms >= 0) this.timeoutMs = ms
  }

  create(args: AskArgs): { entry: PendingEntry; promise: Promise<AskResult> } {
    this.pruneTerminal()
    const token = newFormToken()
    const requestId = newRequestId()
    const now = Date.now()
    const expiresAt = now + this.timeoutMs
    let resolve!: (result: AskResult) => void
    const promise = new Promise<AskResult>((res) => {
      resolve = res
    })
    const timeout = this.timeoutMs > 0 ? setTimeout(() => this.expire(token), this.timeoutMs) : undefined
    timeout?.unref()
    const internal: Internal = { requestId, token, args, createdAt: now, expiresAt, status: "pending", resolve, timeout }
    this.entries.set(token, internal)
    this.emit("create", this.snapshot(token)!)
    return { entry: this.snapshot(token)!, promise }
  }

  /** The timeout live asks use (0 = never expire). */
  activeTimeout(): number {
    return this.timeoutMs
  }

  /** Reset the deadline (heartbeat while the page is visible, or an explicit extend). 0 clears the timer entirely. */
  extend(token: string, ms: number): boolean {
    const entry = this.entries.get(token)
    if (!entry || entry.status !== "pending") return false
    const now = Date.now()
    entry.expiresAt = now + ms
    entry.lastSeenAt = now
    if (entry.timeout) clearTimeout(entry.timeout)
    entry.timeout = ms > 0 ? setTimeout(() => this.expire(token), ms) : undefined
    entry.timeout?.unref()
    return true
  }

  get(token: string): PendingEntry | undefined {
    return this.snapshot(token)
  }

  status(token: string): PendingStatus | undefined {
    return this.entries.get(token)?.status
  }

  result(token: string): AskResult | undefined {
    return this.entries.get(token)?.result
  }

  submit(token: string, result: AskResult): boolean {
    return this.finish(token, "submitted", result, result)
  }

  cancel(token: string): boolean {
    return this.finish(token, "cancelled", { action: "cancel" })
  }

  /** Tool handler calls this once the answer has been delivered, so the page can close. */
  markConsumed(token: string): void {
    const entry = this.entries.get(token)
    if (entry?.status === "submitted") {
      entry.status = "consumed"
      this.emit("consume", this.snapshot(token)!)
    }
  }

  /** All entries (pending first, then terminal by age) for the admin panel. */
  list(): PendingEntry[] {
    return [...this.entries.values()]
      .map((e) => this.snapshot(e.token)!)
      .sort((a, b) => {
        const aPending = a.status === "pending" ? 0 : 1
        const bPending = b.status === "pending" ? 0 : 1
        return aPending - bPending || b.createdAt - a.createdAt
      })
  }

  /** Resolve everything still pending (server shutdown). */
  settleAll(): void {
    for (const token of [...this.entries.keys()]) {
      const entry = this.entries.get(token)
      if (entry?.status === "pending") this.expire(token)
    }
  }

  /** Timeout transition: records when the user was last seen, if ever. */
  private expire(token: string): void {
    const entry = this.entries.get(token)
    const result: AskResult = { action: "timeout", ...(entry?.lastSeenAt ? { lastSeenAt: entry.lastSeenAt } : {}) }
    this.finish(token, "expired", result)
  }

  /** Pending → terminal state transition; clears the timer, stores the result, resolves the tool call. */
  private finish(token: string, status: PendingStatus, result: AskResult, storedResult?: AskResult): boolean {
    const entry = this.entries.get(token)
    if (!entry || entry.status !== "pending") return false
    clearTimeout(entry.timeout)
    entry.status = status
    entry.result = storedResult ?? result
    entry.resolve(result)
    this.emit("settle", this.snapshot(token)!)
    return true
  }

  private pruneTerminal(): void {
    const cutoff = Date.now() - TERMINAL_TTL_MS
    for (const [token, entry] of this.entries) {
      if (entry.status !== "pending" && entry.createdAt < cutoff) {
        clearTimeout(entry.timeout)
        this.entries.delete(token)
      }
    }
  }

  private snapshot(token: string): PendingEntry | undefined {
    const e = this.entries.get(token)
    if (!e) return undefined
    const { requestId, createdAt, expiresAt, lastSeenAt, status, result, args } = e
    return { requestId, token, args, createdAt, expiresAt, lastSeenAt, status, result }
  }
}
