import {
  type ActiveTurn,
  type BridgeHost,
  type LiveSession,
  MCP_TOOL_PREFIX,
  describeToolCall,
  optionFor,
} from "./types.ts"

/** Everything the inbound ACP handlers need from the bridge. */
export interface InboundContext {
  host: BridgeHost
  findLive: (agySessionId: string) => LiveSession | undefined
  agyToSession: Map<string, string>
  turns: Map<string, ActiveTurn>
  forms: Map<string, (answer: Record<string, unknown> | undefined) => void>
  titles: Map<string, { agy?: string; ours?: string }>
  bridgedCalls: Set<string>
  /** Whether OpenCode tools are offered to Antigravity (needed to recognise bridged calls). */
  toolsEnabled: boolean
  log: (message: string, extra?: Record<string, unknown>) => void
  onContextSize?: (model: string, size: number) => void
  onAdoptTitle?: (sessionID: string, title: string) => void
}

/** Antigravity's answers to its own permission and form requests. */
export class BridgeInbound {
  constructor(private readonly ctx: InboundContext) {}

  handleNotification(method: string, params: any) {
    const { agyToSession, turns, bridgedCalls, log } = this.ctx
    if (method !== "session/update" || !params?.sessionId) return
    const update = params.update
    const sessionID = agyToSession.get(params.sessionId)
    if (update?.sessionUpdate === "tool_call" && typeof update.name === "string" && update.name.startsWith(MCP_TOOL_PREFIX)) {
      bridgedCalls.add(update.toolCallId)
    }
    if (update?.sessionUpdate === "session_info_update" && sessionID && typeof update.title === "string" && update.title) {
      void this.adoptAgyTitle(sessionID, update.title)
    }
    if (update?.sessionUpdate === "usage_update" && typeof update.size === "number") {
      const session = this.ctx.findLive(params.sessionId)
      const model = session && optionFor(session, "model")?.currentValue
      if (typeof model === "string") this.ctx.onContextSize?.(model, update.size)
    }
    const turn = turns.get(params.sessionId)
    if (turn) turn.sink.update(update)
    else if (update?.sessionUpdate && !/^(available_commands|usage|session_info|config_option)_update$/.test(update.sessionUpdate)) {
      // Antigravity works on its own between turns (background tasks, timers, subagents).
      // Those updates are not shown yet; the next turn continues the same conversation.
      log("update outside a turn", { sessionUpdate: update.sessionUpdate })
    }
  }

  async handleRequest(method: string, params: any): Promise<unknown> {
    if (method === "session/request_permission") return this.handlePermission(params)
    throw Object.assign(new Error(`${method} is not supported by this client`), { code: -32601 })
  }

  async handlePermission(params: any) {
    const { agyToSession, turns, bridgedCalls, host, log } = this.ctx
    const cancelled = { outcome: { outcome: "cancelled" } }
    const sessionID = agyToSession.get(params?.sessionId)
    const options: any[] = Array.isArray(params?.options) ? params.options : []
    if (!sessionID || options.length === 0) return cancelled
    const turn = turns.get(params.sessionId)
    const toolCall = params.toolCall ?? {}

    // Antigravity asks the user a question through permission requests with interaction_* ids.
    if (typeof toolCall.toolCallId === "string" && toolCall.toolCallId.startsWith("interaction_")) {
      const optionId = await this.ask(sessionID, toolCall, options, turn?.signal)
      return optionId ? { outcome: { outcome: "selected", optionId } } : cancelled
    }

    // OpenCode's own tools enforce OpenCode's permission rules when they run; don't ask twice.
    if (this.isBridgedCall(toolCall)) {
      bridgedCalls.delete(toolCall.toolCallId)
      const allow = pickOption(options, ["allow_once", "allow_always"])
      return allow ? { outcome: { outcome: "selected", optionId: allow } } : cancelled
    }

    const kind = typeof toolCall.kind === "string" ? toolCall.kind : "other"
    const subject = describeToolCall(toolCall)
    try {
      await host.permission.assert({
        sessionID,
        action: "antigravity",
        resources: [`${kind}:${subject}`],
        save: [`${kind}:*`],
        metadata: { kind, title: toolCall.title, tool: toolCall.name, input: toolCall.rawInput, locations: toolCall.locations },
      })
    } catch (error) {
      log("permission rejected", { kind, subject, error: String(error) })
      if (turn?.signal.aborted) return cancelled
      const reject = pickOption(options, ["reject_once", "reject_always"])
      return reject ? { outcome: { outcome: "selected", optionId: reject } } : cancelled
    }
    if (turn?.signal.aborted) return cancelled
    const allow = pickOption(options, ["allow_once", "allow_always"])
    return allow ? { outcome: { outcome: "selected", optionId: allow } } : cancelled
  }

  private async ask(sessionID: string, toolCall: any, options: any[], signal?: AbortSignal): Promise<string | undefined> {
    const { host, forms } = this.ctx
    const question = describeToolCall(toolCall)
    const form = await host.session.form.create({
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
    // The user may have cancelled while the form was being created.
    if (signal?.aborted) return undefined
    const answer = await new Promise<Record<string, unknown> | undefined>((resolve) => {
      const settle = (value: Record<string, unknown> | undefined) => {
        signal?.removeEventListener("abort", onAbort)
        forms.delete(formID)
        resolve(value)
      }
      const onAbort = () => settle(undefined)
      forms.set(formID, settle)
      signal?.addEventListener("abort", onAbort, { once: true })
    })
    const choice = answer?.choice
    return typeof choice === "string" ? choice : undefined
  }

  private isBridgedCall(toolCall: any): boolean {
    const { bridgedCalls } = this.ctx
    if (!this.ctx.toolsEnabled) return false
    if (typeof toolCall?.toolCallId === "string" && bridgedCalls.has(toolCall.toolCallId)) return true
    const label = `${toolCall?.name ?? ""} ${toolCall?.title ?? ""}`
    return label.split(/\s+/).some((word) => word.startsWith(MCP_TOOL_PREFIX))
  }

  /** Title for OpenCode's title request: Antigravity's own title when known, else the prompt's first line. */
  titleFor(sessionID: string, promptText: string): string {
    const entry = this.ctx.titles.get(sessionID) ?? {}
    if (entry.agy) return entry.agy
    const firstLine = promptText.split("\n").map((l) => l.trim()).find(Boolean) ?? "Antigravity"
    const title = firstLine.length > 60 ? firstLine.slice(0, 57).trimEnd() + "..." : firstLine
    entry.ours = title
    this.ctx.titles.set(sessionID, entry)
    return title
  }

  /** Remember Antigravity's own title, and replace this plugin's placeholder with it. */
  async adoptAgyTitle(sessionID: string, title: string) {
    const { host, titles, log } = this.ctx
    const entry = titles.get(sessionID) ?? {}
    entry.agy = title
    titles.set(sessionID, entry)
    this.ctx.onAdoptTitle?.(sessionID, title)
    if (!entry.ours) return
    try {
      const result = await host.session.get({ sessionID })
      const info = result?.data ?? result
      // Only replace the placeholder title this plugin set, never one the user chose.
      if (info?.title === entry.ours) {
        await host.session.update({ sessionID, title })
        entry.ours = title
      }
    } catch (error) {
      log("could not update session title", { sessionID, error: String(error) })
    }
  }

  /** Feeds `form.replied` / `form.cancelled` events from the plugin's event subscription. */
  resolveForm(formID: string, answer: Record<string, unknown> | undefined) {
    this.ctx.forms.get(formID)?.(answer)
  }
}

function pickOption(options: any[], kinds: string[]): string | undefined {
  for (const kind of kinds) {
    const match = options.find((o) => o?.kind === kind)
    if (match) return match.optionId
  }
  return undefined
}
