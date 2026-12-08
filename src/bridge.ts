import * as path from "node:path"
import { AcpConnection, AcpRpcError, resolveAgyBinary } from "./acp.ts"
import { agentSwitchRefused, REPLAY_REFUSED, RESUME_FAILED, ThinClientPolicyError } from "./policy.ts"
import type { AcpFront } from "./bridge/front.ts"
import { FrontRegistry, type ManagedFront } from "./bridge/fronts.ts"
import { BridgeInbound } from "./bridge/inbound.ts"
import { McpWiring } from "./bridge/mcp.ts"
import { applyModel, setOption } from "./bridge/options.ts"
import {
  type ActiveTurn, type BridgeHost, type BridgeOptions, type LiveSession,
  type SessionRecord, type ToolHost, type TurnInput, type TurnResult,
  storageKey,
} from "./bridge/types.ts"

export type { ActiveTurn, BridgeHost, BridgeOptions, LiveSession, SessionRecord, ToolHost, TurnInput, TurnResult, TurnSink } from "./bridge/types.ts"
export { MCP_SERVER_NAME, MCP_TOOL_PREFIX } from "./bridge/types.ts"

export class Bridge {
  private readonly fronts: FrontRegistry
  private readonly inbound: BridgeInbound
  private readonly agyToSession = new Map<string, string>()
  private readonly turns = new Map<string, ActiveTurn>()
  private readonly forms = new Map<string, (answer: Record<string, unknown> | undefined) => void>()
  private readonly titles = new Map<string, { agy?: string; ours?: string }>()
  private readonly tools: McpWiring
  private readonly agents = new Map<string, string>()
  private readonly bridgedCalls = new Set<string>()
  private disposed = false

  /** Called when Antigravity reports a context window size for a model. */
  onContextSize?: (model: string, size: number) => void

  constructor(
    private readonly host: BridgeHost,
    private readonly options: BridgeOptions = {},
    private readonly log: (message: string, extra?: Record<string, unknown>) => void = () => {},
    private readonly toolHost?: ToolHost,
  ) {
    this.fronts = new FrontRegistry({
      host: this.host,
      options: this.options,
      baseArgs: () => this.agyArgs(),
      log: this.log,
      hasTurnForFront: (front) => [...front.live.keys()].some((id) => this.turns.has(id)),
      onNotification: (method, params) => this.inbound.handleNotification(method, params),
      onRequest: (method, params) => this.inbound.handleRequest(method, params),
      onFrontReset: (front) => this.onFrontReset(front),
    })
    this.inbound = new BridgeInbound({
      host: this.host,
      findLive: (agySessionId) => this.fronts.findLive(agySessionId),
      agyToSession: this.agyToSession,
      turns: this.turns,
      forms: this.forms,
      titles: this.titles,
      bridgedCalls: this.bridgedCalls,
      toolsEnabled: this.toolsEnabled,
      log: this.log,
      onContextSize: (model, size) => this.onContextSize?.(model, size),
    })
    this.tools = new McpWiring({
      log: this.log,
      options: this.options,
      toolsEnabled: () => this.toolsEnabled,
      toolHost: () => this.toolHost,
      agyToSession: this.agyToSession,
      agents: this.agents,
      isDisposed: () => this.disposed,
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
    // HTTP MCP servers from the client need a worker process per session, except in eager mode.
    if (this.toolsEnabled && !this.tools.eagerMode && !args.includes("--process-per-session")) args.push("--process-per-session")
    return args
  }

  get binary(): string {
    return resolveAgyBinary(this.options.agyBin)
  }

  // --- process -----------------------------------------------------------------------------

  async dispose(): Promise<void> {
    this.disposed = true
    await this.fronts.closeAll()
    for (const resolve of this.forms.values()) resolve(undefined)
    this.forms.clear()
    await this.tools.close()
  }

  /** Removes generated agent files left behind by another instance. */
  async cleanupStaleAgents(): Promise<string[]> {
    return this.fronts.cleanupStale()
  }

  /** Rewrites the generated agent files of the OpenCode agents this instance materialised. */
  async syncAgentFiles(): Promise<void> {
    await this.fronts.syncAgentFiles(() => this.tools.exposedToolIds())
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

  private async openSession(
    managed: ManagedFront,
    connection: AcpConnection,
    sessionID: string,
    hasHistory: boolean,
    record: SessionRecord | undefined,
  ): Promise<LiveSession> {
    const front = managed.front
    if (record?.agySessionId) {
      const existing = front.live.get(record.agySessionId)
      if (existing) return existing
      let result: any
      // Set up tools and metadata first: their failures are not resume failures.
      const mcpServers = await this.tools.servers(sessionID)
      const meta = await this.tools.meta()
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
      const live = this.track(front, sessionID, record.agySessionId, result)
      if (!record.agent && managed.agent) {
        await this.host.storage.set(storageKey(sessionID), { ...record, agent: managed.agent } satisfies SessionRecord)
      }
      return live
    }

    if (hasHistory) throw new ThinClientPolicyError(REPLAY_REFUSED)

    const cwd = await this.sessionDirectory(sessionID)
    const result = await connection.request("session/new", {
      cwd,
      mcpServers: await this.tools.servers(sessionID),
      ...(await this.tools.meta()),
    })
    const saved: SessionRecord = { agySessionId: result.sessionId, cwd, ...(managed.agent ? { agent: managed.agent } : {}) }
    await this.host.storage.set(storageKey(sessionID), saved)
    const live = this.track(front, sessionID, result.sessionId, result)
    if (this.options.mode) await setOption(connection, live, "mode", this.options.mode)
    return live
  }

  private track(front: AcpFront, sessionID: string, agySessionId: string, result: any): LiveSession {
    const live: LiveSession = { agySessionId, sessionID, configOptions: result?.configOptions ?? [] }
    front.live.set(agySessionId, live)
    this.agyToSession.set(agySessionId, sessionID)
    return live
  }

  /** A front restarted or exited: drop the session mappings that no longer point anywhere live. */
  private onFrontReset(front: AcpFront) {
    for (const agySessionId of [...this.agyToSession.keys()]) {
      if (front.live.has(agySessionId) || this.fronts.findLive(agySessionId)) continue
      this.agyToSession.delete(agySessionId)
    }
  }

  /** Runs one Antigravity turn for an OpenCode session and streams its updates into `sink`. */
  async runTurn(input: TurnInput): Promise<TurnResult> {
    const record = (await this.host.storage.get(storageKey(input.sessionID))) as SessionRecord | undefined
    const currentAgent = this.agents.get(input.sessionID)
    if (!this.fronts.hasExplicitAgent && record?.agent && currentAgent && record.agent !== currentAgent) {
      throw new ThinClientPolicyError(agentSwitchRefused(record.agent, currentAgent))
    }
    const managed = await this.fronts.resolve(currentAgent ?? record?.agent, () => this.tools.exposedToolIds())
    // Idle release must not fire while a connection is being opened or a model applied.
    managed.beginTurn()
    try {
      const connection = await managed.front.getConnection()
      const live = await this.openSession(managed, connection, input.sessionID, input.hasHistory, record)
      if (this.turns.has(live.agySessionId)) throw new Error("Antigravity is still working on the previous turn")
      await applyModel(connection, live, input.model, input.thoughtLevel)

      const turn: ActiveTurn = { sessionID: input.sessionID, sink: input.sink, signal: input.signal }
      this.turns.set(live.agySessionId, turn)
      managed.front.clearIdleTimer()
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
      managed.endTurn()
    }
  }

  /** The OpenCode session was deleted: forget the mapping. Antigravity's conversation is left alone. */
  async forgetSession(sessionID: string) {
    this.titles.delete(sessionID)
    this.agents.delete(sessionID)
    this.tools.unregister(sessionID)
    const record = (await this.host.storage.get(storageKey(sessionID))) as SessionRecord | undefined
    if (record?.agySessionId) {
      this.fronts.forgetAgySession(record.agySessionId)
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
