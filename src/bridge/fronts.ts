import { AgentFiles, type AgentSpec } from "../agents.ts"
import { AcpFront } from "./front.ts"
import type { BridgeHost, BridgeOptions } from "./types.ts"

/** Whether the user already chose Antigravity's agent on the command line. */
export function hasExplicitAgentFlag(args?: readonly string[]): boolean {
  return Boolean(args?.some((arg) => arg === "--agent" || arg.startsWith("--agent=")))
}

/** One front plus the turn accounting the bridge does around it. */
export interface ManagedFront {
  key: string
  agent?: string
  front: AcpFront
  beginTurn(): void
  endTurn(): void
}

interface Entry {
  key: string
  agent?: string
  front: AcpFront
  inFlight: number
}

export interface FrontRegistryOptions {
  host: BridgeHost
  options: BridgeOptions
  baseArgs: () => string[]
  log: (msg: string, extra?: Record<string, unknown>) => void
  hasTurnForFront: (front: AcpFront) => boolean
  onNotification: (method: string, params: Record<string, unknown>) => void
  onRequest: (method: string, params: Record<string, unknown>) => Promise<unknown>
  onFrontReset: (front: AcpFront) => void
}

/**
 * Lazy per-agent `agy acp` fronts. Without an OpenCode agent service everything shares one front;
 * with it, each OpenCode agent gets its own process started with the generated agent file.
 */
export class FrontRegistry {
  readonly hasExplicitAgent: boolean
  private readonly files: AgentFiles
  private readonly entries = new Map<string, Entry>()
  private readonly pending = new Map<string, Promise<Entry>>()
  private readonly removing = new Map<string, Promise<void>>()
  private readonly syncing = new Set<Promise<void>>()
  private disposed = false

  constructor(private readonly deps: FrontRegistryOptions) {
    this.hasExplicitAgent = hasExplicitAgentFlag(deps.options.agyArgs)
    this.files = new AgentFiles({ agentsDir: deps.options.agentsDir })
  }

  findLive(agySessionId: string) {
    for (const entry of this.entries.values()) {
      const live = entry.front.live.get(agySessionId)
      if (live) return live
    }
    return undefined
  }

  forgetAgySession(agySessionId: string): void {
    for (const entry of this.entries.values()) {
      if (!entry.front.live.delete(agySessionId)) continue
      if (entry.front.live.size === 0 && entry.inFlight === 0 && !this.deps.hasTurnForFront(entry.front)) {
        entry.front.scheduleIdleRelease()
      }
      return
    }
  }

  async resolve(agentId: string | undefined, exposedToolIds: () => Promise<string[]>): Promise<ManagedFront> {
    if (this.disposed) throw new Error("Antigravity bridge is disposed")
    const managedAgent = !this.hasExplicitAgent && this.deps.host.agent && agentId ? agentId : undefined
    const key = managedAgent ?? "__default__"
    const entry = this.entries.get(key)
    if (entry) return this.handle(entry)
    const inflight = this.pending.get(key)
    if (inflight) {
      // Concurrent callers share the same load promise, so they see the same result or failure.
      const shared = await inflight
      if (this.disposed) throw new Error("Antigravity bridge is disposed")
      return this.handle(shared)
    }
    const promise = this.load(key, managedAgent, exposedToolIds).finally(() => this.pending.delete(key))
    this.pending.set(key, promise)
    const loaded = await promise
    if (this.disposed) throw new Error("Antigravity bridge is disposed")
    return this.handle(loaded)
  }

  /** Builds the front for `key` once; concurrent callers await the same promise. */
  private async load(key: string, managedAgent: string | undefined, exposedToolIds: () => Promise<string[]>): Promise<Entry> {
    if (!managedAgent) return this.start(key, undefined, this.deps.baseArgs())
    // An idle close for this key may still be deleting its agent file; let it finish first.
    await this.removing.get(key)?.catch(() => {})
    if (this.disposed) throw new Error("Antigravity bridge is disposed")
    const spec = await this.agentSpec(managedAgent)
    if (this.disposed) throw new Error("Antigravity bridge is disposed")
    if (!spec) throw new Error(`Antigravity: OpenCode agent "${managedAgent}" not found`)
    const toolIds = await exposedToolIds()
    if (this.disposed) throw new Error("Antigravity bridge is disposed")
    const ensured = await this.files.ensure(spec, toolIds)
    if (this.disposed) {
      await this.files.remove(managedAgent).catch(() => {})
      throw new Error("Antigravity bridge is disposed")
    }
    return this.start(key, managedAgent, [...this.deps.baseArgs(), "--agent", ensured.name])
  }

  private handle(ready: Entry): ManagedFront {
    return {
      key: ready.key,
      agent: ready.agent,
      front: ready.front,
      beginTurn: () => {
        ready.front.clearIdleTimer()
        ready.inFlight++
      },
      endTurn: () => {
        ready.inFlight--
        ready.front.scheduleIdleRelease()
      },
    }
  }

  async syncAgentFiles(exposedToolIds: () => Promise<string[]>): Promise<void> {
    const agent = this.deps.host.agent
    if (this.hasExplicitAgent || !agent || this.disposed) return
    const ids = this.files.ownedIds()
    if (ids.length === 0) return
    const sync = this.syncAgentFileContents(ids, exposedToolIds)
    this.syncing.add(sync)
    try {
      await sync
    } finally {
      this.syncing.delete(sync)
    }
  }

  private async syncAgentFileContents(ids: string[], exposedToolIds: () => Promise<string[]>): Promise<void> {
    const toolIds = await exposedToolIds()
    if (this.disposed) return
    for (const id of ids) {
      if (this.disposed) return
      const spec = await this.agentSpec(id)
      if (!spec) continue
      // Skip agents whose front closed while we were waiting on the host.
      if (this.disposed || !this.entries.has(id)) continue
      await this.files.ensure(spec, toolIds)
      // A front closed while we wrote: drop the file we just recreated.
      if (this.disposed || !this.entries.has(id)) await this.files.remove(id).catch(() => {})
    }
  }

  async cleanupStale(): Promise<string[]> {
    if (this.hasExplicitAgent) return []
    return this.files.cleanupStale()
  }

  async closeAll(): Promise<void> {
    this.disposed = true
    for (const entry of this.entries.values()) entry.front.close()
    this.entries.clear()
    await Promise.allSettled([...this.pending.values(), ...this.removing.values(), ...this.syncing])
    // Starts that raced past the disposal flag still registered a front; close those too.
    for (const entry of this.entries.values()) entry.front.close()
    this.entries.clear()
    await this.files.removeAll()
  }

  /** The agent as OpenCode describes it, normalised for the agent file renderer. */
  private async agentSpec(agentID: string): Promise<AgentSpec | undefined> {
    const res = await this.deps.host.agent!.get({ agentID })
    const raw = (res && "data" in res ? res.data : res) as AgentSpec | undefined
    if (!raw) return undefined
    return { id: raw.id || agentID, description: raw.description, system: raw.system, permissions: raw.permissions }
  }

  private start(key: string, agent: string | undefined, args: string[]): Entry {
    const existing = this.entries.get(key)
    if (existing) return existing
    const deps = this.deps
    let entry: Entry | undefined
    const front: AcpFront = new AcpFront({
      bin: deps.options.agyBin,
      args,
      idleReleaseMinutes: deps.options.idleReleaseMinutes ?? 0,
      log: deps.log,
      hasActiveTurns: (): boolean => (entry?.inFlight ?? 0) > 0 || deps.hasTurnForFront(front),
      onNotification: deps.onNotification,
      onRequest: deps.onRequest,
      onReset: () => deps.onFrontReset(front),
      onIdleClosed: () => {
        if (this.entries.get(key) !== entry) return
        this.entries.delete(key)
        // Drop the agy session mapping so a later front doesn't inherit this one's sessions.
        deps.onFrontReset(front)
        if (!agent) return
        const removal: Promise<void> = this.files
          .remove(agent)
          .then(
            () => undefined,
            () => undefined,
          )
          .finally(() => {
            if (this.removing.get(key) === removal) this.removing.delete(key)
          })
        this.removing.set(key, removal)
      },
    })
    entry = { key, agent, front, inFlight: 0 }
    this.entries.set(key, entry)
    return entry
  }
}
