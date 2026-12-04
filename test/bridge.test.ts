import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { Bridge, type BridgeHost } from "../src/bridge.ts"
import { parseModelList } from "../src/catalog.ts"
import { AntigravityLanguageModel, KIND_HEADER, SESSION_HEADER } from "../src/model.ts"

const MOCK = path.join(import.meta.dir, "mock-agy")

let dir: string
let logFile: string
let bridges: Bridge[] = []

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "agy-test-"))
  logFile = path.join(dir, "requests.jsonl")
  writeFileSync(logFile, "")
  process.env.MOCK_AGY_LOG = logFile
})

afterEach(() => {
  for (const b of bridges) b.dispose()
  bridges = []
  rmSync(dir, { recursive: true, force: true })
})

function requests(): any[] {
  return readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
}

function fakeHost(store = new Map<string, unknown>(), allow = true) {
  const asserts: any[] = []
  const host: BridgeHost = {
    storage: {
      get: async (k) => store.get(k),
      set: async (k, v) => void store.set(k, v),
      remove: async (k) => void store.delete(k),
    },
    session: {
      get: async ({ sessionID }) => ({ id: sessionID, title: "First line", location: { directory: "/work/project" } }),
      update: async () => {},
      form: { create: async () => ({ id: "form_1" }) },
    },
    permission: {
      assert: async (input) => {
        asserts.push(input)
        if (!allow) throw new Error("rejected")
      },
    },
    location: { directory: "/fallback" },
  }
  return { host, store, asserts }
}

function makeModel(host: BridgeHost, id = "gemini-4-neon") {
  const bridge = new Bridge(host, { agyBin: MOCK })
  bridges.push(bridge)
  return { bridge, model: new AntigravityLanguageModel(id, () => bridge) }
}

async function collect(stream: ReadableStream<LanguageModelV3StreamPart>) {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  while (true) {
    const { done, value } = await reader.read()
    if (done) return parts
    parts.push(value)
  }
}

const user = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }] })
const assistant = (text: string) => ({ role: "assistant" as const, content: [{ type: "text" as const, text }] })
const headers = (kind = "primary", session = "ses_1") => ({ [SESSION_HEADER]: session, [KIND_HEADER]: kind })

describe("turns", () => {
  test("first turn creates a conversation and streams Antigravity's work", async () => {
    const { host, asserts, store } = fakeHost()
    const { model } = makeModel(host)
    const prompt: LanguageModelV3Prompt = [{ role: "system", content: "OpenCode system prompt" }, user("Fix the bug")]
    const { stream } = await model.doStream({ prompt, headers: headers() } as any)
    const parts = await collect(stream)

    const types = parts.map((p) => p.type)
    expect(types[0]).toBe("stream-start")
    expect(types).toContain("reasoning-delta")
    const calls = parts.filter((p) => p.type === "tool-call") as any[]
    expect(calls.map((c) => c.toolName)).toEqual(["read_file", "replace_file_content"])
    expect(calls.every((c) => c.providerExecuted === true)).toBe(true)
    const results = parts.filter((p) => p.type === "tool-result") as any[]
    expect(results[0].result).toBe("file body")
    expect(results[1].isError).toBe(false)
    const text = parts.filter((p) => p.type === "text-delta").map((p: any) => p.delta).join("")
    expect(text).toBe("Hello world")
    const finish = parts.at(-1) as any
    expect(finish.type).toBe("finish")
    expect(finish.finishReason.unified).toBe("stop")
    expect(finish.usage.inputTokens.total).toBe(1234)

    const sent = requests()
    const created = sent.find((r) => r.method === "session/new")
    expect(created.params).toEqual({ cwd: "/work/project", mcpServers: [] })
    const promptReq = sent.find((r) => r.method === "session/prompt")
    // Only the new user prompt goes out; the system prompt never does.
    expect(promptReq.params.prompt).toEqual([{ type: "text", text: "Fix the bug" }])
    expect(JSON.stringify(sent)).not.toContain("OpenCode system prompt")
    expect(asserts[0]).toMatchObject({ sessionID: "ses_1", action: "antigravity", resources: ["edit:/w/a.txt"], save: ["edit:*"] })
    expect(sent.find((r) => r.permissionOutcome).permissionOutcome).toEqual({ outcome: { outcome: "selected", optionId: "allow" } })
    expect(store.get("session/ses_1")).toEqual({ agySessionId: "agy-1", cwd: "/work/project" })
  })

  test("follow-up turn reuses the conversation and sends only the new prompt", async () => {
    const { host } = fakeHost()
    const { bridge, model } = makeModel(host)
    await collect((await model.doStream({ prompt: [user("one")], headers: headers() } as any)).stream)
    const second = new AntigravityLanguageModel("claude-opus-5-5", () => bridge)
    const prompt = [user("one"), assistant("Hello world"), user("two")]
    await collect(
      (await second.doStream({ prompt, headers: headers(), providerOptions: { antigravity: { thoughtLevel: "low" } } } as any)).stream,
    )
    const sent = requests()
    expect(sent.filter((r) => r.method === "session/new")).toHaveLength(1)
    const prompts = sent.filter((r) => r.method === "session/prompt")
    expect(prompts[1].params.prompt).toEqual([{ type: "text", text: "two" }])
    const config = sent.filter((r) => r.method === "session/set_config_option").map((r) => [r.params.configId, r.params.value])
    expect(config).toEqual([
      ["model", "claude-opus-5-5"],
      ["thought_level", "low"],
    ])
  })

  test("a restarted bridge reopens the conversation with session/resume", async () => {
    const { host, store } = fakeHost()
    store.set("session/ses_1", { agySessionId: "agy-7", cwd: "/work/project" })
    const { model } = makeModel(host)
    await collect((await model.doStream({ prompt: [user("one"), assistant("x"), user("again")], headers: headers() } as any)).stream)
    const sent = requests()
    expect(sent.find((r) => r.method === "session/resume").params).toEqual({ sessionId: "agy-7", cwd: "/work/project", mcpServers: [] })
    expect(sent.find((r) => r.method === "session/new")).toBeUndefined()
    expect(sent.find((r) => r.method === "session/prompt").params.prompt).toEqual([{ type: "text", text: "again" }])
  })

  test("a lost conversation is refused instead of replayed", async () => {
    const { host, store } = fakeHost()
    store.set("session/ses_1", { agySessionId: "gone-1", cwd: "/work/project" })
    const { model } = makeModel(host)
    const { stream } = await model.doStream({ prompt: [user("one"), assistant("x"), user("again")], headers: headers() } as any)
    await expect(collect(stream)).rejects.toThrow(/could not be reopened/)
    expect(requests().find((r) => r.method === "session/prompt")).toBeUndefined()
  })

  test("permission rejection picks Antigravity's reject option", async () => {
    const { host } = fakeHost(new Map(), false)
    const { model } = makeModel(host)
    const parts = await collect((await model.doStream({ prompt: [user("go")], headers: headers() } as any)).stream)
    expect(requests().find((r) => r.permissionOutcome).permissionOutcome).toEqual({ outcome: { outcome: "selected", optionId: "deny" } })
    const editResult = parts.find((p: any) => p.type === "tool-result" && p.toolCallId === "call_edit") as any
    expect(editResult.isError).toBe(true)
  })

  test("aborting cancels the Antigravity turn", async () => {
    const { host } = fakeHost()
    const { model } = makeModel(host)
    const abort = new AbortController()
    const { stream } = await model.doStream({ prompt: [user("SLOW task")], headers: headers(), abortSignal: abort.signal } as any)
    setTimeout(() => abort.abort(), 300)
    const parts = await collect(stream)
    expect(requests().some((r) => r.method === "session/cancel")).toBe(true)
    expect((parts.at(-1) as any).finishReason.unified).toBe("other")
  })
})

test("an exhausted quota fails the turn instead of answering with agy's notice", async () => {
  const { host } = fakeHost()
  const { model } = makeModel(host)
  const { stream } = await model.doStream({ prompt: [user("QUOTA please")], headers: headers() } as any)
  await expect(collect(stream)).rejects.toThrow(/quota exhausted: Individual quota reached/)
})

describe("thin-client policy", () => {
  test("history without an Antigravity conversation is refused, not replayed", async () => {
    const { host } = fakeHost()
    const { model } = makeModel(host)
    const { stream } = await model.doStream({ prompt: [user("a"), assistant("b"), user("c")], headers: headers() } as any)
    await expect(collect(stream)).rejects.toThrow(/never replays history/)
    expect(requests().find((r) => r.method === "session/new")).toBeUndefined()
  })

  test("auxiliary requests are refused before reaching agy", async () => {
    const { host } = fakeHost()
    const { model } = makeModel(host)
    for (const kind of ["title", "compaction", "generate"]) {
      await expect(model.doStream({ prompt: [user("x")], headers: headers(kind) } as any)).rejects.toThrow(/auxiliary/)
    }
    expect(requests()).toHaveLength(0)
  })

  test("a request without a new user prompt is refused", async () => {
    const { host } = fakeHost()
    const { model } = makeModel(host)
    await expect(model.doStream({ prompt: [user("a"), assistant("b")], headers: headers() } as any)).rejects.toThrow(/without a new user prompt/)
  })
})

test("parses agy models output into base models with thinking levels", () => {
  const output = [
    "Fetching available models...",
    "gemini-4-neon-high\tGemini 4 Neon (High)",
    "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
    "gemini-4-neon-low\tGemini 4 Neon (Low)",
    "gemini-pro-orchestrator\tOrchestrator (Carbon)",
    "claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)",
  ].join("\n")
  expect(parseModelList(output)).toEqual([
    { id: "gemini-4-neon", name: "Gemini 4 Neon", thoughtLevels: ["low", "high", "xhigh"] },
    { id: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)", thoughtLevels: [] },
    { id: "claude-opus-5-5", name: "Claude Opus 5.5", thoughtLevels: ["medium"] },
  ])
})
