import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, statSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"

/** Minimal JSON-RPC 2.0 client for `agy acp` over stdio (NDJSON). */

type JsonRpcId = number | string

interface RpcError {
  code: number
  message: string
  data?: unknown
}

export class AcpRpcError extends Error {
  readonly code: number
  readonly data: unknown
  constructor(method: string, error: RpcError) {
    super(`agy acp ${method} failed: ${error.message}`)
    this.name = "AcpRpcError"
    this.code = error.code
    this.data = error.data
  }
}

export type RequestHandler = (method: string, params: any) => Promise<unknown>
export type NotificationHandler = (method: string, params: any) => void

export interface AcpStartOptions {
  bin: string
  args?: string[]
  cwd: string
  onRequest: RequestHandler
  onNotification: NotificationHandler
  onExit?: (reason: string) => void
  log?: (message: string, extra?: Record<string, unknown>) => void
}

export class AcpConnection {
  private nextId = 0
  private readonly pending = new Map<JsonRpcId, { method: string; resolve: (v: any) => void; reject: (e: Error) => void }>()
  private readonly stderrTail: string[] = []
  private exited: string | undefined
  initializeResult: any

  private constructor(
    private readonly proc: ChildProcess,
    private readonly options: AcpStartOptions,
  ) {}

  static async start(options: AcpStartOptions): Promise<AcpConnection> {
    const proc = spawn(options.bin, ["acp", ...(options.args ?? [])], {
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
      windowsHide: true,
    })
    const connection = new AcpConnection(proc, options)
    connection.attach()
    connection.initializeResult = await connection.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "opencode-antigravity", version: "0.1.0" },
    })
    return connection
  }

  get alive(): boolean {
    return this.exited === undefined
  }

  private attach() {
    let buffer = ""
    this.proc.stdout!.setEncoding("utf8")
    this.proc.stdout!.on("data", (chunk: string) => {
      buffer += chunk
      let index = buffer.indexOf("\n")
      while (index !== -1) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (line) this.handleLine(line)
        index = buffer.indexOf("\n")
      }
    })
    this.proc.stderr!.setEncoding("utf8")
    this.proc.stderr!.on("data", (chunk: string) => {
      for (const line of chunk.split("\n")) {
        if (!line.trim()) continue
        this.stderrTail.push(line)
        if (this.stderrTail.length > 20) this.stderrTail.shift()
      }
    })
    const onGone = (reason: string) => {
      if (this.exited !== undefined) return
      const tail = this.stderrTail.slice(-5).join("\n")
      this.exited = tail ? `${reason}: ${tail}` : reason
      for (const [, entry] of this.pending) entry.reject(new Error(`agy acp stopped (${this.exited})`))
      this.pending.clear()
      this.options.onExit?.(this.exited)
    }
    this.proc.on("error", (error) => onGone(`could not start ${this.options.bin}: ${error.message}`))
    this.proc.on("exit", (code, signal) => onGone(signal ? `killed by ${signal}` : `exited with code ${code}`))
    this.proc.stdin!.on("error", () => {})
  }

  private handleLine(line: string) {
    let message: any
    try {
      message = JSON.parse(line)
    } catch {
      this.options.log?.("unparseable line from agy acp", { line: line.slice(0, 200) })
      return
    }
    if (!message || message.jsonrpc !== "2.0") return
    const hasId = message.id !== undefined && message.id !== null
    if (hasId && message.method === undefined) {
      const entry = this.pending.get(message.id)
      if (!entry) return
      this.pending.delete(message.id)
      if (message.error) entry.reject(new AcpRpcError(entry.method, message.error))
      else entry.resolve(message.result)
      return
    }
    if (hasId && typeof message.method === "string") {
      this.options
        .onRequest(message.method, message.params)
        .then((result) => this.write({ jsonrpc: "2.0", id: message.id, result: result ?? null }))
        .catch((error: unknown) =>
          this.write({
            jsonrpc: "2.0",
            id: message.id,
            error: {
              code: (error as { code?: number })?.code ?? -32603,
              message: error instanceof Error ? error.message : String(error),
            },
          }),
        )
      return
    }
    if (typeof message.method === "string") this.options.onNotification(message.method, message.params)
  }

  private write(message: unknown) {
    if (this.exited !== undefined) return
    this.proc.stdin!.write(JSON.stringify(message) + "\n")
  }

  request<T = any>(method: string, params?: unknown): Promise<T> {
    if (this.exited !== undefined) return Promise.reject(new Error(`agy acp stopped (${this.exited})`))
    const id = ++this.nextId
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { method, resolve, reject })
      this.write({ jsonrpc: "2.0", id, method, params })
    })
  }

  notify(method: string, params?: unknown) {
    this.write({ jsonrpc: "2.0", method, params })
  }

  close() {
    if (this.exited !== undefined) return
    try {
      this.proc.stdin!.end()
    } catch {}
    const proc = this.proc
    const timer = setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGTERM")
    }, 2_000)
    timer.unref?.()
  }
}

/**
 * Finds the `agy` executable. OpenCode's background service may run with a reduced PATH, so the
 * usual install locations are checked as well. An explicitly configured path must exist.
 */
export function resolveAgyBinary(configured?: string): string {
  const explicit = configured ?? process.env.OPENCODE_AGY_BIN
  if (explicit) {
    const resolved = explicit.startsWith("~") ? path.join(homedir(), explicit.slice(1)) : explicit
    if (!isExecutable(resolved)) throw new Error(`agy binary not found or not executable: ${resolved}`)
    return resolved
  }
  const names = process.platform === "win32" ? ["agy.exe", "agy.cmd", "agy"] : ["agy"]
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)
  const home = homedir()
  dirs.push(
    path.join(home, ".local", "bin"),
    path.join(home, ".gemini", "antigravity-cli", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  )
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    dirs.push(path.join(process.env.LOCALAPPDATA, "Programs", "Antigravity", "bin"))
  }
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name)
      if (isExecutable(candidate)) return candidate
    }
  }
  throw new Error(
    "Antigravity CLI (agy) not found. Install it from https://antigravity.google, or set OPENCODE_AGY_BIN or the plugin's `agyBin` option.",
  )
}

function isExecutable(file: string): boolean {
  try {
    if (!existsSync(file)) return false
    const stat = statSync(file)
    if (!stat.isFile()) return false
    return process.platform === "win32" || (stat.mode & 0o111) !== 0
  } catch {
    return false
  }
}
