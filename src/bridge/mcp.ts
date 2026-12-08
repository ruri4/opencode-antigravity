import { McpHttpServer } from "../mcp.ts"
import { attach, detach, type StaticRoute, syncConfig } from "../static.ts"
import { CALL_TOOL, SEARCH_TOOL, type ToolFilter, toolInstructions } from "../tools.ts"
import { type BridgeOptions, MCP_SERVER_NAME, type ToolHost } from "./types.ts"

/** The MCP side of the bridge: the server Antigravity calls OpenCode tools through. */
export interface McpWiringOptions {
  log: (message: string, extra?: Record<string, unknown>) => void
  options: BridgeOptions
  toolsEnabled: () => boolean
  toolHost: () => ToolHost | undefined
  agyToSession: Map<string, string>
  agents: Map<string, string>
  isDisposed: () => boolean
}

export class McpWiring {
  private server: McpHttpServer | undefined
  private route: StaticRoute | undefined
  private readonly endpoints = new Map<string, { url: string; token: string }>()
  private eagerStarting?: Promise<void>

  constructor(private readonly deps: McpWiringOptions) {}

  /** Eager mode: one fixed server defined in Antigravity's `mcp_config.json`, instead of one per session. */
  get eagerMode(): boolean {
    const tools = this.deps.options.opencodeTools
    return typeof tools === "object" && tools.eager === true
  }

  private get toolHost(): ToolHost | undefined {
    return this.deps.toolHost()
  }

  private async ensureEagerServer() {
    // Concurrent opens share one attach attempt instead of racing on the static route.
    this.eagerStarting ??= this.startEagerServer().finally(() => {
      this.eagerStarting = undefined
    })
    await this.eagerStarting
  }

  private async startEagerServer() {
    const host = this.toolHost!
    const tools = this.deps.options.opencodeTools as ToolFilter
    if (!this.route) {
      const route: StaticRoute = {
        sessionFor: (conversationID) => this.deps.agyToSession.get(conversationID),
        list: () => host.list(),
        call: (sessionID, name, args, signal) => host.call(sessionID, this.deps.agents.get(sessionID) ?? "build", name, args, signal),
      }
      await attach(route, { name: MCP_SERVER_NAME, port: tools.port, configPath: tools.mcpConfigPath, log: this.deps.log })
      // Disposed while attaching: undo the route instead of keeping it alive.
      if (this.deps.isDisposed()) {
        await detach(route)
        return
      }
      this.route = route
    }
    const declared = await this.declaredTools()
    // Disposed between attach and sync: don't write the config on the way out.
    if (this.deps.isDisposed()) return
    // Antigravity reads the config when a session starts, so keep it current before every open.
    await syncConfig(declared)
  }

  async servers(sessionID: string): Promise<unknown[]> {
    if (this.deps.isDisposed()) throw new Error("Antigravity bridge is disposed")
    if (!this.deps.toolsEnabled()) return []
    if (this.eagerMode) {
      await this.ensureEagerServer()
      if (this.deps.isDisposed()) throw new Error("Antigravity bridge is disposed")
      return []
    }
    let endpoint = this.endpoints.get(sessionID)
    if (!endpoint) {
      if (this.deps.isDisposed()) throw new Error("Antigravity bridge is disposed")
      this.server ??= new McpHttpServer(this.deps.log)
      const host = this.toolHost!
      endpoint = await this.server.register({
        list: () => host.list(),
        call: (name, args, _meta, signal) => host.call(sessionID, this.deps.agents.get(sessionID) ?? "build", name, args, signal),
      })
      if (this.deps.isDisposed()) {
        this.server.unregister(endpoint.token)
        throw new Error("Antigravity bridge is disposed")
      }
      this.endpoints.set(sessionID, endpoint)
    }
    return [{ type: "http", name: MCP_SERVER_NAME, url: endpoint.url, headers: [{ name: "Authorization", value: `Bearer ${endpoint.token}` }] }]
  }

  /** The tools Antigravity gets directly, without the discovery helpers. */
  private async declaredTools(): Promise<string[]> {
    if (!this.deps.toolsEnabled()) return []
    const tools = await this.toolHost!.list()
    return tools.map((t) => t.name).filter((name) => name !== SEARCH_TOOL && name !== CALL_TOOL)
  }

  /** Every exposed OpenCode tool by name, for the generated agent files' permission rules. */
  async exposedToolIds(): Promise<string[]> {
    if (!this.toolHost || !this.deps.toolsEnabled()) return []
    if (this.toolHost.catalog) return (await this.toolHost.catalog()).map((t) => t.name)
    return (await this.toolHost.list()).map((t) => t.name).filter((n) => n !== SEARCH_TOOL && n !== CALL_TOOL)
  }

  /** Antigravity's system prompt gets a short section naming the OpenCode tools. */
  async meta(): Promise<{ _meta: Record<string, unknown> } | {}> {
    const names = await this.declaredTools()
    if (names.length === 0) return {}
    return { _meta: { antigravity: { systemPrompt: { append: toolInstructions(MCP_SERVER_NAME, names, this.eagerMode) } } } }
  }

  /** Forgets a session's per-session endpoint, if it has one. */
  unregister(sessionID: string) {
    const endpoint = this.endpoints.get(sessionID)
    if (endpoint) this.server?.unregister(endpoint.token)
    this.endpoints.delete(sessionID)
  }

  async close(): Promise<void> {
    this.server?.close()
    this.server = undefined
    this.endpoints.clear()
    // Let a startup sync finish so it can't write the config after we detach.
    await this.eagerStarting?.catch(() => {})
    const route = this.route
    this.route = undefined
    if (route) await detach(route)
  }
}
