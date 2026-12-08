import type { AgentSpec } from "../agents.ts"
import type { McpCallResult, McpTool } from "../mcp.ts"
import type { ToolFilter } from "../tools.ts"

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
  /** Where generated Antigravity agent files live. Defaults to `~/.gemini/config/agents`. */
  agentsDir?: string
}

/** Runs OpenCode tools on Antigravity's behalf. */
export interface ToolHost {
  /** Every exposed tool with its full schema, before the discovery helpers are added. */
  catalog?(): Promise<McpTool[]>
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
  /** OpenCode's agents, when the host exposes them: one Antigravity front per agent. */
  agent?: { get(input: { agentID: string }): Promise<{ data?: AgentSpec } | AgentSpec | undefined> }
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

export interface SessionRecord {
  agySessionId: string
  cwd: string
  /** The OpenCode agent this session was created under. */
  agent?: string
}

export interface LiveSession {
  agySessionId: string
  sessionID: string
  configOptions: any[]
}

export interface ActiveTurn {
  sessionID: string
  sink: TurnSink
  signal: AbortSignal
}

export const storageKey = (sessionID: string) => `session/${sessionID}`

/** A config option by category, falling back to its id. */
export function optionFor(live: LiveSession, id: string): any {
  return live.configOptions.find((o) => o?.category === id) ?? live.configOptions.find((o) => o?.id === id)
}

export function describeToolCall(toolCall: any): string {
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
