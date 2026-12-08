import { randomBytes } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"

/**
 * A minimal MCP server over Streamable HTTP (JSON responses only), bound to 127.0.0.1.
 * Each OpenCode session gets its own endpoint `/mcp/<token>`; the token is the only credential,
 * and it is also required as a bearer header.
 */

export interface McpTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export type McpContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }

export interface McpCallResult {
  content: McpContent[]
  isError?: boolean
}

export interface McpEndpointHandler {
  list(): Promise<McpTool[]>
  call(name: string, args: Record<string, unknown>, meta: Record<string, unknown> | undefined, signal: AbortSignal): Promise<McpCallResult>
}

const PROTOCOL_VERSION = "2025-06-18"
const MAX_BODY = 16 * 1024 * 1024

export class McpHttpServer {
  private server: Server | undefined
  private starting: Promise<string> | undefined
  private readonly endpoints = new Map<string, McpEndpointHandler>()
  private base = ""

  constructor(
    private readonly log: (message: string, extra?: Record<string, unknown>) => void = () => {},
    /** 0 picks a free port. */
    private readonly port = 0,
  ) {}

  /** Starts the server once and returns its base URL. */
  start(): Promise<string> {
    if (this.server) return Promise.resolve(this.base)
    this.starting ??= new Promise<string>((resolve, reject) => {
      const server = createServer((req, res) => void this.handle(req, res))
      server.on("error", (error: NodeJS.ErrnoException) => {
        this.starting = undefined
        reject(error.code === "EADDRINUSE" ? new Error(`Port ${this.port} is already in use. Set opencodeTools.port to a free port.`) : error)
      })
      server.listen(this.port, "127.0.0.1", () => {
        const { port } = server.address() as AddressInfo
        this.server = server
        this.base = `http://127.0.0.1:${port}`
        server.unref()
        resolve(this.base)
      })
    })
    return this.starting
  }

  /** Registers an endpoint and returns its URL and bearer token. A fixed `token` must be hex. */
  async register(handler: McpEndpointHandler, fixedToken?: string): Promise<{ url: string; token: string }> {
    const base = await this.start()
    const token = fixedToken ?? randomBytes(24).toString("hex")
    this.endpoints.set(token, handler)
    return { url: `${base}/mcp/${token}`, token }
  }

  unregister(token: string) {
    this.endpoints.delete(token)
  }

  close() {
    this.endpoints.clear()
    this.server?.close()
    this.server = undefined
    this.starting = undefined
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const match = /^\/mcp\/([a-f0-9]+)$/.exec((req.url ?? "").split("?")[0]!)
    const token = match?.[1]
    const handler = token ? this.endpoints.get(token) : undefined
    const auth = req.headers.authorization
    if (!handler || auth !== `Bearer ${token}`) {
      res.writeHead(404).end()
      return
    }
    if (req.method === "DELETE") {
      res.writeHead(200).end()
      return
    }
    if (req.method !== "POST") {
      // No server-initiated stream: this server never sends requests or notifications.
      res.writeHead(405, { Allow: "POST" }).end()
      return
    }
    let body: unknown
    try {
      body = JSON.parse(await readBody(req))
    } catch {
      return json(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })
    }
    const abort = new AbortController()
    res.on("close", () => {
      if (!res.writableFinished) abort.abort()
    })
    const messages = Array.isArray(body) ? body : [body]
    const replies = (await Promise.all(messages.map((m) => this.dispatch(handler, m, abort.signal)))).filter(Boolean)
    if (replies.length === 0) {
      res.writeHead(202).end()
      return
    }
    json(res, 200, Array.isArray(body) ? replies : replies[0])
  }

  private async dispatch(handler: McpEndpointHandler, message: any, signal: AbortSignal): Promise<unknown> {
    if (!message || typeof message !== "object" || typeof message.method !== "string") return undefined
    const id = message.id
    const isRequest = id !== undefined && id !== null
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result })
    const fail = (code: number, msg: string) => ({ jsonrpc: "2.0", id, error: { code, message: msg } })
    if (!isRequest) return undefined
    try {
      switch (message.method) {
        case "initialize":
          return ok({
            protocolVersion: typeof message.params?.protocolVersion === "string" ? message.params.protocolVersion : PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "opencode", version: "0.1.0" },
            instructions:
              "Tools from the OpenCode session that wraps this Antigravity conversation. They run inside OpenCode, with OpenCode's permission rules.",
          })
        case "ping":
          return ok({})
        case "tools/list":
          return ok({ tools: await handler.list() })
        case "tools/call": {
          const name = message.params?.name
          if (typeof name !== "string") return fail(-32602, "Missing tool name")
          const args = message.params?.arguments ?? {}
          return ok(await handler.call(name, args, message.params?._meta, signal))
        }
        case "resources/list":
          return ok({ resources: [] })
        case "prompts/list":
          return ok({ prompts: [] })
        default:
          return fail(-32601, `Method not found: ${message.method}`)
      }
    } catch (error) {
      this.log("mcp request failed", { method: message.method, error: String(error) })
      return fail(-32603, error instanceof Error ? error.message : String(error))
    }
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new Error("body too large"))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", reject)
  })
}

function json(res: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body)
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) })
  res.end(text)
}
