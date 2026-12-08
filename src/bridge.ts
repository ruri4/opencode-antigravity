import * as path from "node:path"
import { AcpConnection, AcpRpcError, resolveAgyBinary } from "./acp.ts"
import { McpHttpServer } from "./mcp.ts"
import { REPLAY_REFUSED, RESUME_FAILED, ThinClientPolicyError } from "./policy.ts"
import { attach, detach, type StaticRoute, syncConfig } from "./static.ts"
import { CALL_TOOL, SEARCH_TOOL, type ToolFilter, toolInstructions } from "./tools.ts"
import { AcpFront } from "./bridge/front.ts"
import { BridgeInbound } from "./bridge/inbound.ts"
import { applyModel, setOption } from "./bridge/options.ts"
import {
  type ActiveTurn, type BridgeHost, type BridgeOptions, type LiveSession,
  MCP_SERVER_NAME, type SessionRecord, type ToolHost, type TurnInput, type TurnResult,
  storageKey,
} from "./bridge/types.ts"

export type { ActiveTurn, BridgeHost, BridgeOptions, LiveSession, SessionRecord, ToolHost, TurnInput, TurnResult, TurnSink } from "./bridge/types.ts"
export { MCP_SERVER_NAME, MCP_TOOL_PREFIX } from "./bridge/types.ts"

export class Bridge {
  private readonly front: AcpFront
  private readonly inbound: BridgeInbound
  private readonly agyToSession = new Map<string, string>()
  private readonly turns = new Map<string, ActiveTurn>()
  private readonly forms = new Map<string, (answer: Record<string, unknown> | undefined) => void>()
  private readonly titles = new Map<string, { agy?: string; ours?: string }>()
  private mcp: McpHttpServer | undefined
  private route: StaticRoute | undefined
  private readonly endpoints = new Map<string, { url: string; token: string }>()
  private readonly agents = new Map<string, string>()
  private readonly bridgedCalls = new Set<string>()
  private eagerStarting?: Promise<void>
  private inFlight = 0
  private disposed = false

  /** Called when Antigravity reports a context window size for a model. */
  onContextSize?: (model: string, size: number) => void

  constructor(
    private readonly host: BridgeHost,
    private readonly options: BridgeOptions = {},
    private readonly log: (message: string, extra?: Record<string, unknown>) => void = () => {},
    private readonly toolHost?: ToolHost,
  ) {
    this.front = new AcpFront({
      bin: this.options.agyBin,
      args: this.agyArgs(),
      idleReleaseMinutes: this.options.idleReleaseMinutes ?? 0,
      log: this.log,
      hasActiveTurns: () => this.turns.size > 0 || this.inFlight > 0,
      onNotification: (method, params) => this.inbound.handleNotification(method, params),
      onRequest: (method, params) => this.inbound.handleRequest(method, params),
    })
    this.inbound = new BridgeInbound({
      host: this.host,
      live: this.front.live,
      agyToSession: this.agyToSession,
      turns: this.turns,
      forms: this.forms,
      titles: this.titles,
      bridgedCalls: this.bridgedCalls,
      toolsEnabled: this.toolsEnabled,
      log: this.log,
      onContextSize: (model, size) => this.onContextSize?.(model, size),
    })
  }

  get toolsEnabled(): boolean {
    return Boolean(this.options.opencodeTools) && this.toolHost !== undefined
  }

  /** The OpenCode agent of a session, captured from its latest model request. */
  setAgent(sessionID: string, agent: string) {
    this.agents.set(sessionID, agent)
  }

  private agyArgs(): string[] {
    const args = [...(this.options.agyArgs ?? [])]
    // HTTP MCP servers from the client need a worker process per session.
    if (this.toolsEnabled && !args.includes("--process-per-session")) args.push("--process-per-session")
    return args
  }

  /** Eager mode: one fixed server defined in Antigravity's `mcp_config.json`, instead of one per session. */
  private get eagerMode(): boolean {
    const tools = this.options.opencodeTools
    return typeof tools === "object" && tools.eager === true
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
    const tools = this.options.opencodeTools as ToolFilter
    if (!this.route) {
      const route: StaticRoute = {
        sessionFor: (conversationID) => this.agyToSession.get(conversationID),
        list: () => host.list(),
        call: (sessionID, name, args, signal) => host.call(sessionID, this.agents.get(sessionID) ?? "build", name, args, signal),
      }
      await attach(route, { name: MCP_SERVER_NAME, port: tools.port, configPath: tools.mcpConfigPath, log: this.log })
      // Disposed while attaching: undo the route instead of keeping it alive.
      if (this.disposed) {
        await detach(route)
        return
      }
      this.route = route
    }
    // Antigravity reads the config when a session starts, so keep it current before every open.
    await syncConfig(await this.declaredTools())
  }

  private async mcpServers(sessionID: string): Promise<unknown[]> {
    if (!this.toolsEnabled) return []
    if (this.eagerMode) {
      await this.ensureEagerServer()
      return []
    }
    let endpoint = this.endpoints.get(sessionID)
    if (!endpoint) {
      this.mcp ??= new McpHttpServer(this.log)
      const host = this.toolHost!
      endpoint = await this.mcp.register({
        list: () => host.list(),
        call: (name, args, _meta, signal) => host.call(sessionID, this.agents.get(sessionID) ?? "build", name, args, signal),
      })
      this.endpoints.set(sessionID, endpoint)
    }
    return [{ type: "http", name: MCP_SERVER_NAME, url: endpoint.url, headers: [{ name: "Authorization", value: `Bearer ${endpoint.token}` }] }]
  }

  /** The tools Antigravity gets directly, without the discovery helpers. */
  private async declaredTools(): Promise<string[]> {
    if (!this.toolsEnabled) return []
    const tools = await this.toolHost!.list()
    return tools.map((t) => t.name).filter((name) => name !== SEARCH_TOOL && name !== CALL_TOOL)
  }

  /** Antigravity's system prompt gets a short section naming the OpenCode tools. */
  private async sessionMeta(): Promise<{ _meta: Record<string, unknown> } | {}> {
    const names = await this.declaredTools()
    if (names.length === 0) return {}
    return { _meta: { antigravity: { systemPrompt: { append: toolInstructions(MCP_SERVER_NAME, names, this.eagerMode) } } } }
  }

  get binary(): string {
    return resolveAgyBinary(this.options.agyBin)
  }

  // --- process -----------------------------------------------------------------------------

  async dispose(): Promise<void> {
    this.disposed = true
    this.front.close()
    for (const resolve of this.forms.values()) resolve(undefined)
    this.forms.clear()
    this.mcp?.close()
    this.mcp = undefined
    this.endpoints.clear()
    const route = this.route
    this.route = undefined
    if (route) await detach(route)
  }

  // --- sessions ----------------------------------------------------------------------------

  private async sessionDirectory(sessionID: string): Promise<string> {
    try {
      const result = await this.host.session.get({ sessionID })
      const info = result?.data ?? result
      const directory = info?.location?.directory
      if (typeof directory === "string" && directory) {
        return typeof info.subpath === "string" && info.subpath ? path.join(directory, info.subpath) : directory
      }
    } catch (error) {
      this.log("could not read session directory", { sessionID, error: String(error) })
    }
    return this.host.location.directory
  }

  private async openSession(connection: AcpConnection, sessionID: string, hasHistory: boolean): Promise<LiveSession> {
    const record = (await this.host.storage.get(storageKey(sessionID))) as SessionRecord | undefined
    if (record?.agySessionId) {
      const existing = this.front.live.get(record.agySessionId)
      if (existing) return existing
      let result: any
      // Set up tools and metadata first: their failures are not resume failures.
      const mcpServers = await this.mcpServers(sessionID)
      const meta = await this.sessionMeta()
      try {
        // Reopens the conversation in agy without replaying its history.
        result = await connection.request("session/resume", {
          sessionId: record.agySessionId,
          cwd: record.cwd,
          mcpServers,
          ...meta,
        })
      } catch (error) {
        this.log("session/resume failed", { sessionID, error: String(error) })
        throw new ThinClientPolicyError(RESUME_FAILED)
      }
      return this.track(sessionID, record.agySessionId, result)
    }

    if (hasHistory) throw new ThinClientPolicyError(REPLAY_REFUSED)

    const cwd = await this.sessionDirectory(sessionID)
    const result = await connection.request("session/new", {
      cwd,
      mcpServers: await this.mcpServers(sessionID),
      ...(await this.sessionMeta()),
    })
    await this.host.storage.set(storageKey(sessionID), { agySessionId: result.sessionId, cwd } satisfies SessionRecord)
    const live = this.track(sessionID, result.sessionId, result)
    if (this.options.mode) await setOption(connection, live, "mode", this.options.mode)
    return live
  }

  private track(sessionID: string, agySessionId: string, result: any): LiveSession {
    const live: LiveSession = { agySessionId, sessionID, configOptions: result?.configOptions ?? [] }
    this.front.live.set(agySessionId, live)
    this.agyToSession.set(agySessionId, sessionID)
    return live
  }

  /** Runs one Antigravity turn for an OpenCode session and streams its updates into `sink`. */
  async runTurn(input: TurnInput): Promise<TurnResult> {
    // Idle release must not fire while a connection is being opened or a model applied.
    this.front.clearIdleTimer()
    this.inFlight++
    try {
      const connection = await this.front.getConnection()
      const live = await this.openSession(connection, input.sessionID, input.hasHistory)
      if (this.turns.has(live.agySessionId)) throw new Error("Antigravity is still working on the previous turn")
      await applyModel(connection, live, input.model, input.thoughtLevel)

      const turn: ActiveTurn = { sessionID: input.sessionID, sink: input.sink, signal: input.signal }
      this.turns.set(live.agySessionId, turn)
      this.front.clearIdleTimer()
      const cancel = () => connection.notify("session/cancel", { sessionId: live.agySessionId })
      input.signal.addEventListener("abort", cancel, { once: true })
      try {
        return await connection.request<TurnResult>("session/prompt", {
          sessionId: live.agySessionId,
          prompt: input.prompt,
        })
      } finally {
        input.signal.removeEventListener("abort", cancel)
        this.turns.delete(live.agySessionId)
      }
    } finally {
      this.inFlight--
      this.front.scheduleIdleRelease()
    }
  }

  /** The OpenCode session was deleted: forget the mapping. Antigravity's conversation is left alone. */
  async forgetSession(sessionID: string) {
    this.titles.delete(sessionID)
    this.agents.delete(sessionID)
    const endpoint = this.endpoints.get(sessionID)
    if (endpoint) this.mcp?.unregister(endpoint.token)
    this.endpoints.delete(sessionID)
    const record = (await this.host.storage.get(storageKey(sessionID))) as SessionRecord | undefined
    if (record?.agySessionId) {
      this.front.live.delete(record.agySessionId)
      this.agyToSession.delete(record.agySessionId)
    }
    await this.host.storage.remove(storageKey(sessionID))
  }

  // --- titles ------------------------------------------------------------------------------

  /** Title for OpenCode's title request: Antigravity's own title when known, else the prompt's first line. */
  titleFor(sessionID: string, promptText: string): string {
    return this.inbound.titleFor(sessionID, promptText)
  }

  // --- ACP inbound ---------------------------------------------------------------------------

  /** Feeds `form.replied` / `form.cancelled` events from the plugin's event subscription. */
  resolveForm(formID: string, answer: Record<string, unknown> | undefined) {
    this.inbound.resolveForm(formID, answer)
  }

  isRpcError(error: unknown): error is AcpRpcError {
    return error instanceof AcpRpcError
  }
}
