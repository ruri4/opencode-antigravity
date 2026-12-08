import { homedir } from "node:os"
import { AcpConnection, resolveAgyBinary } from "../acp.ts"
import type { LiveSession } from "./types.ts"

export interface AcpFrontOptions {
  /** Path to the `agy` executable; resolved when the connection starts. */
  bin?: string
  args: string[]
  idleReleaseMinutes: number
  log: (message: string, extra?: Record<string, unknown>) => void
  hasActiveTurns: () => boolean
  onNotification: (method: string, params: Record<string, unknown>) => void
  onRequest: (method: string, params: Record<string, unknown>) => Promise<unknown>
  onReset?: () => void
  /** Called after an idle connection is released. */
  onIdleClosed?: () => void | Promise<void>
}

/** One `agy acp` connection and the sessions living on it. */
export class AcpFront {
  private connection?: AcpConnection
  private starting?: Promise<AcpConnection>
  readonly live = new Map<string, LiveSession>()
  private idleTimer?: ReturnType<typeof setTimeout>
  private disposed = false

  constructor(private readonly options: AcpFrontOptions) {}

  async getConnection(): Promise<AcpConnection> {
    if (this.disposed) throw new Error("Antigravity plugin was unloaded")
    if (this.connection?.alive) return this.connection
    let connection: AcpConnection | undefined
    this.starting ??= AcpConnection.start({
      bin: resolveAgyBinary(this.options.bin),
      args: this.options.args,
      cwd: homedir(),
      onRequest: (method, params) => this.options.onRequest(method, params),
      onNotification: (method, params) => this.options.onNotification(method, params),
      onExit: (reason) => {
        this.options.log("agy acp exited", { reason })
        // A released connection exiting late must not clobber its replacement.
        if (this.connection !== connection) return
        this.connection = undefined
        this.live.clear()
        this.options.onReset?.()
      },
      log: this.options.log,
    })
      .then((started) => {
        connection = started
        if (this.disposed) {
          started.close()
          throw new Error("Antigravity bridge is disposed")
        }
        this.connection = started
        this.live.clear()
        this.options.onReset?.()
        return started
      })
      .finally(() => {
        this.starting = undefined
      })
    return this.starting
  }

  scheduleIdleRelease() {
    if (this.disposed) return
    this.clearIdleTimer()
    const minutes = this.options.idleReleaseMinutes
    if (!(minutes > 0)) return
    this.idleTimer = setTimeout(() => {
      if (this.options.hasActiveTurns()) return this.scheduleIdleRelease()
      this.options.log("releasing idle agy acp process")
      this.connection?.close()
      this.connection = undefined
      this.live.clear()
      void this.options.onIdleClosed?.()
    }, minutes * 60_000)
    this.idleTimer.unref?.()
  }

  clearIdleTimer() {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = undefined
  }

  close() {
    this.disposed = true
    this.clearIdleTimer()
    this.connection?.close()
    this.connection = undefined
  }
}
