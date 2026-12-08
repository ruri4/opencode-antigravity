import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3FinishReason,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
  LanguageModelV3Usage,
} from "@ai-sdk/provider"
import { type Bridge, MCP_SERVER_NAME, MCP_TOOL_PREFIX, type TurnResult, type TurnSink } from "./bridge.ts"
import { AUXILIARY_REFUSED, NO_NEW_PROMPT_REFUSED, ThinClientPolicyError } from "./policy.ts"

export const PROVIDER_ID = "antigravity"
/** Set by this plugin's `model.request` hook: primary, compaction, title or generate. */
export const KIND_HEADER = "x-opencode-antigravity-kind"
/** Set by OpenCode on every model request. */
export const SESSION_HEADER = "x-opencode-session-id"

const MAX_RESULT_CHARS = 20_000
const MCP_WRAPPER = "call_mcp_tool"
const MCP_INDIRECT = "tool_call"
const WARNING = /^\s*⚠[^\n]*(?:quota|RESOURCE_EXHAUSTED|API error|high traffic|\b429\b|\b503\b)/i
const QUOTA = /quota|RESOURCE_EXHAUSTED|\b429\b/i

function header(headers: Record<string, string | undefined> | undefined, name: string): string | undefined {
  if (!headers) return undefined
  for (const [key, value] of Object.entries(headers)) if (key.toLowerCase() === name) return value
  return undefined
}

function toBase64(data: unknown): string | undefined {
  if (typeof data === "string") return data.startsWith("data:") ? data.slice(data.indexOf(",") + 1) : data
  if (data instanceof Uint8Array) return Buffer.from(data).toString("base64")
  return undefined
}

/**
 * The new prompt: user messages after the last assistant or tool message. Only these are sent to
 * Antigravity; it already has everything before them in its own conversation.
 */
export function extractPrompt(prompt: LanguageModelV3Prompt): { blocks: unknown[]; text: string; hasHistory: boolean } {
  let start = prompt.length
  while (start > 0) {
    const role = prompt[start - 1]!.role
    if (role === "assistant" || role === "tool") break
    start--
  }
  const hasHistory = prompt.slice(0, start).some((m) => m.role === "assistant" || m.role === "tool")
  const blocks: unknown[] = []
  const texts: string[] = []
  for (const message of prompt.slice(start)) {
    if (message.role !== "user") continue
    for (const part of message.content) {
      if (part.type === "text") {
        if (!part.text.trim()) continue
        blocks.push({ type: "text", text: part.text })
        texts.push(part.text)
        continue
      }
      if (part.type !== "file") continue
      const mediaType = part.mediaType ?? "application/octet-stream"
      if (part.data instanceof URL) {
        blocks.push({ type: "resource_link", uri: part.data.href, name: part.filename ?? part.data.pathname, mimeType: mediaType })
        continue
      }
      const base64 = toBase64(part.data)
      if (!base64) continue
      if (mediaType.startsWith("image/")) {
        blocks.push({ type: "image", data: base64, mimeType: mediaType })
      } else if (mediaType.startsWith("text/") || mediaType === "application/json") {
        const text = Buffer.from(base64, "base64").toString("utf8")
        blocks.push({ type: "resource", resource: { uri: `file:///${part.filename ?? "attachment"}`, mimeType: mediaType, text } })
        texts.push(text)
      } else {
        blocks.push({ type: "resource", resource: { uri: `file:///${part.filename ?? "attachment"}`, mimeType: mediaType, blob: base64 } })
      }
    }
  }
  return { blocks, text: texts.join("\n"), hasHistory }
}

/** Turns Antigravity's `session/update` stream into AI SDK stream parts. */
export class TurnEmitter implements TurnSink {
  private block: { type: "text" | "reasoning"; id: string } | undefined
  private counter = 0
  private readonly tools = new Map<string, { name: string; done: boolean }>()
  private produced = false
  private warning: string | undefined
  used: number | undefined

  constructor(
    private readonly enqueue: (part: LanguageModelV3StreamPart) => void,
    private readonly prefix: string,
  ) {}

  update(update: any) {
    switch (update?.sessionUpdate) {
      case "agent_message_chunk":
        return this.content("text", update.content)
      case "agent_thought_chunk":
        return this.content("reasoning", update.content)
      case "tool_call":
      case "tool_call_update":
        return this.tool(update)
      case "usage_update":
        if (typeof update.used === "number") this.used = update.used
        return
      case "plan":
        return this.plan(update.entries)
    }
  }

  private content(type: "text" | "reasoning", content: any) {
    if (content?.type === "image" && typeof content.data === "string") {
      this.closeBlock()
      this.enqueue({ type: "file", mediaType: content.mimeType ?? "image/png", data: content.data })
      return
    }
    const text = content?.type === "text" ? content.text : undefined
    if (typeof text !== "string" || text.length === 0) return
    // agy streams its own retry and quota notices ("⚠ API error (attempt 2) ...", "⚠ Individual
    // quota reached ...") as answer text. Keep them out of the answer.
    if (type === "text" && WARNING.test(text)) {
      this.warning = text.trim()
      return
    }
    if (text.trim()) this.produced = true
    if (this.block?.type !== type) {
      this.closeBlock()
      this.block = { type, id: `${this.prefix}:${this.counter++}` }
      this.enqueue({ type: `${type}-start`, id: this.block.id })
    }
    this.enqueue({ type: `${type}-delta`, id: this.block.id, delta: text })
  }

  private plan(entries: any) {
    if (!Array.isArray(entries) || entries.length === 0) return
    const marks: Record<string, string> = { completed: "[x]", in_progress: "[~]" }
    const text = entries.map((e) => `${marks[e?.status] ?? "[ ]"} ${e?.content ?? ""}`).join("\n")
    this.closeBlock()
    const id = `${this.prefix}:${this.counter++}`
    this.enqueue({ type: "reasoning-start", id })
    this.enqueue({ type: "reasoning-delta", id, delta: `Plan\n${text}` })
    this.enqueue({ type: "reasoning-end", id })
  }

  private closeBlock() {
    if (!this.block) return
    this.enqueue({ type: `${this.block.type}-end`, id: this.block.id })
    this.block = undefined
  }

  private tool(update: any) {
    const id = typeof update.toolCallId === "string" ? update.toolCallId : undefined
    if (!id) return
    let entry = this.tools.get(id)
    if (!entry) {
      const bridged = bridgedCall(update)
      const finished = update.status === "completed" || update.status === "failed"
      // The real tool name is inside the wrapper's input. If that has not arrived yet, wait for it.
      if (!bridged && update.name === MCP_WRAPPER && !finished) return
      this.produced = true
      this.closeBlock()
      const native = toolName(update)
      // Eagerly registered tools arrive as `mcp_opencode_<tool>`; show the tool's own name.
      const name = bridged ? bridged.name : native.startsWith(MCP_TOOL_PREFIX) ? native.slice(MCP_TOOL_PREFIX.length) : native
      entry = { name, done: false }
      this.tools.set(id, entry)
      this.enqueue({
        type: "tool-call",
        toolCallId: id,
        toolName: name,
        input: JSON.stringify(bridged ? bridged.input : toolInput(update)),
        providerExecuted: true,
        dynamic: true,
        providerMetadata: { [PROVIDER_ID]: { title: update.title ?? null, kind: update.kind ?? null } },
      })
    }
    if (entry.done || (update.status !== "completed" && update.status !== "failed")) return
    entry.done = true
    this.enqueue({
      type: "tool-result",
      toolCallId: id,
      toolName: entry.name,
      result: toolOutput(update),
      isError: update.status === "failed",
      dynamic: true,
    })
  }

  /** An error to raise instead of finishing, when the turn produced nothing but an agy quota notice. */
  failure(aborted: boolean): Error | undefined {
    if (aborted || this.produced || !this.warning || !QUOTA.test(this.warning)) return undefined
    return new Error(`Antigravity quota exhausted: ${this.warning.replace(/^⚠\s*/, "")} Run \`agy usage\` for details.`)
  }

  finish(result: TurnResult | undefined, aborted: boolean) {
    this.closeBlock()
    for (const [id, entry] of this.tools) {
      if (entry.done) continue
      entry.done = true
      this.enqueue({
        type: "tool-result",
        toolCallId: id,
        toolName: entry.name,
        result: aborted ? "Stopped." : "Antigravity did not report a result for this tool.",
        isError: aborted,
        dynamic: true,
      })
    }
    this.enqueue({ type: "finish", finishReason: finishReason(result?.stopReason, aborted), usage: usage(result, this.used) })
  }
}

/**
 * Antigravity reaches MCP tools through its own `call_mcp_tool` wrapper (and `tool_call` for tools it
 * has not loaded). Unwrap calls to this plugin's server so OpenCode shows the real tool and input.
 */
function bridgedCall(update: any): { name: string; input: Record<string, unknown> } | undefined {
  const raw = update.rawInput ?? update.args
  if (!raw || typeof raw !== "object" || raw.ServerName !== MCP_SERVER_NAME || typeof raw.ToolName !== "string") return undefined
  let name: string = raw.ToolName
  let args = raw.Arguments
  if (name === MCP_INDIRECT && args && typeof args === "object" && typeof args.tool === "string") {
    name = args.tool
    args = args.input
  }
  const input: Record<string, unknown> = args && typeof args === "object" && !Array.isArray(args) ? { ...args } : {}
  const summary = typeof raw.toolSummary === "string" ? raw.toolSummary : undefined
  if (summary && !("title" in input)) input.title = summary
  return { name: name.replace(/[^a-zA-Z0-9_-]/g, "_"), input }
}

function toolName(update: any): string {
  const raw = typeof update.name === "string" && update.name ? update.name : typeof update.kind === "string" ? update.kind : "tool"
  return raw.replace(/[^a-zA-Z0-9_-]/g, "_")
}

function toolInput(update: any): Record<string, unknown> {
  const input = update.rawInput ?? update.args
  const base = input && typeof input === "object" && !Array.isArray(input) ? { ...input } : input === undefined ? {} : { input }
  // agy adds a one-line `toolSummary` to MCP tool inputs; show it as the title instead.
  const summary = typeof base.toolSummary === "string" ? base.toolSummary : undefined
  delete base.toolSummary
  const title = summary ?? update.title
  if (typeof title === "string" && title && !("title" in base)) base.title = title
  return base
}

function toolOutput(update: any): string {
  const parts: string[] = []
  for (const item of update.content ?? []) {
    if (item?.type === "content" && item.content?.type === "text" && item.content.text) parts.push(item.content.text)
    else if (item?.type === "diff") parts.push(renderDiff(item))
    else if (item?.type === "terminal") parts.push(`[terminal ${item.terminalId}]`)
  }
  // agy often repeats the content text in rawOutput; use rawOutput only when there is no content.
  const raw = update.rawOutput
  if (parts.length === 0 && typeof raw === "string" && raw.trim()) parts.push(raw)
  else if (parts.length === 0 && raw && typeof raw === "object") parts.push(JSON.stringify(raw, null, 2))
  const text = parts.join("\n\n").trim() || update.title || (update.status === "failed" ? "Failed." : "Done.")
  return text.length > MAX_RESULT_CHARS ? text.slice(0, MAX_RESULT_CHARS) + "\n[truncated]" : text
}

function renderDiff(item: any): string {
  const oldLines = typeof item.oldText === "string" ? item.oldText.split("\n") : []
  const newLines = typeof item.newText === "string" ? item.newText.split("\n") : []
  const lines = [`--- ${item.path}`, `+++ ${item.path}`]
  for (const line of oldLines.slice(0, 200)) lines.push(`-${line}`)
  for (const line of newLines.slice(0, 200)) lines.push(`+${line}`)
  if (oldLines.length > 200 || newLines.length > 200) lines.push("[diff truncated]")
  return lines.join("\n")
}

function finishReason(stopReason: string | undefined, aborted: boolean): LanguageModelV3FinishReason {
  if (aborted) return { unified: "other", raw: stopReason ?? "cancelled" }
  switch (stopReason) {
    case "end_turn":
      return { unified: "stop", raw: stopReason }
    case "max_tokens":
    case "max_turn_requests":
      return { unified: "length", raw: stopReason }
    case "refusal":
      return { unified: "content-filter", raw: stopReason }
    default:
      return { unified: "other", raw: stopReason }
  }
}

function usage(result: TurnResult | undefined, used: number | undefined): LanguageModelV3Usage {
  const u = result?.usage ?? {}
  // Report the conversation's current context fill (from usage_update) as input, so OpenCode's
  // context meter matches what Antigravity holds. Antigravity compacts its own context.
  const input = used ?? u.inputTokens
  return {
    inputTokens: { total: input, noCache: input, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: {
      total: u.outputTokens,
      text: u.outputTokens !== undefined && u.thoughtTokens !== undefined ? u.outputTokens - u.thoughtTokens : undefined,
      reasoning: u.thoughtTokens,
    },
  }
}

export class AntigravityLanguageModel implements LanguageModelV3 {
  readonly specificationVersion = "v3"
  readonly provider = PROVIDER_ID
  readonly supportedUrls = {}

  constructor(
    readonly modelId: string,
    private readonly getBridge: (sessionID?: string) => Bridge,
  ) {}

  async doGenerate(): Promise<never> {
    throw new Error("Antigravity models only support streaming")
  }

  async doStream(options: LanguageModelV3CallOptions) {
    const kind = header(options.headers, KIND_HEADER) ?? "primary"
    if (kind !== "primary") throw new ThinClientPolicyError(AUXILIARY_REFUSED)
    const sessionID = header(options.headers, SESSION_HEADER)
    if (!sessionID) throw new ThinClientPolicyError(AUXILIARY_REFUSED)
    const bridge = this.getBridge(sessionID)

    const { blocks, hasHistory } = extractPrompt(options.prompt)
    if (blocks.length === 0) throw new ThinClientPolicyError(NO_NEW_PROMPT_REFUSED)

    const providerOptions = (options.providerOptions?.[PROVIDER_ID] ?? {}) as Record<string, unknown>
    const thoughtLevel = typeof providerOptions.thoughtLevel === "string" ? providerOptions.thoughtLevel : undefined

    const abort = new AbortController()
    const signal = options.abortSignal ? AbortSignal.any([abort.signal, options.abortSignal]) : abort.signal
    let closed = false
    let run: Promise<void> | undefined

    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        const enqueue = (part: LanguageModelV3StreamPart) => {
          if (!closed) controller.enqueue(part)
        }
        enqueue({ type: "stream-start", warnings: [] })
        const emitter = new TurnEmitter(enqueue, `agy-${Date.now().toString(36)}`)
        run = bridge
          .runTurn({ sessionID, model: this.modelId, thoughtLevel, prompt: blocks, hasHistory, sink: emitter, signal })
          .then(
            (result) => {
              const failure = emitter.failure(signal.aborted)
              if (failure) {
                if (!closed) {
                  closed = true
                  controller.error(failure)
                }
                return
              }
              emitter.finish(result, signal.aborted)
              if (!closed) {
                closed = true
                controller.close()
              }
            },
            (error) => {
              if (closed) return
              if (signal.aborted) {
                emitter.finish(undefined, true)
                closed = true
                controller.close()
                return
              }
              closed = true
              controller.error(error)
            },
          )
      },
      cancel: () => {
        closed = true
        abort.abort()
        return run
      },
    })
    return { stream }
  }
}
