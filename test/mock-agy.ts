// A scripted stand-in for `agy acp`. Records every request it gets to $MOCK_AGY_LOG (JSONL).
import { appendFileSync } from "node:fs"

const logFile = process.env.MOCK_AGY_LOG
const record = (entry: unknown) => logFile && appendFileSync(logFile, JSON.stringify(entry) + "\n")

if (process.argv[2] === "models") {
  console.log("Fetching available models...")
  console.log("gemini-4-neon-high\tGemini 4 Neon (High)")
  console.log("gemini-4-neon-low\tGemini 4 Neon (Low)")
  console.log("gemini-pro-orchestrator\tOrchestrator (Carbon)")
  process.exit(0)
}

record({ argv: process.argv.slice(2) })
let nextId = 1000
const waiting = new Map<number, (result: any) => void>()
const sessions = new Map<string, { model: string; thought: string; mode: string; cancelled: boolean; mcp: any[] }>()
const send = (message: unknown) => process.stdout.write(JSON.stringify(message) + "\n")
const update = (sessionId: string, u: unknown) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } })
const ask = (method: string, params: unknown) =>
  new Promise<any>((resolve) => {
    const id = nextId++
    waiting.set(id, resolve)
    send({ jsonrpc: "2.0", id, method, params })
  })
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function configOptions(s: { model: string; thought: string; mode: string }) {
  return [
    { id: "model", category: "model", type: "select", currentValue: s.model, options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }, { value: "claude-opus-5-5", name: "Claude Opus 5.5" }] },
    { id: "thought_level", category: "thought_level", type: "select", currentValue: s.thought, options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
    { id: "mode", category: "mode", type: "select", currentValue: s.mode, options: [{ value: "default", name: "Default" }, { value: "plan", name: "Plan" }] },
  ]
}

async function prompt(id: number, params: any) {
  const sid = params.sessionId
  const s = sessions.get(sid)!
  s.cancelled = false
  const text = params.prompt.map((b: any) => b.text ?? "").join(" ")
  if (text.includes("TOOLS")) {
    const server = s.mcp.find((m: any) => m.type === "http")
    if (!server) {
      update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "no tools" } })
      return send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } })
    }
    const headers: Record<string, string> = { "Content-Type": "application/json" }
    for (const h of server.headers ?? []) headers[h.name] = h.value
    const rpc = async (method: string, params: unknown) =>
      (await (await fetch(server.url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()) as any
    await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mock", version: "0" } })
    const listed = await rpc("tools/list", {})
    record({ mcpTools: listed.result.tools })
    const name = text.match(/TOOLS (\S+)/)?.[1] ?? "echo"
    const args = JSON.parse(text.match(/ARGS (\{.*\})/)?.[1] ?? "{}")
    const toolCallId = "call_mcp_1"
    update(sid, { sessionUpdate: "tool_call", toolCallId, name: `mcp_opencode_${name}`, kind: "other", status: "in_progress", title: `Run mcp_opencode_${name}`, rawInput: { toolSummary: "Bridged call", ...args } })
    const permission = await ask("session/request_permission", {
      sessionId: sid,
      toolCall: { toolCallId, title: `Run mcp_opencode_${name}`, kind: "other" },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
    })
    record({ mcpPermission: permission })
    const called = await rpc("tools/call", { name, arguments: args, _meta: { "antigravity.google/conversation_id": sid } })
    record({ mcpResult: called.result })
    const out = called.result.content.map((c: any) => c.text ?? `[${c.type}]`).join("\n")
    update(sid, { sessionUpdate: "tool_call_update", toolCallId, status: called.result.isError ? "failed" : "completed", content: [{ type: "content", content: { type: "text", text: out } }] })
    update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `tool said: ${out}` } })
    return send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } })
  }
  if (text.includes("QUOTA")) {
    update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 81h.\n" } })
    return send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } })
  }
  if (text.includes("SLOW")) {
    while (!s.cancelled) await sleep(10)
    return send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } })
  }
  update(sid, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking about it" } })
  update(sid, { sessionUpdate: "tool_call", toolCallId: "call_read", name: "read_file", kind: "read", status: "in_progress", title: "File a.txt", rawInput: { Path: "/w/a.txt" } })
  update(sid, { sessionUpdate: "tool_call_update", toolCallId: "call_read", name: "read_file", kind: "read", status: "completed", content: [{ type: "content", content: { type: "text", text: "file body" } }] })
  const permission = await ask("session/request_permission", {
    sessionId: sid,
    toolCall: { toolCallId: "call_edit", title: "Edit a.txt", kind: "edit", locations: [{ path: "/w/a.txt" }] },
    options: [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "deny", name: "Deny", kind: "reject_once" },
    ],
  })
  record({ permissionOutcome: permission })
  const allowed = permission?.outcome?.optionId === "allow"
  update(sid, { sessionUpdate: "tool_call", toolCallId: "call_edit", name: "replace_file_content", kind: "edit", status: "in_progress", title: "Edit a.txt" })
  update(sid, { sessionUpdate: "tool_call_update", toolCallId: "call_edit", status: allowed ? "completed" : "failed", content: [{ type: "diff", path: "/w/a.txt", oldText: "a", newText: "b" }] })
  update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } })
  update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: " world" } })
  update(sid, { sessionUpdate: "usage_update", used: 1234, size: 1048576 })
  update(sid, { sessionUpdate: "session_info_update", title: "Agy Title" })
  send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 900, outputTokens: 50, thoughtTokens: 10 } } })
}

let buffer = ""
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk: string) => {
  buffer += chunk
  let i: number
  while ((i = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, i).trim()
    buffer = buffer.slice(i + 1)
    if (!line) continue
    const m = JSON.parse(line)
    if (m.id !== undefined && m.method === undefined) {
      waiting.get(m.id)?.(m.result)
      waiting.delete(m.id)
      continue
    }
    record({ method: m.method, params: m.params })
    const reply = (result: unknown) => send({ jsonrpc: "2.0", id: m.id, result })
    switch (m.method) {
      case "initialize":
        reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } })
        break
      case "session/new": {
        const sessionId = `agy-${sessions.size + 1}`
        const s = { model: "gemini-4-neon", thought: "high", mode: "default", cancelled: false, mcp: m.params.mcpServers ?? [] }
        sessions.set(sessionId, s)
        reply({ sessionId, configOptions: configOptions(s) })
        break
      }
      case "session/resume": {
        if (!String(m.params.sessionId).startsWith("agy-")) {
          send({ jsonrpc: "2.0", id: m.id, error: { code: -32002, message: "conversation not found" } })
          break
        }
        const s = { model: "gemini-4-neon", thought: "high", mode: "default", cancelled: false, mcp: m.params.mcpServers ?? [] }
        sessions.set(m.params.sessionId, s)
        reply({ configOptions: configOptions(s) })
        break
      }
      case "session/set_config_option": {
        const s = sessions.get(m.params.sessionId)!
        if (m.params.configId === "model") s.model = m.params.value
        if (m.params.configId === "thought_level") s.thought = m.params.value
        if (m.params.configId === "mode") s.mode = m.params.value
        reply({ configOptions: configOptions(s) })
        break
      }
      case "session/prompt":
        void prompt(m.id, m.params)
        break
      case "session/cancel": {
        const s = sessions.get(m.params.sessionId)
        if (s) s.cancelled = true
        break
      }
      default:
        if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "unknown" } })
    }
  }
})
