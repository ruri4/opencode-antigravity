import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Schema } from "effect"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { Bridge, type BridgeHost } from "../src/bridge.ts"
import { AntigravityLanguageModel, KIND_HEADER, SESSION_HEADER } from "../src/model.ts"
import { CALL_TOOL, SEARCH_TOOL, ToolRunner, compactSchema, toJsonSchema } from "../src/tools.ts"

const MOCK = path.join(import.meta.dir, "mock-agy")

function fakeCtx() {
  const calls: any[] = []
  const tools = [
    {
      id: "read",
      name: "read",
      description: "Read a file",
      input: Schema.Struct({ path: Schema.String, limit: Schema.optional(Schema.Number) }),
      execute: async (input: any, context: any) => {
        calls.push({ tool: "read", input, context })
        return { output: { content: "x" }, content: `contents of ${input.path}` }
      },
    },
    {
      id: "paper_get_screenshot",
      name: "get_screenshot",
      description: "Screenshot",
      input: { $schema: "http://json-schema.org/draft-07/schema#", type: "object", properties: { nodeId: { type: "string" } }, required: ["nodeId"] },
      execute: async (input: any) => {
        calls.push({ tool: "paper_get_screenshot", input })
        return { content: [{ type: "text", text: "shot" }, { type: "file", mime: "image/png", data: "iVBORw0KGgo=" }] }
      },
    },
    {
      id: "shell",
      name: "shell",
      description: "Run a command",
      input: Schema.Struct({ command: Schema.String }),
      execute: async () => {
        throw new Error("Unable to execute command: rm -rf /")
      },
    },
  ]
  const ctx = {
    tool: { list: async () => tools },
    session: { context: async () => ({ data: [{ id: "msg_user_1", type: "user" }] }) },
  }
  return { ctx, calls }
}

describe("ToolRunner", () => {
  test("catalogs every tool with a JSON schema", async () => {
    const { ctx } = fakeCtx()
    const tools = await new ToolRunner(ctx).catalog()
    expect(tools.map((t) => t.name)).toEqual(["read", "paper_get_screenshot", "shell"])
    const read = tools[0]!.inputSchema as any
    expect(read.type).toBe("object")
    expect(read.properties.path.type).toBe("string")
    expect(read.required).toEqual(["path"])
    expect(tools[1]!.inputSchema.$schema).toBeUndefined()
  })

  test("declares the helpers first, then the smallest tools that fit the budget", async () => {
    const { ctx } = fakeCtx()
    const all = await new ToolRunner(ctx).list()
    expect(all.map((t) => t.name)).toEqual([SEARCH_TOOL, CALL_TOOL, "shell", "paper_get_screenshot", "read"])
    const sizes = Object.fromEntries((await new ToolRunner(ctx).list()).map((t) => [t.name, JSON.stringify(t).length]))
    const budget = sizes.shell! + sizes.paper_get_screenshot!
    const limited = await new ToolRunner(ctx, { directBudget: budget }).list()
    expect(limited.map((t) => t.name)).toEqual([SEARCH_TOOL, CALL_TOOL, "shell", "paper_get_screenshot"])
    expect(limited[0]!.description).toContain("only reachable through tool_call: read")
  })

  test("include and exclude filter by tool ID", async () => {
    const { ctx } = fakeCtx()
    const only = await new ToolRunner(ctx, { include: ["paper_*", "shell"], exclude: ["shell"] }).catalog()
    expect(only.map((t) => t.name)).toEqual(["paper_get_screenshot"])
  })

  test("compactSchema drops boilerplate and caps property descriptions", () => {
    const compact = compactSchema({
      type: "object",
      additionalProperties: true,
      properties: { n: { type: "integer", minimum: -9007199254740991, maximum: 9007199254740991, description: "x".repeat(500) }, m: { type: "integer", minimum: 1 } },
    }) as any
    expect(compact.additionalProperties).toBeUndefined()
    expect(compact.properties.n.minimum).toBeUndefined()
    expect(compact.properties.n.maximum).toBeUndefined()
    expect(compact.properties.n.description.length).toBe(200)
    expect(compact.properties.m.minimum).toBe(1)
  })

  test("tool_search describes tools in full and tool_call runs any tool", async () => {
    const { ctx, calls } = fakeCtx()
    const runner = new ToolRunner(ctx, { directBudget: 0 })
    const signal = new AbortController().signal
    const found = await runner.call("ses_1", "build", SEARCH_TOOL, { names: ["read", "nope"] }, signal)
    expect(found.content[0]).toMatchObject({ type: "text" })
    const text = (found.content[0] as any).text
    expect(text).toContain("## read")
    expect(text).toContain('"path"')
    expect(text).toContain("Unknown tools: nope")
    const listed = (await runner.call("ses_1", "build", SEARCH_TOOL, {}, signal)).content[0] as any
    expect(listed.text).toContain("- shell: Run a command")
    const called = await runner.call("ses_1", "build", CALL_TOOL, { tool: "read", input: { path: "b.md" } }, signal)
    expect(called).toEqual({ content: [{ type: "text", text: "contents of b.md" }] })
    expect(calls.at(-1).input).toEqual({ path: "b.md" })
    expect((await runner.call("ses_1", "build", CALL_TOOL, { tool: CALL_TOOL }, signal)).isError).toBe(true)
  })

  test("decodes input and runs the tool in the OpenCode session", async () => {
    const { ctx, calls } = fakeCtx()
    const result = await new ToolRunner(ctx).call("ses_1", "build", "read", { path: "a.txt" }, new AbortController().signal)
    expect(result).toEqual({ content: [{ type: "text", text: "contents of a.txt" }] })
    expect(calls[0].input).toEqual({ path: "a.txt" })
    expect(calls[0].context).toMatchObject({ sessionID: "ses_1", agent: "build", messageID: "msg_user_1" })
    expect(calls[0].context.id).toStartWith("call_agy_")
  })

  test("invalid input and tool errors come back as MCP errors", async () => {
    const { ctx, calls } = fakeCtx()
    const runner = new ToolRunner(ctx)
    const bad = await runner.call("ses_1", "build", "read", { limit: 3 }, new AbortController().signal)
    expect(bad.isError).toBe(true)
    expect(bad.content[0]).toMatchObject({ type: "text" })
    expect(calls).toHaveLength(0)
    const denied = await runner.call("ses_1", "build", "shell", { command: "rm -rf /" }, new AbortController().signal)
    expect(denied).toEqual({ content: [{ type: "text", text: "Unable to execute command: rm -rf /" }], isError: true })
    const unknown = await runner.call("ses_1", "build", "nope", {}, new AbortController().signal)
    expect(unknown.isError).toBe(true)
  })

  test("images in tool results become MCP image content", async () => {
    const { ctx } = fakeCtx()
    const result = await new ToolRunner(ctx).call("ses_1", "build", "paper_get_screenshot", { nodeId: "n1" }, new AbortController().signal)
    expect(result.content).toEqual([
      { type: "text", text: "shot" },
      { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
    ])
  })

  test("toJsonSchema keeps Effect definitions as $defs", () => {
    const Id = Schema.String.annotate({ identifier: "NodeID" })
    const schema = toJsonSchema(Schema.Struct({ a: Id, b: Id }))
    expect(JSON.stringify(schema)).not.toContain('"definitions"')
    if (JSON.stringify(schema).includes("$ref")) expect(schema.$defs).toBeDefined()
  })
})

describe("bridged tools through agy", () => {
  let dir: string
  let logFile: string
  let bridge: Bridge | undefined

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "agy-tools-"))
    logFile = path.join(dir, "requests.jsonl")
    writeFileSync(logFile, "")
    process.env.MOCK_AGY_LOG = logFile
  })
  afterEach(() => {
    bridge?.dispose()
    bridge = undefined
    rmSync(dir, { recursive: true, force: true })
  })

  const requests = () => readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))

  function host() {
    const asserts: any[] = []
    const store = new Map<string, unknown>()
    const h: BridgeHost = {
      storage: { get: async (k) => store.get(k), set: async (k, v) => void store.set(k, v), remove: async (k) => void store.delete(k) },
      session: { get: async () => ({ location: { directory: "/work" } }), update: async () => {}, form: { create: async () => ({ id: "f" }) } },
      permission: { assert: async (input) => void asserts.push(input) },
      location: { directory: "/work" },
    }
    return { h, asserts }
  }

  async function run(model: AntigravityLanguageModel, text: string) {
    const { stream } = await model.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text }] }],
      headers: { [SESSION_HEADER]: "ses_1", [KIND_HEADER]: "primary" },
    } as any)
    const parts: LanguageModelV3StreamPart[] = []
    const reader = stream.getReader()
    while (true) {
      const { done, value } = await reader.read()
      if (done) return parts
      parts.push(value)
    }
  }

  test("agy gets an MCP server with OpenCode's tools and calls them", async () => {
    const { ctx, calls } = fakeCtx()
    const runner = new ToolRunner(ctx)
    const { h, asserts } = host()
    bridge = new Bridge(h, { agyBin: MOCK, opencodeTools: true }, () => {}, runner)
    bridge.setAgent("ses_1", "plan")
    const model = new AntigravityLanguageModel("gemini-4-neon", () => bridge!)
    const parts = await run(model, 'TOOLS read ARGS {"path":"notes.md"}')

    const sent = requests()
    expect(sent.find((r) => r.argv).argv).toEqual(["acp", "--process-per-session"])
    const server = sent.find((r) => r.method === "session/new").params.mcpServers[0]
    expect(server).toMatchObject({ type: "http", name: "opencode" })
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/[a-f0-9]+$/)
    expect(server.headers[0].value).toStartWith("Bearer ")
    expect(sent.find((r) => r.mcpTools).mcpTools.map((t: any) => t.name)).toEqual([SEARCH_TOOL, CALL_TOOL, "shell", "paper_get_screenshot", "read"])
    // agy's own prompt for the bridged tool is approved; OpenCode's rules apply inside the tool.
    expect(sent.find((r) => r.mcpPermission).mcpPermission).toEqual({ outcome: { outcome: "selected", optionId: "allow" } })
    expect(asserts).toHaveLength(0)
    expect(calls[0]).toMatchObject({ tool: "read", input: { path: "notes.md" }, context: { sessionID: "ses_1", agent: "plan" } })

    const call = parts.find((p) => p.type === "tool-call") as any
    expect(call.toolName).toBe("mcp_opencode_read")
    expect(JSON.parse(call.input)).toEqual({ path: "notes.md", title: "Bridged call" })
    const text = parts.filter((p) => p.type === "text-delta").map((p: any) => p.delta).join("")
    expect(text).toBe("tool said: contents of notes.md")
  })

  test("without opencodeTools agy gets no MCP server and no per-session workers", async () => {
    const { h } = host()
    bridge = new Bridge(h, { agyBin: MOCK }, () => {}, new ToolRunner(fakeCtx().ctx))
    const model = new AntigravityLanguageModel("gemini-4-neon", () => bridge!)
    const parts = await run(model, "TOOLS read")
    const sent = requests()
    expect(sent.find((r) => r.argv).argv).toEqual(["acp"])
    expect(sent.find((r) => r.method === "session/new").params.mcpServers).toEqual([])
    expect(parts.filter((p) => p.type === "text-delta").map((p: any) => p.delta).join("")).toBe("no tools")
  })

  test("the MCP endpoint rejects requests without the session token", async () => {
    const { ctx } = fakeCtx()
    const { h } = host()
    bridge = new Bridge(h, { agyBin: MOCK, opencodeTools: true }, () => {}, new ToolRunner(ctx))
    const model = new AntigravityLanguageModel("gemini-4-neon", () => bridge!)
    await run(model, 'TOOLS read ARGS {"path":"x"}')
    const url = requests().find((r) => r.method === "session/new").params.mcpServers[0].url
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    expect((await fetch(url, { method: "POST", body, headers: { "Content-Type": "application/json" } })).status).toBe(404)
    expect((await fetch(url, { method: "POST", body, headers: { "Content-Type": "application/json", Authorization: "Bearer wrong" } })).status).toBe(404)
  })
})
