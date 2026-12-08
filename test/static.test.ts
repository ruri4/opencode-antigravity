import { afterEach, describe, expect, test } from "bun:test"
import { lstatSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { ParseFileError } from "../src/atomic.ts"
import { attach, CONVERSATION_META, detach, ROOT_CONVERSATION_META, type StaticRoute, syncConfig } from "../src/static.ts"

let route: StaticRoute | undefined
afterEach(async () => {
  if (route) await detach(route)
  route = undefined
})

function setup(initial?: unknown) {
  const dir = mkdtempSync(path.join(tmpdir(), "agy-static-"))
  const file = path.join(dir, "mcp_config.json")
  if (initial !== undefined) writeFileSync(file, typeof initial === "string" ? initial : JSON.stringify(initial))
  const calls: Array<{ sessionID: string; name: string; args: unknown }> = []
  route = {
    sessionFor: (id) => (id === "conv-1" ? "ses_1" : undefined),
    list: async () => [{ name: "shell", description: "run", inputSchema: { type: "object", properties: {} } }],
    call: async (sessionID, name, args) => {
      calls.push({ sessionID, name, args })
      return { content: [{ type: "text", text: `ran ${name}` }] }
    },
  }
  return { file, calls }
}

const read = (file: string) => JSON.parse(readFileSync(file, "utf8"))

async function rpc(file: string, method: string, params: unknown) {
  const entry = read(file).mcpServers.opencode
  const response = await fetch(entry.serverUrl, {
    method: "POST",
    headers: { "content-type": "application/json", ...entry.headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  })
  return response.json() as Promise<any>
}

describe("eager server", () => {
  test("writes its entry next to other servers, keeps them, and is stable on a second sync", async () => {
    const { file } = setup({ mcpServers: { other: { command: "x" } } })
    await attach(route!, { name: "opencode", port: 0, configPath: file })
    expect(await syncConfig(["shell", "read"])).toBe(true)
    const config = read(file)
    expect(config.mcpServers.other).toEqual({ command: "x" })
    expect(config.mcpServers.opencode.serverUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/[a-f0-9]+$/)
    expect(config.mcpServers.opencode.headers.Authorization).toStartWith("Bearer ")
    expect(config.mcpServers.opencode.tools).toEqual({ shell: { eager: true }, read: { eager: true } })
    expect(await syncConfig(["shell", "read"])).toBe(false)
  })

  test("works from an empty config file", async () => {
    const { file } = setup("")
    await attach(route!, { name: "opencode", port: 0, configPath: file })
    expect(await syncConfig(["shell"])).toBe(true)
    expect(read(file).mcpServers.opencode.tools).toEqual({ shell: { eager: true } })
  })

  test("routes a call to the session of its conversation, preferring the root conversation", async () => {
    const { file, calls } = setup()
    await attach(route!, { name: "opencode", port: 0, configPath: file })
    await syncConfig(["shell"])
    const viaConversation = await rpc(file, "tools/call", { name: "shell", arguments: { command: "date" }, _meta: { [CONVERSATION_META]: "conv-1" } })
    expect(viaConversation.result.content[0].text).toBe("ran shell")
    const viaRoot = await rpc(file, "tools/call", { name: "shell", arguments: {}, _meta: { [ROOT_CONVERSATION_META]: "conv-1", [CONVERSATION_META]: "child" } })
    expect(viaRoot.result.isError).toBeUndefined()
    expect(calls).toEqual([
      { sessionID: "ses_1", name: "shell", args: { command: "date" } },
      { sessionID: "ses_1", name: "shell", args: {} },
    ])
  })

  test("refuses a call from a conversation no session owns", async () => {
    const { file, calls } = setup()
    await attach(route!, { name: "opencode", port: 0, configPath: file })
    await syncConfig(["shell"])
    const reply = await rpc(file, "tools/call", { name: "shell", arguments: {}, _meta: { [CONVERSATION_META]: "stranger" } })
    expect(reply.result.isError).toBe(true)
    expect(calls).toHaveLength(0)
  })

  test("lists the tools of the attached route", async () => {
    const { file } = setup()
    await attach(route!, { name: "opencode", port: 0, configPath: file })
    await syncConfig(["shell"])
    const reply = await rpc(file, "tools/list", {})
    expect(reply.result.tools.map((t: any) => t.name)).toEqual(["shell"])
  })

  test("removes only its own entry when the last route detaches", async () => {
    const { file } = setup({ mcpServers: { other: { command: "x" } } })
    await attach(route!, { name: "opencode", port: 0, configPath: file })
    await syncConfig(["shell"])
    await detach(route!)
    route = undefined
    expect(read(file)).toEqual({ mcpServers: { other: { command: "x" } } })
  })

  test("updates a symlinked config file through its target and keeps the link", async () => {
    setup()
    const dir = mkdtempSync(path.join(tmpdir(), "agy-static-link-"))
    const target = path.join(dir, "real.json")
    const link = path.join(dir, "mcp_config.json")
    writeFileSync(target, JSON.stringify({ mcpServers: { other: { command: "x" } } }))
    symlinkSync(target, link)
    await attach(route!, { name: "opencode", port: 0, configPath: link })
    expect(await syncConfig(["shell"])).toBe(true)
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(read(target).mcpServers.opencode.tools).toEqual({ shell: { eager: true } })
    expect(read(target).mcpServers.other).toEqual({ command: "x" })
    await detach(route!)
    route = undefined
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(read(target)).toEqual({ mcpServers: { other: { command: "x" } } })
  })

  test("refuses to overwrite an unparsable config file", async () => {
    const { file } = setup()
    writeFileSync(file, "{broken")
    const attachError = await attach(route!, { name: "opencode", port: 0, configPath: file }).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(attachError).toBeInstanceOf(ParseFileError)
    expect((attachError as ParseFileError).message).toContain(file)
    expect(readFileSync(file, "utf8")).toBe("{broken")

    writeFileSync(file, "")
    await attach(route!, { name: "opencode", port: 0, configPath: file })
    writeFileSync(file, "{broken")
    const syncError = await syncConfig(["shell"]).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(syncError).toBeInstanceOf(ParseFileError)
    expect((syncError as ParseFileError).message).toContain(file)
    expect(readFileSync(file, "utf8")).toBe("{broken")
  })

  test("leaves an unparsable config untouched on detach", async () => {
    const { file } = setup()
    await attach(route!, { name: "opencode", port: 0, configPath: file })
    await syncConfig(["shell"])
    writeFileSync(file, "{broken")
    const error = await detach(route!).then(
      () => undefined,
      (err: unknown) => err,
    )
    route = undefined
    expect(error).toBeUndefined()
    expect(readFileSync(file, "utf8")).toBe("{broken")
  })

  test("leaves an entry with a foreign server URL untouched on detach", async () => {
    const foreign = { serverUrl: "http://127.0.0.1:1/mcp/other", tools: { shell: { eager: true } } }
    const { file } = setup({ mcpServers: { opencode: foreign, other: { command: "x" } } })
    await attach(route!, { name: "opencode", port: 0, configPath: file })
    await detach(route!)
    route = undefined
    expect(read(file)).toEqual({ mcpServers: { opencode: foreign, other: { command: "x" } } })
  })

  test("prunes eager tools that are no longer declared", async () => {
    const { file } = setup()
    await attach(route!, { name: "opencode", port: 0, configPath: file })
    expect(await syncConfig(["shell", "read"])).toBe(true)
    expect(read(file).mcpServers.opencode.tools).toEqual({ shell: { eager: true }, read: { eager: true } })
    expect(await syncConfig(["shell"])).toBe(true)
    expect(read(file).mcpServers.opencode.tools).toEqual({ shell: { eager: true } })
    expect(await syncConfig(["shell"])).toBe(false)
  })

  test("is a no-op when nothing is attached", async () => {
    const { file } = setup({ mcpServers: { other: { command: "x" } } })
    expect(await syncConfig(["shell"])).toBe(false)
    await detach(route!)
    expect(read(file)).toEqual({ mcpServers: { other: { command: "x" } } })
  })
})
