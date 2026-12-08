import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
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

function readConfig(file: string): Record<string, any> {
  if (!existsSync(file)) return {}
  const text = readFileSync(file, "utf8")
  if (!text.trim()) return {}
  const parsed = JSON.parse(text)
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${file} is not a JSON object`)
  return parsed
}

function writeConfig(file: string, config: Record<string, unknown>) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(config, null, 2) + "\n")
}

/** The token of an existing entry, so a restart keeps the same URL when nothing else changed. */
function existingToken(config: Record<string, any>, name: string): string | undefined {
  const url = config.mcpServers?.[name]?.serverUrl
  return typeof url === "string" ? /\/mcp\/([a-f0-9]{32,})$/.exec(url)?.[1] : undefined
}

async function start(options: StaticOptions): Promise<Shared> {
  const log = options.log ?? (() => {})
  const configPath = options.configPath ?? defaultConfigPath()
  const token = existingToken(readConfig(configPath), options.name) ?? randomBytes(24).toString("hex")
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
  s.starting ??= start(options).then(
    (shared) => (s.shared = shared),
    (error) => {
      s.starting = undefined
      throw error
    },
  )
  const shared = await s.starting
  shared.routes.add(route)
}

/**
 * Makes `mcp_config.json` define this server with the given tools registered eagerly. Other servers
 * and other fields of the entry are kept. Writes only when something changed.
 */
export function syncConfig(toolNames: string[]): boolean {
  const shared = state().shared
  if (!shared) return false
  const config = readConfig(shared.configPath)
  const servers = (config.mcpServers && typeof config.mcpServers === "object" ? config.mcpServers : {}) as Record<string, any>
  const before = JSON.stringify(servers[shared.name])
  const entry = { ...(servers[shared.name] ?? {}) }
  entry.serverUrl = shared.url
  entry.headers = { ...(entry.headers ?? {}), Authorization: `Bearer ${shared.token}` }
  entry.tools = { ...(entry.tools ?? {}) }
  for (const name of toolNames) entry.tools[name] = { ...(entry.tools[name] ?? {}), eager: true }
  servers[shared.name] = entry
  if (JSON.stringify(entry) === before) return false
  writeConfig(shared.configPath, { ...config, mcpServers: servers })
  return true
}

/** Removes a route. The last one stops the server and removes the config entry again. */
export function detach(route: StaticRoute) {
  const s = state()
  const shared = s.shared
  if (!shared) return
  shared.routes.delete(route)
  if (shared.routes.size > 0) return
  try {
    const config = readConfig(shared.configPath)
    if (config.mcpServers?.[shared.name]?.serverUrl === shared.url) {
      delete config.mcpServers[shared.name]
      writeConfig(shared.configPath, config)
    }
  } catch {
    // The file is gone or was edited into something unreadable; leave it alone.
  }
  shared.server.close()
  s.shared = undefined
  s.starting = undefined
}
