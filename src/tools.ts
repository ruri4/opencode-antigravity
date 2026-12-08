import { Schema } from "effect"
import type { McpCallResult, McpContent, McpTool } from "./mcp.ts"

/**
 * Runs OpenCode's registered tools for Antigravity. Antigravity's own agent loop decides when to
 * call them (they reach it as an MCP server); this module looks the tool up in OpenCode, decodes the
 * input with the tool's schema and runs its executor in the OpenCode session. Built-in executors
 * enforce OpenCode's permission rules themselves.
 */

export interface ToolFilter {
  /** Tool IDs or `*` patterns to expose. Default: all. */
  include?: string[]
  /** Tool IDs or `*` patterns to hide. */
  exclude?: string[]
  /**
   * Characters of tool declarations to send to Antigravity directly. Antigravity keeps only the
   * smallest MCP tools up to a total budget and silently drops the rest, so the plugin declares the
   * smallest tools up to this budget itself; every other tool stays reachable through
   * `tool_search` and `tool_call`. Default 30000.
   */
  directBudget?: number
  /**
   * Register the declared tools in Antigravity's own tool declarations (as `mcp_opencode_<tool>`)
   * instead of letting it load them lazily through `call_mcp_tool`. Antigravity only allows that for
   * servers defined in `mcp_config.json`, so the plugin keeps a fixed-port server entry there and
   * removes it again when OpenCode stops. Default false.
   */
  eager?: boolean
  /** Port of the eager server, on 127.0.0.1. Default 47821. */
  port?: number
  /** Antigravity's MCP config file. Default `~/.gemini/config/mcp_config.json`. */
  mcpConfigPath?: string
}

/** Always-declared helpers that reach tools Antigravity did not get directly. */
export const SEARCH_TOOL = "tool_search"
export const CALL_TOOL = "tool_call"

/** The text appended to Antigravity's system prompt so it knows where its tools come from. */
export function toolInstructions(server: string, names: string[], eager = false): string {
  const list = names.map((n) => `\`${n}\``).join(", ")
  const intro = [
    "# OpenCode tools",
    "",
    `Your tools come from the MCP server \`${server}\`: ${list}. They run inside OpenCode under its permission rules, so a call can be denied or can wait for the operator's approval.`,
    "",
  ]
  if (eager) {
    return [
      ...intro,
      `Call each tool directly by its declared name, \`mcp_${server}_<tool>\`, with that tool's own arguments. Other OpenCode tools are reachable through \`call_mcp_tool\` with \`ServerName: "${server}"\`, \`ToolName\` and \`Arguments\`; read their schema first with \`${SEARCH_TOOL}\` and \`{"names": ["<tool>"]}\`.`,
    ].join("\n")
  }
  return [
    ...intro,
    `Call a tool with \`call_mcp_tool\`, passing \`ServerName: "${server}"\`, \`ToolName\` (the tool itself, for example \`${names[0] ?? "shell"}\`) and \`Arguments\` (that tool's own arguments). To read a tool's schema first, call \`${SEARCH_TOOL}\` with \`{"names": ["<tool>"]}\`. \`${CALL_TOOL}\` is only a fallback and takes \`{"tool": "<tool>", "input": {...}}\`; never call it or \`${SEARCH_TOOL}\` with empty arguments.`,
  ].join("\n")
}

const DEFAULT_BUDGET = 30_000
const DESCRIPTION_CAP = 600
const PROPERTY_DESCRIPTION_CAP = 200
const SAFE_BOUNDS = new Set([Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER])

interface ToolInfo {
  id: string
  name: string
  description: string
  input: unknown
  execute: (input: unknown, context: any) => Promise<{ output?: unknown; content?: unknown; metadata?: unknown }>
}

export interface ToolHostContext {
  tool: { list(): Promise<readonly any[]> }
  session: { context(input: { sessionID: string }): Promise<any> }
}

const MAX_TEXT = 100_000

function pattern(glob: string): RegExp {
  return new RegExp("^" + glob.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$")
}

function isEffectSchema(input: unknown): boolean {
  return typeof input === "function" || (typeof input === "object" && input !== null && "ast" in input)
}

/** JSON Schema for a tool input: plain JSON schemas pass through, Effect schemas are converted. */
export function toJsonSchema(input: unknown): Record<string, unknown> {
  let schema: Record<string, unknown>
  if (isEffectSchema(input)) {
    const doc = Schema.toJsonSchemaDocument(input as any) as { schema: Record<string, unknown>; definitions?: Record<string, unknown> }
    schema = { ...doc.schema }
    if (doc.definitions && Object.keys(doc.definitions).length > 0) schema.$defs = doc.definitions
  } else if (input && typeof input === "object") {
    schema = { ...(input as Record<string, unknown>) }
  } else {
    schema = {}
  }
  delete schema.$schema
  if (schema.type !== "object") return { type: "object", properties: {}, additionalProperties: true }
  schema.properties ??= {}
  return schema
}

function cap(text: string, max: number): string {
  return text.length > max ? text.slice(0, max - 1).trimEnd() + "…" : text
}

/** Drops schema boilerplate and long property descriptions to keep declarations small. */
export function compactSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(compactSchema)
  if (!value || typeof value !== "object") return value
  const out: Record<string, unknown> = {}
  for (const [key, v] of Object.entries(value)) {
    if ((key === "minimum" || key === "maximum" || key === "exclusiveMinimum" || key === "exclusiveMaximum") && SAFE_BOUNDS.has(v as number)) continue
    if (key === "additionalProperties" && v === true) continue
    out[key] = key === "description" && typeof v === "string" ? cap(v, PROPERTY_DESCRIPTION_CAP) : compactSchema(v)
  }
  return out
}

const size = (tool: McpTool) => JSON.stringify(tool).length

export class ToolRunner {
  private readonly include: RegExp[]
  private readonly exclude: RegExp[]
  private readonly budget: number

  constructor(
    private readonly ctx: ToolHostContext,
    filter: ToolFilter = {},
    private readonly log: (message: string, extra?: Record<string, unknown>) => void = () => {},
  ) {
    this.include = (filter.include ?? ["*"]).map(pattern)
    this.exclude = (filter.exclude ?? []).map(pattern)
    this.budget = filter.directBudget ?? DEFAULT_BUDGET
  }

  private exposed(id: string): boolean {
    return this.include.some((r) => r.test(id)) && !this.exclude.some((r) => r.test(id))
  }

  private async tools(): Promise<ToolInfo[]> {
    const all = (await this.ctx.tool.list()) as ToolInfo[]
    return all.filter((t) => typeof t?.id === "string" && /^[a-zA-Z0-9_-]+$/.test(t.id) && typeof t.execute === "function" && this.exposed(t.id))
  }

  /** Every exposed tool with its full description and schema. */
  async catalog(): Promise<McpTool[]> {
    const result: McpTool[] = []
    for (const tool of await this.tools()) {
      if (tool.id === SEARCH_TOOL || tool.id === CALL_TOOL) continue
      try {
        result.push({ name: tool.id, description: String(tool.description ?? tool.id), inputSchema: toJsonSchema(tool.input) })
      } catch (error) {
        this.log("skipping tool without a usable schema", { tool: tool.id, error: String(error) })
      }
    }
    return result
  }

  /** What Antigravity sees: the two helpers, then compact declarations of the smallest tools up to the budget. */
  async list(): Promise<McpTool[]> {
    const compact = (await this.catalog())
      .map((t) => ({ name: t.name, description: cap(t.description, DESCRIPTION_CAP), inputSchema: compactSchema(t.inputSchema) as Record<string, unknown> }))
      .sort((a, b) => size(a) - size(b))
    const direct: McpTool[] = []
    const rest: string[] = []
    let used = 0
    for (const tool of compact) {
      if (used + size(tool) <= this.budget) {
        direct.push(tool)
        used += size(tool)
      } else rest.push(tool.name)
    }
    const helpers: McpTool[] = [
      {
        name: SEARCH_TOOL,
        description:
          "Find OpenCode tools and read their full descriptions and input schemas. Search by words or exact names. " +
          (rest.length > 0 ? `Tools only reachable through ${CALL_TOOL}: ${rest.join(", ")}.` : "All tools are also declared directly."),
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Words to match against tool names and descriptions. Omit to list every tool." },
            names: { type: "array", items: { type: "string" }, description: "Exact tool names to describe in full." },
          },
        },
      },
      {
        name: CALL_TOOL,
        description: `Call any OpenCode tool by name, including tools not declared directly. Check the input schema with ${SEARCH_TOOL} first.`,
        inputSchema: {
          type: "object",
          properties: {
            tool: { type: "string", description: "Tool name, for example shell or paper_write_html." },
            input: { type: "object", description: "Input for the tool, matching its schema." },
          },
          required: ["tool"],
        },
      },
    ]
    return [...helpers, ...direct]
  }

  private async search(args: Record<string, unknown>): Promise<McpCallResult> {
    const catalog = await this.catalog()
    const names = Array.isArray(args.names) ? args.names.filter((n): n is string => typeof n === "string") : []
    const words = typeof args.query === "string" ? args.query.toLowerCase().split(/\s+/).filter(Boolean) : []
    if (names.length > 0) {
      const found = catalog.filter((t) => names.includes(t.name))
      const missing = names.filter((n) => !found.some((t) => t.name === n))
      const text = found.map((t) => `## ${t.name}\n${t.description}\n\nInput schema:\n${JSON.stringify(t.inputSchema)}`).join("\n\n")
      return { content: [{ type: "text", text: clip(text + (missing.length ? `\n\nUnknown tools: ${missing.join(", ")}` : "")) }] }
    }
    const matches = words.length === 0 ? catalog : catalog.filter((t) => words.every((w) => `${t.name} ${t.description}`.toLowerCase().includes(w)))
    if (matches.length === 0) return { content: [{ type: "text", text: "No matching tools." }] }
    const detailed = words.length > 0 && matches.length <= 5
    const text = matches
      .map((t) => (detailed ? `## ${t.name}\n${t.description}\n\nInput schema:\n${JSON.stringify(t.inputSchema)}` : `- ${t.name}: ${cap(t.description.split("\n")[0]!, 160)}`))
      .join(detailed ? "\n\n" : "\n")
    return { content: [{ type: "text", text: clip(detailed ? text : `${text}\n\nPass names to ${SEARCH_TOOL} for full schemas.`) }] }
  }

  async call(sessionID: string, agent: string, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<McpCallResult> {
    if (name === SEARCH_TOOL) return this.search(args)
    if (name === CALL_TOOL) {
      const target = args.tool
      if (typeof target !== "string" || target === CALL_TOOL || target === SEARCH_TOOL) return failure(`${CALL_TOOL} needs the name of an OpenCode tool. Expected arguments: {"tool": "<tool name>", "input": {<that tool's own arguments>}}. You can also call the tool directly with ToolName and Arguments.`)
      const input = args.input && typeof args.input === "object" && !Array.isArray(args.input) ? (args.input as Record<string, unknown>) : {}
      return this.call(sessionID, agent, target, input, signal)
    }
    const tool = (await this.tools()).find((t) => t.id === name)
    if (!tool) return failure(`Unknown OpenCode tool: ${name}`)

    let input: unknown = args
    if (isEffectSchema(tool.input)) {
      try {
        input = Schema.decodeUnknownSync(tool.input as any)(args)
      } catch (error) {
        return failure(`Invalid input for ${name}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    const current = await this.currentMessage(sessionID)
    if (!current) return failure("The OpenCode session has no messages yet.")
    const messageID = current.id
    // The session's own agent decides which permission rules apply. The agent recorded from the
    // context hook is only a fallback, because it defaults to "build" when the hook has not run.
    agent = current.agent ?? agent
    const callID = `call_agy_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
    try {
      const result = await tool.execute(input, {
        sessionID,
        agent,
        messageID,
        id: callID,
        signal,
        progress: async () => {},
      })
      return { content: toContent(result) }
    } catch (error) {
      // OpenCode wraps some failures (shell: "Unable to execute command") and keeps the real
      // reason, such as "Permission denied: shell", in `error`.
      const inner = (error as { error?: { message?: unknown } })?.error?.message
      const message = typeof inner === "string" && inner ? inner : ((error as { message?: string })?.message ?? String(error))
      return failure(message)
    }
  }

  /** The latest message of the session and the agent it ran under. */
  private async currentMessage(sessionID: string): Promise<{ id: string; agent?: string } | undefined> {
    const response = await this.ctx.session.context({ sessionID })
    const messages = (response?.data ?? response) as any[]
    if (!Array.isArray(messages)) return undefined
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]
      if (typeof message?.id !== "string") continue
      const agent = message.agent ?? message.metadata?.agent
      return { id: message.id, agent: typeof agent === "string" ? agent : undefined }
    }
    return undefined
  }
}

function failure(text: string): McpCallResult {
  return { content: [{ type: "text", text }], isError: true }
}

function clip(text: string): string {
  return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) + "\n[truncated]" : text
}

function toContent(result: { output?: unknown; content?: unknown } | undefined): McpContent[] {
  const content = result?.content
  if (typeof content === "string" && content) return [{ type: "text", text: clip(content) }]
  if (Array.isArray(content) && content.length > 0) {
    const parts: McpContent[] = []
    for (const item of content as any[]) {
      if (item?.type === "text" && typeof item.text === "string") parts.push({ type: "text", text: clip(item.text) })
      else if (item?.type === "file" || item?.type === "image") {
        const mime = item.mime ?? item.mediaType ?? item.mimeType ?? "application/octet-stream"
        const data = typeof item.data === "string" ? item.data.replace(/^data:[^,]*,/, "") : undefined
        if (data && String(mime).startsWith("image/")) parts.push({ type: "image", data, mimeType: mime })
        else parts.push({ type: "text", text: `[${mime}${item.filename ? ` ${item.filename}` : ""}${item.uri ? ` ${item.uri}` : ""}]` })
      }
    }
    if (parts.length > 0) return parts
  }
  const output = result?.output
  if (output === undefined) return [{ type: "text", text: "Done." }]
  return [{ type: "text", text: clip(typeof output === "string" ? output : JSON.stringify(output, null, 2)) }]
}
