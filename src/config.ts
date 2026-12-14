import { homedir } from "node:os"
import path from "node:path"
import { readFileSync } from "node:fs"
import { copyFile, readFile, writeFile } from "node:fs/promises"
import { z } from "zod"
import { VERSION } from "./version.js"

export type SurfaceMode = "auto" | "apps" | "browser"

/** Background texture for ask forms. */
export const FORM_THEMES = ["minimal", "starfield", "dots", "contour"] as const
export type FormTheme = (typeof FORM_THEMES)[number]

/** Theme animation level: full > subtle (twinkle only) > still. */
export const THEME_MOTIONS = ["full", "subtle", "still"] as const
export type ThemeMotion = (typeof THEME_MOTIONS)[number]

export interface Config {
  port: number
  host: string
  baseUrl: string
  dataDir: string
  retentionDays: number
  timeoutMs: number
  /** How long the post-submit settle view stays before the page tries to close itself. 0 disables auto-close. */
  settleViewMs: number
  surface: SurfaceMode
  /** Background texture for ask forms. */
  theme: FormTheme
  /** Star count for the starfield theme (0–5000). */
  themeStars: number
  /** Theme animation level. */
  themeMotion: ThemeMotion
  authToken?: string
  adminToken?: string
  openBrowser: boolean
  /** Non-default browser for opening forms (macOS app name, Windows alias/exe, Linux command). Empty = system default. */
  browser?: string
  /** Serve MCP over stdin/stdout (client-spawned mode); HTTP still serves form pages. */
  stdio: boolean
  /** Resolved path of the config file (for the admin panel's save endpoint). */
  configPath: string
}

const DEFAULT_PORT = 8787
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000
const DEFAULT_SETTLE_VIEW_MS = 3000

function loopback(host: string): string {
  return host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host
}

export function isLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1"
}

export function defaultDataDir(): string {
  return process.env.ASK_MCP_DATA_DIR ?? path.join(homedir(), ".config", "ask-mcp")
}

export function defaultConfigPath(): string {
  return path.join(homedir(), ".config", "ask-mcp", "config.json")
}

const USAGE = `ask-mcp v${VERSION} — blocking "ask the user" tool served as rendered HTML forms

Usage: ask-mcp [options]
       ask-mcp install [--client <name>] [--bun] [--force]
       ask-mcp install-commands [--dir <target>] [--force]

Transport:

  --stdio              Serve MCP over stdin/stdout — for clients that spawn the
                        package directly ("bunx @pylotlight/ask-mcp --stdio").
                        Form pages still open via a short-lived loopback HTTP server.

Server options:

  --port <n>           HTTP port (default: ${DEFAULT_PORT})
  --host <addr>        Bind address (default: 127.0.0.1; use 0.0.0.0 for containers / hosted servers)
  --base-url <url>     Public base URL for form links (default: http://<loopback host>:<port>;
                       set to the reverse-proxy origin, e.g. https://ask.example.com, when hosted)
  --config <path>      Config file (default: ${defaultConfigPath()}; CLI > env > file > defaults)
  --data-dir <dir>     Artifact directory (default: $ASK_MCP_DATA_DIR or ~/.config/ask-mcp)
  --retention-days <n> Prune day-partitioned artifacts older than n days at startup (default: 0 = keep forever)
  --timeout-ms <n>     Ask blocking timeout (default: ${DEFAULT_TIMEOUT_MS}, 0 = wait for the user indefinitely;
                       the form's countdown pauses while its page is visible)
  --settle-view-ms <n> How long the post-answer "recorded" view stays before the page closes
                       (default: ${DEFAULT_SETTLE_VIEW_MS}, 0 = stay open until the user closes it)
  --surface <mode>     auto | apps | browser (default: auto — simple asks may render
                        natively in the client via MCP elicitation, browser form otherwise;
                        browser forces the form; apps is deferred, see docs)
  --theme <name>       Form background: minimal | starfield | dots | contour (default: minimal)
  --theme-stars <n>    Star count for the starfield theme (default: 1000, max 5000)
  --theme-motion <m>   Theme animation: full | subtle | still (default: full)
  --auth-token <t>     Require 'Authorization: Bearer <t>' on MCP endpoint calls
  --admin-token <t>    Unlock the /admin panel (falls back to --auth-token)
  --browser <name>     Open forms in a non-default browser (macOS app name, Windows alias/exe, Linux command)
  --no-open            Do not auto-open the form URL in a browser (implied on non-loopback binds;
                       hosted servers always log the URL for the user to open manually)
  -h, --help           Show this help

 Hosted mode (reverse proxy): --host 0.0.0.0 --port <n> --base-url https://<public-origin>
 plus --auth-token/--admin-token. See docs/hosting.md.

install options (connects MCP clients: opencode, claude-code, claude-desktop):

  --client <name>      opencode | claude-code | claude-desktop | all (default: all detected)
  --force              Overwrite an existing ask entry

install-commands options:

  --dir <target>       Commands directory (default: ~/.config/opencode/commands)
  --base-url <url>     ask-mcp base URL baked into the command files
  --force              Overwrite existing command files
`

function int(value: string, flag: string): number {
  const n = Number.parseInt(value, 10)
  if (Number.isNaN(n)) throw new Error(`${flag} expects an integer, got: ${value}`)
  return n
}

/** Raw, unvalidated settings collected from CLI/env/file before precedence merging. */
type RawSettings = Partial<Record<"port" | "host" | "baseUrl" | "dataDir" | "retentionDays" | "timeoutMs" | "settleViewMs" | "surface" | "theme" | "themeStars" | "themeMotion" | "authToken" | "adminToken" | "browser" | "noOpen" | "stdio", string | boolean>>

const fileSchema = z.object({
  port: z.number().int().optional(),
  host: z.string().min(1).optional(),
  baseUrl: z.string().min(1).optional(),
  dataDir: z.string().min(1).optional(),
  retentionDays: z.number().int().min(0).optional(),
  timeoutMs: z.number().int().min(0).optional(),
  settleViewMs: z.number().int().min(0).optional(),
  surface: z.enum(["auto", "apps", "browser"]).optional(),
  theme: z.enum(FORM_THEMES).optional(),
  themeStars: z.number().int().min(0).max(5000).optional(),
  themeMotion: z.enum(THEME_MOTIONS).optional(),
  authToken: z.string().min(1).optional(),
  adminToken: z.string().min(1).optional(),
  browser: z.string().min(1).optional(),
  noOpen: z.boolean().optional(),
})

/** Validated shape of config.json on disk; also used to validate admin panel saves. */
export const configFileSchema = fileSchema
export type FileSettings = z.infer<typeof fileSchema>

function readFileSettings(filePath: string): FileSettings {
  let raw: string
  try {
    raw = readFileSync(filePath, "utf8")
  } catch {
    return {}
  }
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch (err) {
    throw new Error(`config file ${filePath} is not valid JSON: ${err instanceof Error ? err.message : err}`)
  }
  const parsed = fileSchema.safeParse(json)
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")
    throw new Error(`invalid config file ${filePath}: ${issues}`)
  }
  return parsed.data
}

function envSettings(): RawSettings {
  const env = process.env
  const raw: RawSettings = {}
  const num = (name: string): string | undefined => {
    const v = env[name]
    return v === undefined || v === "" ? undefined : v
  }
  const str = num
  if (str("ASK_MCP_PORT")) raw.port = str("ASK_MCP_PORT")
  if (str("ASK_MCP_HOST")) raw.host = str("ASK_MCP_HOST")
  if (str("ASK_MCP_BASE_URL")) raw.baseUrl = str("ASK_MCP_BASE_URL")
  if (str("ASK_MCP_DATA_DIR")) raw.dataDir = str("ASK_MCP_DATA_DIR")
  if (str("ASK_MCP_RETENTION_DAYS")) raw.retentionDays = str("ASK_MCP_RETENTION_DAYS")
  if (str("ASK_MCP_TIMEOUT_MS")) raw.timeoutMs = str("ASK_MCP_TIMEOUT_MS")
  if (str("ASK_MCP_SETTLE_VIEW_MS")) raw.settleViewMs = str("ASK_MCP_SETTLE_VIEW_MS")
  if (str("ASK_MCP_SURFACE")) raw.surface = str("ASK_MCP_SURFACE")
  if (str("ASK_MCP_THEME")) raw.theme = str("ASK_MCP_THEME")
  if (str("ASK_MCP_THEME_STARS")) raw.themeStars = str("ASK_MCP_THEME_STARS")
  if (str("ASK_MCP_THEME_MOTION")) raw.themeMotion = str("ASK_MCP_THEME_MOTION")
  if (str("ASK_MCP_AUTH_TOKEN")) raw.authToken = str("ASK_MCP_AUTH_TOKEN")
  if (str("ASK_MCP_ADMIN_TOKEN")) raw.adminToken = str("ASK_MCP_ADMIN_TOKEN")
  if (str("ASK_MCP_BROWSER")) raw.browser = str("ASK_MCP_BROWSER")
  if (env.ASK_MCP_NO_OPEN === "1" || env.ASK_MCP_NO_OPEN === "true") raw.noOpen = true
  if (env.ASK_MCP_STDIO === "1" || env.ASK_MCP_STDIO === "true") raw.stdio = true
  return raw
}

function parseCli(argv: string[]): { settings: RawSettings; configPath?: string; help: boolean } {
  const settings: RawSettings = {}
  let configPath: string | undefined
  let help = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const value = (): string => {
      const v = argv[++i]
      if (v === undefined) throw new Error(`missing value for ${arg}`)
      return v
    }
    switch (arg) {
      case "--port":
        settings.port = value()
        break
      case "--host":
        settings.host = value()
        break
      case "--base-url":
        settings.baseUrl = value().replace(/\/$/, "")
        break
      case "--config":
        configPath = path.resolve(value())
        break
      case "--data-dir":
        settings.dataDir = path.resolve(value())
        break
      case "--retention-days":
        settings.retentionDays = value()
        break
      case "--timeout-ms":
        settings.timeoutMs = value()
        break
      case "--settle-view-ms":
        settings.settleViewMs = value()
        break
      case "--surface":
        settings.surface = value()
        break
      case "--theme":
        settings.theme = value()
        break
      case "--theme-stars":
        settings.themeStars = value()
        break
      case "--theme-motion":
        settings.themeMotion = value()
        break
      case "--auth-token":
        settings.authToken = value()
        break
      case "--admin-token":
        settings.adminToken = value()
        break
      case "--browser":
        settings.browser = value()
        break
      case "--no-open":
        settings.noOpen = true
        break
      case "--stdio":
        settings.stdio = true
        break
      case "-h":
      case "--help":
        help = true
        break
      default:
        throw new Error(`unknown flag: ${arg} (try --help)`)
    }
  }
  return { settings, configPath, help }
}

function normalizeBaseUrl(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim().replace(/\/$/, "")
  return trimmed === "" ? undefined : trimmed
}

function resolveSurface(value: string | undefined): SurfaceMode {
  if (value === undefined) return "auto"
  if (value === "auto" || value === "apps" || value === "browser") return value
  throw new Error(`invalid surface: ${value}`)
}

function resolveTheme(value: string | undefined): FormTheme {
  if (value === undefined) return "minimal"
  if ((FORM_THEMES as readonly string[]).includes(value)) return value as FormTheme
  throw new Error(`invalid theme: ${value} (expected ${FORM_THEMES.join(" | ")})`)
}

const DEFAULT_THEME_STARS = 1000
const MAX_THEME_STARS = 5000

function resolveThemeMotion(value: string | undefined): ThemeMotion {
  if (value === undefined) return "full"
  if ((THEME_MOTIONS as readonly string[]).includes(value)) return value as ThemeMotion
  throw new Error(`invalid theme-motion: ${value} (expected ${THEME_MOTIONS.join(" | ")})`)
}

function resolveThemeStars(value: string | number | boolean | undefined, what: string): number | undefined {
  if (value === undefined) return undefined
  const n = typeof value === "number" ? value : Number.parseInt(String(value), 10)
  if (!Number.isInteger(n) || n < 0 || n > MAX_THEME_STARS) throw new Error(`${what} must be an integer 0–${MAX_THEME_STARS}, got: ${value}`)
  return n
}

function resolveInt(value: string | number | boolean | undefined, what: string, min: number): number | undefined {
  if (value === undefined) return undefined
  const n = typeof value === "number" ? value : Number.parseInt(String(value), 10)
  if (Number.isNaN(n) || n < min) throw new Error(`${what} must be an integer >= ${min}, got: ${value}`)
  return n
}

/** Load settings with precedence: CLI > env > config file > defaults. */
export function loadConfig(argv: string[] = process.argv.slice(2)): Config {
  const { settings: cli, configPath: cliConfigPath, help } = parseCli(argv)
  if (help) {
    console.error(USAGE)
    process.exit(0)
  }
  const configPath = cliConfigPath ?? defaultConfigPath()
  const file = readFileSettings(configPath)
  const env = envSettings()

  // Precedence: CLI > env > file.
  const merged: FileSettings & { noOpen?: boolean; stdio?: boolean } = { ...file, ...cleanRaw(env), ...cleanRaw(cli) }

  const port = resolveInt(merged.port ?? DEFAULT_PORT, "--port", 1) ?? DEFAULT_PORT
  if (!(port >= 1 && port <= 65535)) throw new Error(`--port must be between 1 and 65535, got: ${port}`)
  const host = merged.host ?? "127.0.0.1"
  const retentionDays = resolveInt(merged.retentionDays ?? 0, "--retention-days", 0)!
  const timeoutMs = resolveInt(merged.timeoutMs ?? DEFAULT_TIMEOUT_MS, "--timeout-ms", 0)!
  const settleViewMs = resolveInt(merged.settleViewMs ?? DEFAULT_SETTLE_VIEW_MS, "--settle-view-ms", 0)!
  const surface = resolveSurface(merged.surface)
  const theme = resolveTheme(merged.theme)
  const themeStars = resolveThemeStars(merged.themeStars, "--theme-stars") ?? DEFAULT_THEME_STARS
  const themeMotion = resolveThemeMotion(merged.themeMotion)
  const stdio = merged.stdio === true

  return {
    port,
    host,
    baseUrl: normalizeBaseUrl(merged.baseUrl) ?? `http://${loopback(host)}:${port}`,
    dataDir: merged.dataDir ?? defaultDataDir(),
    retentionDays,
    timeoutMs,
    settleViewMs,
    surface,
    theme,
    themeStars,
    themeMotion,
    authToken: merged.authToken,
    adminToken: merged.adminToken ?? merged.authToken,
    openBrowser: isLoopback(host) && !merged.noOpen,
    browser: merged.browser,
    stdio,
    configPath,
  }
}

/** Env values arrive as strings; file values as real types. Keep them uniform for merging. */
function cleanRaw(raw: RawSettings): FileSettings & { stdio?: boolean } {
  const out: FileSettings & { stdio?: boolean } = {}
  const assign = <K extends keyof FileSettings>(key: K, value: FileSettings[K]): void => {
    if (value !== undefined) out[key] = value
  }
  assign("port", resolveInt(raw.port, "--port", 1))
  assign("host", typeof raw.host === "string" ? raw.host : undefined)
  assign("baseUrl", typeof raw.baseUrl === "string" ? normalizeBaseUrl(raw.baseUrl) : undefined)
  assign("dataDir", typeof raw.dataDir === "string" ? raw.dataDir : undefined)
  assign("retentionDays", resolveInt(raw.retentionDays, "--retention-days", 0))
  assign("timeoutMs", resolveInt(raw.timeoutMs, "--timeout-ms", 0))
  assign("settleViewMs", resolveInt(raw.settleViewMs, "--settle-view-ms", 0))
  if (raw.surface !== undefined && raw.surface !== false) {
    if (raw.surface === true) throw new Error("surface must be a string")
    out.surface = resolveSurface(raw.surface)
  }
  if (raw.theme !== undefined && raw.theme !== false) {
    if (raw.theme === true) throw new Error("theme must be a string")
    out.theme = resolveTheme(raw.theme)
  }
  assign("themeStars", resolveThemeStars(raw.themeStars, "--theme-stars"))
  if (raw.themeMotion !== undefined && raw.themeMotion !== false) {
    if (raw.themeMotion === true) throw new Error("theme-motion must be a string")
    out.themeMotion = resolveThemeMotion(raw.themeMotion)
  }
  assign("authToken", typeof raw.authToken === "string" ? raw.authToken : undefined)
  assign("adminToken", typeof raw.adminToken === "string" ? raw.adminToken : undefined)
  assign("browser", typeof raw.browser === "string" && raw.browser.trim() !== "" ? raw.browser : undefined)
  if (raw.noOpen === true) out.noOpen = true
  if (raw.stdio === true) out.stdio = true
  return out
}

/**
 * Merge a validated patch into config.json, preserving any pre-existing keys
 * the panel doesn't manage, after backing the file up to config.json.bak.
 */
export async function writeConfigFile(filePath: string, patch: FileSettings): Promise<FileSettings> {
  let existing: Record<string, unknown> = {}
  try {
    existing = JSON.parse(await readFile(filePath, "utf8")) as Record<string, unknown>
  } catch {
    // Missing or unreadable file: start from a fresh object.
  }
  const merged = { ...existing }
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) merged[key] = value
  }
  try {
    await copyFile(filePath, `${filePath}.bak`)
  } catch {
    // No previous file to back up.
  }
  await writeFile(filePath, JSON.stringify(merged, null, 2))
  return configFileSchema.parse(merged)
}
