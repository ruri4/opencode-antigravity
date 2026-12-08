import { homedir } from "node:os"
import path from "node:path"
import { AcpConnection, AcpRpcError, resolveAgyBinary } from "./acp.ts"
import { type McpCallResult, McpHttpServer, type McpTool } from "./mcp.ts"
import { REPLAY_REFUSED, RESUME_FAILED, ThinClientPolicyError } from "./policy.ts"
import { attach, detach, type StaticRoute, syncConfig } from "./static.ts"
import { CALL_TOOL, SEARCH_TOOL, type ToolFilter, toolInstructions } from "./tools.ts"

export interface BridgeOptions {
  /** Path to the `agy` executable. Defaults to OPENCODE_AGY_BIN, PATH and the usual install locations. */
  agyBin?: string
  /** Extra arguments for `agy acp`, for example ["--sandbox"]. */
  agyArgs?: string[]
  /** Antigravity execution mode for new conversations: default, accept-edits, auto or plan. */
  mode?: string
  /** Stop the idle `agy acp` process after this many minutes without a turn. 0 keeps it running. */
  idleReleaseMinutes?: number
  /**
   * Offer OpenCode's tools to Antigravity as an MCP server named "opencode". Antigravity's own agent
   * loop decides when to call them; they run inside OpenCode under OpenCode's permission rules.
   * `true` exposes every tool; an object filters by tool ID. Off by default.
   */
  opencodeTools?: boolean | ToolFilter
}

/** Runs OpenCode tools on Antigravity's behalf. */
export interface ToolHost {
  list(): Promise<McpTool[]>
  call(sessionID: string, agent: string, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<McpCallResult>
}

/** Antigravity names the MCP server's tools `mcp_<server>_<tool>`. */
export const MCP_SERVER_NAME = "opencode"
export const MCP_TOOL_PREFIX = `mcp_${MCP_SERVER_NAME}_`

/** The subset of the plugin context the bridge needs, so tests can pass a fake. */
export interface BridgeHost {
  storage: {
    get(key: string): Promise<unknown>
    set(key: string, value: any): Promise<void>
    remove(key: string): Promise<void>
  }
  session: {
    get(input: { sessionID: string }): Promise<any>
    update(input: { sessionID: string; title?: string }): Promise<void>
    form: { create(input: any): Promise<any> }
  }
  permission: { assert(input: any): Promise<void> }
  location: { directory: string }
}

/** Receives Antigravity's `session/update` payloads for one running turn. */
export interface TurnSink {
  update(update: any): void
}

export interface TurnInput {
  sessionID: string
  model: string
  thoughtLevel?: string
  prompt: unknown[]
  hasHistory: boolean
  sink: TurnSink
  signal: AbortSignal
}

export interface TurnResult {
  stopReason: string
  usage?: {
    inputTokens?: number
    outputTokens?: number
    cachedReadTokens?: number
    cachedWriteTokens?: number
    thoughtTokens?: number
    totalTokens?: number
  }
}

interface SessionRecord {
  agySessionId: string
  cwd: string
}

interface LiveSession {
  agySessionId: string
  sessionID: string
  configOptions: any[]
}

interface ActiveTurn {
  sessionID: string
  sink: TurnSink
  signal: AbortSignal
}

const storageKey = (sessionID: string) => `session/${sessionID}`

export class Bridge {
  private connection: AcpConnection | undefined
  private starting: Promise<AcpConnection> | undefined
  private readonly live = new Map<string, LiveSession>()
  private readonly agyToSession = new Map<string, string>()
  private readonly turns = new Map<string, ActiveTurn>()
  private readonly forms = new Map<string, (answer: Record<string, unknown> | undefined) => void>()
  private readonly titles = new Map<string, { agy?: string; ours?: string }>()
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private disposed = false
  private mcp: McpHttpServer | undefined
  private route: StaticRoute | undefined
  private readonly endpoints = new Map<string, { url: string; token: string }>()
  private readonly agents = new Map<string, string>()
  private readonly bridgedCalls = new Set<string>()

  /** Called when Antigravity reports a context window size for a model. */
  onContextSize?: (model: string, size: number) => void

  constructor(
    private readonly host: BridgeHost,
    private readonly options: BridgeOptions = {},
    private readonly log: (message: string, extra?: Record<string, unknown>) => void = () => {},
    private readonly toolHost?: ToolHost,
  ) {}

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
    const host = this.toolHost!
    const tools = this.options.opencodeTools as ToolFilter
    if (!this.route) {
      const route: StaticRoute = {
        sessionFor: (conversationID) => this.agyToSession.get(conversationID),
        list: () => host.list(),
        call: (sessionID, name, args, signal) => host.call(sessionID, this.agents.get(sessionID) ?? "build", name, args, signal),
      }
      await attach(route, { name: MCP_SERVER_NAME, port: tools.port, configPath: tools.mcpConfigPath, log: this.log })
      this.route = route
    }
    // Antigravity reads the config when a session starts, so keep it current before every open.
    syncConfig(await this.declaredTools())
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

  private async getConnection(): Promise<AcpConnection> {
    if (this.disposed) throw new Error("Antigravity plugin was unloaded")
    if (this.connection?.alive) return this.connection
    this.starting ??= AcpConnection.start({
      bin: this.binary,
      args: this.agyArgs(),
      cwd: homedir(),
      onRequest: (method, params) => this.handleRequest(method, params),
      onNotification: (method, params) => this.handleNotification(method, params),
      onExit: (reason) => {
        this.log("agy acp exited", { reason })
        this.connection = undefined
        this.live.clear()
      },
      log: this.log,
    })
      .then((connection) => {
        this.connection = connection
        this.live.clear()
        return connection
      })
      .finally(() => {
        this.starting = undefined
      })
    return this.starting
  }

  private scheduleIdleRelease() {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    const minutes = this.options.idleReleaseMinutes ?? 0
    if (!(minutes > 0)) return
    this.idleTimer = setTimeout(() => {
      if (this.turns.size > 0) return this.scheduleIdleRelease()
      this.log("releasing idle agy acp process")
      this.connection?.close()
      this.connection = undefined
      this.live.clear()
    }, minutes * 60_000)
    this.idleTimer.unref?.()
  }

  dispose() {
    this.disposed = true
    if (this.idleTimer) clearTimeout(this.idleTimer)
    for (const resolve of this.forms.values()) resolve(undefined)
    this.forms.clear()
    this.connection?.close()
    this.connection = undefined
    this.mcp?.close()
    this.mcp = undefined
    this.endpoints.clear()
    if (this.route) detach(this.route)
    this.route = undefined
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
      const existing = this.live.get(record.agySessionId)
      if (existing) return existing
      let result: any
      try {
        // Reopens the conversation in agy without replaying its history.
        result = await connection.request("session/resume", {
          sessionId: record.agySessionId,
          cwd: record.cwd,
          mcpServers: await this.mcpServers(sessionID),
          ...(await this.sessionMeta()),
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
    if (this.options.mode) await this.setOption(connection, live, "mode", this.options.mode)
    return live
  }

  private track(sessionID: string, agySessionId: string, result: any): LiveSession {
    const live: LiveSession = { agySessionId, sessionID, configOptions: result?.configOptions ?? [] }
    this.live.set(agySessionId, live)
    this.agyToSession.set(agySessionId, sessionID)
    return live
  }

  private option(live: LiveSession, id: string): any {
    return live.configOptions.find((o) => o?.category === id) ?? live.configOptions.find((o) => o?.id === id)
  }

  private static choices(option: any): string[] {
    const values: string[] = []
    for (const entry of option?.options ?? []) {
      if (typeof entry?.value === "string") values.push(entry.value)
      else for (const nested of entry?.options ?? []) if (typeof nested?.value === "string") values.push(nested.value)
    }
    return values
  }

  private async setOption(connection: AcpConnection, live: LiveSession, id: string, value: string) {
    const option = this.option(live, id)
    if (!option || option.currentValue === value) return
    const result = await connection.request("session/set_config_option", {
      sessionId: live.agySessionId,
      configId: option.id,
      value,
    })
    if (Array.isArray(result?.configOptions)) live.configOptions = result.configOptions
    else option.currentValue = value
  }

  private async applyModel(connection: AcpConnection, live: LiveSession, model: string, thoughtLevel?: string) {
    const modelOption = this.option(live, "model")
    if (modelOption) {
      const choices = Bridge.choices(modelOption)
      // Some accounts only list level-suffixed ids (gemini-4-neon-high) instead of base id + level.
      const suffixed = thoughtLevel ? `${model}-${thoughtLevel}` : undefined
      if (choices.includes(model) || choices.length === 0) {
        await this.setOption(connection, live, "model", model)
      } else if (suffixed && choices.includes(suffixed)) {
        await this.setOption(connection, live, "model", suffixed)
        return
      } else {
        throw new Error(`Antigravity does not offer model ${model} for this account (available: ${choices.join(", ")})`)
      }
    }
    if (!thoughtLevel) return
    const levelOption = this.option(live, "thought_level")
    if (!levelOption) return
    const levels = Bridge.choices(levelOption)
    if (levels.length > 0 && !levels.includes(thoughtLevel)) {
      throw new Error(`Antigravity model ${model} has no ${thoughtLevel} level (available: ${levels.join(", ")})`)
    }
    await this.setOption(connection, live, "thought_level", thoughtLevel)
  }

  /** Runs one Antigravity turn for an OpenCode session and streams its updates into `sink`. */
  async runTurn(input: TurnInput): Promise<TurnResult> {
    const connection = await this.getConnection()
    const live = await this.openSession(connection, input.sessionID, input.hasHistory)
    if (this.turns.has(live.agySessionId)) throw new Error("Antigravity is still working on the previous turn")
    await this.applyModel(connection, live, input.model, input.thoughtLevel)

    const turn: ActiveTurn = { sessionID: input.sessionID, sink: input.sink, signal: input.signal }
    this.turns.set(live.agySessionId, turn)
    if (this.idleTimer) clearTimeout(this.idleTimer)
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
      this.scheduleIdleRelease()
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
      this.live.delete(record.agySessionId)
      this.agyToSession.delete(record.agySessionId)
    }
    await this.host.storage.remove(storageKey(sessionID))
  }

  // --- titles ------------------------------------------------------------------------------

  /** Title for OpenCode's title request: Antigravity's own title when known, else the prompt's first line. */
  titleFor(sessionID: string, promptText: string): string {
    const entry = this.titles.get(sessionID) ?? {}
    if (entry.agy) return entry.agy
    const firstLine = promptText.split("\n").map((l) => l.trim()).find(Boolean) ?? "Antigravity"
    const title = firstLine.length > 60 ? firstLine.slice(0, 57).trimEnd() + "..." : firstLine
    entry.ours = title
    this.titles.set(sessionID, entry)
    return title
  }

  private async adoptAgyTitle(sessionID: string, title: string) {
    const entry = this.titles.get(sessionID) ?? {}
    entry.agy = title
    this.titles.set(sessionID, entry)
    if (!entry.ours) return
    try {
      const result = await this.host.session.get({ sessionID })
      const info = result?.data ?? result
      // Only replace the placeholder title this plugin set, never one the user chose.
      if (info?.title === entry.ours) {
        await this.host.session.update({ sessionID, title })
        entry.ours = title
      }
    } catch (error) {
      this.log("could not update session title", { sessionID, error: String(error) })
    }
  }

  // --- ACP inbound ---------------------------------------------------------------------------

  private handleNotification(method: string, params: any) {
    if (method !== "session/update" || !params?.sessionId) return
    const update = params.update
    const sessionID = this.agyToSession.get(params.sessionId)
    if (update?.sessionUpdate === "tool_call" && typeof update.name === "string" && update.name.startsWith(MCP_TOOL_PREFIX)) {
      this.bridgedCalls.add(update.toolCallId)
    }
    if (update?.sessionUpdate === "session_info_update" && sessionID && typeof update.title === "string" && update.title) {
      void this.adoptAgyTitle(sessionID, update.title)
    }
    if (update?.sessionUpdate === "usage_update" && typeof update.size === "number") {
      const live = this.live.get(params.sessionId)
      const model = live && this.option(live, "model")?.currentValue
      if (typeof model === "string") this.onContextSize?.(model, update.size)
    }
    const turn = this.turns.get(params.sessionId)
    if (turn) turn.sink.update(update)
    else if (update?.sessionUpdate && !/^(available_commands|usage|session_info|config_option)_update$/.test(update.sessionUpdate)) {
      // Antigravity works on its own between turns (background tasks, timers, subagents).
      // Those updates are not shown yet; the next turn continues the same conversation.
      this.log("update outside a turn", { sessionUpdate: update.sessionUpdate })
    }
  }

  private async handleRequest(method: string, params: any): Promise<unknown> {
    if (method === "session/request_permission") return this.handlePermission(params)
    throw Object.assign(new Error(`${method} is not supported by this client`), { code: -32601 })
  }

  private static pick(options: any[], kinds: string[]): string | undefined {
    for (const kind of kinds) {
      const match = options.find((o) => o?.kind === kind)
      if (match) return match.optionId
    }
    return undefined
  }

  private async handlePermission(params: any) {
    const cancelled = { outcome: { outcome: "cancelled" } }
    const sessionID = this.agyToSession.get(params?.sessionId)
    const options: any[] = Array.isArray(params?.options) ? params.options : []
    if (!sessionID || options.length === 0) return cancelled
    const turn = this.turns.get(params.sessionId)
    const toolCall = params.toolCall ?? {}

    // Antigravity asks the user a question through permission requests with interaction_* ids.
    if (typeof toolCall.toolCallId === "string" && toolCall.toolCallId.startsWith("interaction_")) {
      const optionId = await this.ask(sessionID, toolCall, options, turn?.signal)
      return optionId ? { outcome: { outcome: "selected", optionId } } : cancelled
    }

    // OpenCode's own tools enforce OpenCode's permission rules when they run; don't ask twice.
    if (this.isBridgedCall(toolCall)) {
      this.bridgedCalls.delete(toolCall.toolCallId)
      const allow = Bridge.pick(options, ["allow_once", "allow_always"])
      return allow ? { outcome: { outcome: "selected", optionId: allow } } : cancelled
    }

    const kind = typeof toolCall.kind === "string" ? toolCall.kind : "other"
    const subject = describeToolCall(toolCall)
    try {
      await this.host.permission.assert({
        sessionID,
        action: "antigravity",
        resources: [`${kind}:${subject}`],
        save: [`${kind}:*`],
        metadata: { kind, title: toolCall.title, tool: toolCall.name, input: toolCall.rawInput, locations: toolCall.locations },
      })
    } catch (error) {
      this.log("permission rejected", { kind, subject, error: String(error) })
      if (turn?.signal.aborted) return cancelled
      const reject = Bridge.pick(options, ["reject_once", "reject_always"])
      return reject ? { outcome: { outcome: "selected", optionId: reject } } : cancelled
    }
    if (turn?.signal.aborted) return cancelled
    const allow = Bridge.pick(options, ["allow_once", "allow_always"])
    return allow ? { outcome: { outcome: "selected", optionId: allow } } : cancelled
  }

  private async ask(sessionID: string, toolCall: any, options: any[], signal?: AbortSignal): Promise<string | undefined> {
    const question = describeToolCall(toolCall)
    const form = await this.host.session.form.create({
      sessionID,
      title: toolCall.title ?? "Antigravity has a question",
      fields: [
        {
          key: "choice",
          type: "string",
          title: question,
          required: true,
          options: options.map((o) => ({ value: String(o.optionId), label: String(o.name ?? o.optionId) })),
        },
      ],
    })
    const formID = form?.id ?? form?.data?.id
    if (!formID) return undefined
    const answer = await new Promise<Record<string, unknown> | undefined>((resolve) => {
      this.forms.set(formID, resolve)
      signal?.addEventListener("abort", () => resolve(undefined), { once: true })
    })
    this.forms.delete(formID)
    const choice = answer?.choice
    return typeof choice === "string" ? choice : undefined
  }

  private isBridgedCall(toolCall: any): boolean {
    if (!this.toolsEnabled) return false
    if (typeof toolCall?.toolCallId === "string" && this.bridgedCalls.has(toolCall.toolCallId)) return true
    const label = `${toolCall?.name ?? ""} ${toolCall?.title ?? ""}`
    return label.split(/\s+/).some((word) => word.startsWith(MCP_TOOL_PREFIX))
  }

  /** Feeds `form.replied` / `form.cancelled` events from the plugin's event subscription. */
  resolveForm(formID: string, answer: Record<string, unknown> | undefined) {
    this.forms.get(formID)?.(answer)
  }

  isRpcError(error: unknown): error is AcpRpcError {
    return error instanceof AcpRpcError
  }
}

function describeToolCall(toolCall: any): string {
  const parts: string[] = []
  for (const item of toolCall?.content ?? []) {
    if (item?.type === "content" && item.content?.type === "text" && item.content.text) parts.push(item.content.text)
  }
  if (parts.length > 0) return parts.join("\n").slice(0, 500)
  const input = toolCall?.rawInput ?? toolCall?.args
  const command = input?.CommandLine ?? input?.command ?? input?.Command
  if (typeof command === "string") return command
  const location = toolCall?.locations?.[0]?.path
  if (typeof location === "string") return location
  return String(toolCall?.title ?? toolCall?.name ?? "action")
}
