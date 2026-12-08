import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { type AgentSpec, UnmanagedAgentFileError, hasGeneratedMarker, renderAgentFile } from "../src/agents.ts"
import { Bridge, type BridgeHost, type BridgeOptions, type ToolHost } from "../src/bridge.ts"
import { AntigravityLanguageModel, KIND_HEADER, SESSION_HEADER } from "../src/model.ts"
import { ThinClientPolicyError } from "../src/policy.ts"

const MOCK = path.join(import.meta.dir, "mock-agy")

let dir: string
let logFile: string
let agentsDir: string
let bridges: Bridge[] = []

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "agy-fronts-"))
  logFile = path.join(dir, "requests.jsonl")
  writeFileSync(logFile, "")
  process.env.MOCK_AGY_LOG = logFile
  agentsDir = path.join(dir, "agents")
  mkdirSync(agentsDir, { recursive: true })
  bridges = []
})

afterEach(async () => {
  await Promise.all(bridges.map((b) => b.dispose()))
  bridges = []
  rmSync(dir, { recursive: true, force: true })
})

function requests(): any[] {
  return readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
}

function fakeHost(agents?: Record<string, AgentSpec>) {
  const store = new Map<string, unknown>()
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
      },
    },
    location: { directory: "/fallback" },
    agent: agents ? { get: async ({ agentID }) => agents[agentID] } : undefined,
  }
  return { host, store, asserts }
}

function fakeTools(names: string[]): ToolHost {
  const tools = names.map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {} } }))
  return {
    catalog: async () => tools,
    list: async () => tools,
    call: async () => ({ content: [{ type: "text", text: "ok" }] }),
  }
}

function makeBridge(host: BridgeHost, options: BridgeOptions = {}, toolHost?: ToolHost) {
  const bridge = new Bridge(host, { agyBin: MOCK, agentsDir, ...options }, () => {}, toolHost)
  bridges.push(bridge)
  return bridge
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

async function runTurn(bridge: Bridge, session: string, text = "hello") {
  const model = new AntigravityLanguageModel("gemini-4-neon", () => bridge)
  const { stream } = await model.doStream({
    prompt: [{ role: "user", content: [{ type: "text", text }] }],
    headers: { [SESSION_HEADER]: session, [KIND_HEADER]: "primary" },
  } as any)
  return collect(stream)
}

const agentFile = (agentId: string) => path.join(agentsDir, `opencode-${agentId}`, "agent.md")

/** The markdown body after the generated frontmatter, exactly as written. */
function bodyOf(content: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n([\s\S]*)$/.exec(content)
  return match ? match[1]! : content
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo
      server.close(() => resolve(port))
    })
  })
}

async function eventually(check: () => boolean, timeout = 2000): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeout) {
    if (check()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error("timed out waiting for condition")
}

describe("per-agent fronts", () => {
  test("two OpenCode agents start their own fronts and generated files", async () => {
    const agents: Record<string, AgentSpec> = {
      alpha: { id: "alpha", system: "You are alpha." },
      beta: { id: "beta" },
    }
    const { host } = fakeHost(agents)
    const bridge = makeBridge(host)

    bridge.setAgent("ses_alpha", "alpha")
    await runTurn(bridge, "ses_alpha")
    bridge.setAgent("ses_beta", "beta")
    await runTurn(bridge, "ses_beta")

    const argvs = requests().filter((r) => r.argv).map((r) => r.argv)
    expect(argvs).toHaveLength(2)
    expect(argvs).toContainEqual(["acp", "--agent", "opencode-alpha"])
    expect(argvs).toContainEqual(["acp", "--agent", "opencode-beta"])

    const alpha = readFileSync(agentFile("alpha"), "utf8")
    const beta = readFileSync(agentFile("beta"), "utf8")
    expect(hasGeneratedMarker(alpha)).toBe(true)
    expect(bodyOf(alpha)).toBe("You are alpha.\n")
    expect(hasGeneratedMarker(beta)).toBe(true)
    expect(bodyOf(beta)).toBe("")
  })

  test("inheritMcp follows whether the agent may call the exposed tools", async () => {
    const agents: Record<string, AgentSpec> = {
      deny: { id: "deny", system: "deny", permissions: [{ action: "*", resource: "*", effect: "deny" }] },
      allow: { id: "allow", system: "allow", permissions: [{ action: "*", resource: "*", effect: "allow" }] },
    }
    const { host } = fakeHost(agents)
    const bridge = makeBridge(host, { opencodeTools: true }, fakeTools(["read", "shell"]))

    bridge.setAgent("ses_deny", "deny")
    await runTurn(bridge, "ses_deny")
    bridge.setAgent("ses_allow", "allow")
    await runTurn(bridge, "ses_allow")

    expect(readFileSync(agentFile("deny"), "utf8")).toContain("inheritMcp: false")
    expect(readFileSync(agentFile("allow"), "utf8")).toContain("inheritMcp: true")
  })

  test("switching agents mid-session is refused until it switches back", async () => {
    const agents: Record<string, AgentSpec> = {
      alpha: { id: "alpha", system: "You are alpha." },
      beta: { id: "beta" },
    }
    const { host } = fakeHost(agents)
    const bridge = makeBridge(host)

    bridge.setAgent("ses_1", "alpha")
    await runTurn(bridge, "ses_1")

    bridge.setAgent("ses_1", "beta")
    const err = await runTurn(bridge, "ses_1").catch((e) => e)
    expect(err).toBeInstanceOf(ThinClientPolicyError)
    expect(String((err as Error).message)).toContain("alpha")
    expect(String((err as Error).message)).toContain("beta")

    bridge.setAgent("ses_1", "alpha")
    await runTurn(bridge, "ses_1")
    expect(requests().filter((r) => r.method === "session/prompt")).toHaveLength(2)
  })

  test("an explicit --agent flag uses one front and writes no files", async () => {
    const agents: Record<string, AgentSpec> = {
      alpha: { id: "alpha", system: "You are alpha." },
      beta: { id: "beta" },
    }
    const { host } = fakeHost(agents)
    const bridge = makeBridge(host, { agyArgs: ["--agent", "custom"] })

    bridge.setAgent("ses_1", "alpha")
    await runTurn(bridge, "ses_1")
    bridge.setAgent("ses_1", "beta")
    await runTurn(bridge, "ses_1")

    const argvs = requests().filter((r) => r.argv).map((r) => r.argv)
    expect(argvs).toEqual([["acp", "--agent", "custom"]])
    expect(readdirSync(agentsDir)).toEqual([])
  })

  test("eager mode omits --process-per-session", async () => {
    const port = await freePort()
    const mcpConfigPath = path.join(dir, "mcp_config.json")

    const eager = makeBridge(fakeHost().host, { opencodeTools: { eager: true, port, mcpConfigPath } }, fakeTools(["read"]))
    await runTurn(eager, "ses_eager")

    const plain = makeBridge(fakeHost().host, { opencodeTools: true }, fakeTools(["read"]))
    await runTurn(plain, "ses_plain")

    const argvs = requests().filter((r) => r.argv).map((r) => r.argv)
    expect(argvs).toContainEqual(["acp"])
    expect(argvs).toContainEqual(["acp", "--process-per-session"])
  })

  test("an unmarked agent file is refused and left untouched", async () => {
    const agents: Record<string, AgentSpec> = { alpha: { id: "alpha", system: "You are alpha." } }
    const { host } = fakeHost(agents)
    const target = agentFile("alpha")
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, "handwritten by the user\n")

    const bridge = makeBridge(host)
    bridge.setAgent("ses_1", "alpha")
    const err = await runTurn(bridge, "ses_1").catch((e) => e)

    expect(err).toBeInstanceOf(UnmanagedAgentFileError)
    expect(String((err as Error).message)).toContain(target)
    expect(readFileSync(target, "utf8")).toBe("handwritten by the user\n")
  })

  test("syncs owned files, cleans stale ones and removes its own on dispose", async () => {
    const agents: Record<string, AgentSpec> = { alpha: { id: "alpha", system: "You are alpha." } }
    const { host } = fakeHost(agents)
    const bridge = makeBridge(host)

    bridge.setAgent("ses_1", "alpha")
    await runTurn(bridge, "ses_1")
    const alphaPath = agentFile("alpha")
    expect(bodyOf(readFileSync(alphaPath, "utf8"))).toBe("You are alpha.\n")

    agents.alpha = { id: "alpha", system: "Updated instructions." }
    await bridge.syncAgentFiles()
    expect(bodyOf(readFileSync(alphaPath, "utf8"))).toBe("Updated instructions.\n")

    const crashed = path.join(agentsDir, "opencode-crashed")
    mkdirSync(crashed, { recursive: true })
    writeFileSync(path.join(crashed, "agent.md"), renderAgentFile({ id: "crashed" }, { inheritMcp: false }))
    const orchestrator = path.join(agentsDir, "orchestrator", "agent.md")
    mkdirSync(path.dirname(orchestrator), { recursive: true })
    writeFileSync(orchestrator, "human written\n")

    const removed = await bridge.cleanupStaleAgents()
    expect(removed).toContain("opencode-crashed")
    expect(existsSync(path.join(crashed, "agent.md"))).toBe(false)
    expect(readFileSync(orchestrator, "utf8")).toBe("human written\n")

    await bridge.dispose()
    expect(existsSync(alphaPath)).toBe(false)
    expect(readFileSync(orchestrator, "utf8")).toBe("human written\n")
  })

  test("releasing an idle front removes its generated agent file", async () => {
    const agents: Record<string, AgentSpec> = { alpha: { id: "alpha", system: "You are alpha." } }
    const { host } = fakeHost(agents)
    const bridge = makeBridge(host, { idleReleaseMinutes: 0.001 })

    bridge.setAgent("ses_1", "alpha")
    await runTurn(bridge, "ses_1")
    const alphaPath = agentFile("alpha")
    expect(existsSync(alphaPath)).toBe(true)

    await eventually(() => !existsSync(alphaPath))
    expect(existsSync(alphaPath)).toBe(false)
  })
})
