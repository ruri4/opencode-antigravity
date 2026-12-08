import { randomBytes } from "node:crypto"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { atomicUpdateJson, ParseFileError } from "./atomic.ts"
import { type McpCallResult, McpHttpServer, type McpTool } from "./mcp.ts"

/**
 * Eager tools: Antigravity only registers an MCP tool in its own tool declarations when the server is
 * defined in `mcp_config.json` with `tools.<name>.eager`. Servers passed over ACP cannot set that.
 * So the plugin runs one fixed-port MCP server for the whole OpenCode process, keeps its entry in
 * `mcp_config.json` up to date, and routes each call to the right OpenCode session through the
 * conversation ID Antigravity puts in the call's metadata.
 */

export const CONVERSATION_META = "antigravity.google/conversation_id"
export const ROOT_CONVERSATION_META = "antigravity.google/root_conversation_id"
export const DEFAULT_PORT = 47821

/** One plugin instance (one OpenCode location) that can serve calls. */
export interface StaticRoute {
  /** The OpenCode session of an Antigravity conversation, if this route owns it. */
  sessionFor(conversationID: string): string | undefined
  list(): Promise<McpTool[]>
  call(sessionID: string, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<McpCallResult>
}

export interface StaticOptions {
  /** The MCP server name in `mcp_config.json`. */
  name: string
  port?: number
  /** Defaults to `~/.gemini/config/mcp_config.json`. */
  configPath?: string
  log?: (message: string, extra?: Record<string, unknown>) => void
}

interface Shared {
  server: McpHttpServer
  token: string
  url: string
  routes: Set<StaticRoute>
  name: string
  configPath: string
}

const KEY = Symbol.for("opencode-antigravity.static")
const registry = globalThis as Record<symbol, { shared?: Shared; starting?: Promise<Shared> } | undefined>

function state() {
  return (registry[KEY] ??= {})
}

export function defaultConfigPath(): string {
  return path.join(homedir(), ".gemini", "config", "mcp_config.json")
}

async function readExistingConfig(file: string): Promise<Record<string, unknown>> {
  let raw: string
  try {
    raw = await readFile(file, "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {}
    throw err
  }
  if (!raw.trim()) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new ParseFileError(file, err)
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new ParseFileError(file, new TypeError("expected a JSON object"))
  return parsed as Record<string, unknown>
}

/** The token of an existing entry, so a restart keeps the same URL when nothing else changed. */
function existingToken(config: Record<string, any>, name: string): string | undefined {
  const url = config.mcpServers?.[name]?.serverUrl
  return typeof url === "string" ? /\/mcp\/([a-f0-9]{32,})$/.exec(url)?.[1] : undefined
}

async function start(options: StaticOptions): Promise<Shared> {
  const log = options.log ?? (() => {})
  const configPath = options.configPath ?? defaultConfigPath()
  const token = existingToken(await readExistingConfig(configPath), options.name) ?? randomBytes(24).toString("hex")
  const server = new McpHttpServer(log, options.port ?? DEFAULT_PORT)
  const shared: Shared = { server, token, url: "", routes: new Set(), name: options.name, configPath }
  const endpoint = await server.register(
    {
      // Tool declarations come from the most recently attached location.
      list: async () => {
        const route = [...shared.routes].at(-1)
        return route ? route.list() : []
      },
      call: async (name, args, meta, signal) => {
        const ids = [meta?.[ROOT_CONVERSATION_META], meta?.[CONVERSATION_META]].filter((id): id is string => typeof id === "string")
        for (const id of ids) {
          for (const route of shared.routes) {
            const sessionID = route.sessionFor(id)
            if (sessionID) return route.call(sessionID, name, args, signal)
          }
        }
        log("tool call from an unknown conversation", { ids })
        return { content: [{ type: "text", text: "This Antigravity conversation is not linked to an OpenCode session." }], isError: true }
      },
    },
    token,
  )
  shared.url = endpoint.url
  return shared
}

/** Starts the shared server if needed and adds a route to it. */
export async function attach(route: StaticRoute, options: StaticOptions): Promise<void> {
  const s = state()
  if (s.shared) {
    s.shared.routes.add(route)
    return
  }
  // If `detach` cleared `s.shared` while we were awaiting, start over with a fresh server.
  for (;;) {
    const pending = (s.starting ??= start(options).then(
      (shared) => (s.shared = shared),
      (error) => {
        s.starting = undefined
        throw error
      },
    ))
    const shared = await pending
    if (state().shared === shared) {
      shared.routes.add(route)
      return
    }
  }
}

/**
 * Makes `mcp_config.json` define this server with the given tools registered eagerly. Other servers
 * and other fields of the entry are kept. Writes only when something changed.
 */
export async function syncConfig(toolNames: string[]): Promise<boolean> {
  const shared = state().shared
  if (!shared) return false
  return atomicUpdateJson(
    shared.configPath,
    (config) => {
      const servers = (config.mcpServers && typeof config.mcpServers === "object" ? config.mcpServers : {}) as Record<string, any>
      const prevEntry = servers[shared.name]
      const entry = { ...(prevEntry ?? {}) }
      entry.serverUrl = shared.url
      entry.headers = { ...(entry.headers ?? {}), Authorization: `Bearer ${shared.token}` }
      // Rebuilt from scratch so tools dropped from `toolNames` do not linger as eager declarations.
      const prevTools = (entry.tools ?? {}) as Record<string, any>
      entry.tools = Object.fromEntries(toolNames.map((name) => [name, { ...(prevTools[name] ?? {}), eager: true }]))
      if (JSON.stringify(entry) === JSON.stringify(prevEntry)) return undefined
      return { ...config, mcpServers: { ...servers, [shared.name]: entry } }
    },
    { mode: 0o600 },
  )
}

/** Removes a route. The last one stops the server and removes the config entry again. */
export async function detach(route: StaticRoute): Promise<void> {
  const s = state()
  // A detach racing a pending attach must see the route set that attach is about to populate.
  if (!s.shared && s.starting) await s.starting.catch(() => undefined)
  const shared = s.shared
  if (!shared) return
  shared.routes.delete(route)
  if (shared.routes.size > 0) return
  // Cleared synchronously so a concurrent attach starts a fresh server instead of adding a route to
  // the one being closed here.
  const closing = shared
  s.shared = undefined
  s.starting = undefined
  try {
    await atomicUpdateJson(closing.configPath, (config) => {
      const servers = (config.mcpServers && typeof config.mcpServers === "object" ? config.mcpServers : {}) as Record<string, any>
      if (servers?.[closing.name]?.serverUrl !== closing.url) return undefined
      const remaining = { ...servers }
      delete remaining[closing.name]
      const next: Record<string, unknown> = { ...config }
      if (Object.keys(remaining).length === 0) delete next.mcpServers
      else next.mcpServers = remaining
      return next
    })
  } catch {
    // The file is gone or was edited into something unreadable; leave it alone.
  } finally {
    closing.server.close()
  }
}
