import type { Plugin } from "@opencode/plugin"
import { Bridge, type BridgeOptions } from "./bridge.ts"
import { type Catalog, type CatalogModel, defaultContext, listModels } from "./catalog.ts"
import { KIND_HEADER, PROVIDER_ID } from "./model.ts"
import { BRIDGE_KEY, createAntigravity, sessionBridges } from "./sdk.ts"
import { ToolRunner } from "./tools.ts"

const PACKAGE = "aisdk:" + new URL("./sdk.ts", import.meta.url).href

/** Used until `agy models` has run once. Refreshed in the background on every start. */
const FALLBACK: CatalogModel[] = [
  { id: "gemini-4-neon", name: "Gemini 4 Neon", thoughtLevels: ["low", "medium", "high", "xhigh"] },
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", thoughtLevels: ["low", "medium", "high"] },
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", thoughtLevels: ["low", "medium", "high"] },
]

function toModelInfo(model: CatalogModel) {
  return {
    id: model.id,
    modelID: model.id,
    providerID: PROVIDER_ID,
    name: model.name,
    capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
    variants: model.thoughtLevels.map((level) => ({ id: level, settings: { thoughtLevel: level } })),
    time: { released: 0 },
    cost: [],
    status: "active",
    enabled: true,
    limit: { context: model.context ?? defaultContext(model.id), output: 0 },
  }
}

function lastUserText(messages: any[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message?.role !== "user") continue
    const content = message.content
    if (typeof content === "string") return content
    if (Array.isArray(content)) return content.map((p: any) => (p?.type === "text" ? p.text : "")).join("\n")
  }
  return ""
}

export default {
  id: "opencode-antigravity",
  async setup(ctx) {
    const options = (ctx.options ?? {}) as BridgeOptions
    const log = (message: string, extra?: Record<string, unknown>) => {
      if (process.env.OPENCODE_AGY_DEBUG) console.error(`[opencode-antigravity] ${message}`, extra ?? "")
    }

    const toolFilter = typeof options.opencodeTools === "object" ? options.opencodeTools : {}
    const runner = options.opencodeTools ? new ToolRunner(ctx as any, toolFilter, log) : undefined
    const bridge = new Bridge(ctx as any, options, log, runner && {
      catalog: () => runner.catalog(),
      list: () => runner.list(),
      call: (sessionID, agent, name, args, signal) => runner.call(sessionID, agent, name, args, signal),
    })
    ;(globalThis as Record<symbol, unknown>)[BRIDGE_KEY] = bridge
    await bridge.cleanupStaleAgents().catch((error) => log("could not clean up stale agent files", { error: String(error) }))

    // Cache the model list per agy binary, so different installs (or a test stand-in) don't mix.
    let binary: string | undefined
    try {
      binary = bridge.binary
    } catch (error) {
      log("agy not found", { error: String(error) })
    }
    const catalogKey = `catalog/${binary ?? "none"}`
    const stored = (await ctx.storage.get(catalogKey)) as Catalog | undefined
    const state: { catalog: Catalog } = { catalog: { models: FALLBACK, updated: 0 } }
    if (stored?.models?.length) state.catalog = stored
    else if (binary) {
      // First start with this agy: wait briefly for the real list so the model picker is right.
      try {
        state.catalog = { models: await listModels(binary, 15_000), updated: Date.now() }
        await ctx.storage.set(catalogKey, state.catalog as any)
      } catch (error) {
        log("could not list Antigravity models", { error: String(error) })
      }
    }

    await ctx.provider.transform((editor) => {
      editor.add({
        info: {
          id: PROVIDER_ID,
          name: "Antigravity",
          activation: "enabled",
          package: PACKAGE,
          // Antigravity can run long tools without streaming anything; don't time those out.
          settings: { timeout: false, headerTimeout: false, chunkTimeout: false },
        } as any,
        models: state.catalog.models.map(toModelInfo) as any,
      })
    })

    // Supply the model directly. OpenCode's dynamic loader would also find createAntigravity in
    // sdk.ts through the file:// package, so either path ends up with the same model.
    await ctx.aisdk.hook(
      "sdk",
      (event) => {
        if (event.package !== PACKAGE || event.sdk) return
        event.sdk = createAntigravity(event.options)
      },
      { providerID: PROVIDER_ID },
    )

    await ctx.agent.transform(() => {
      void bridge.syncAgentFiles().catch((error) => log("could not sync agent files", { error: String(error) }))
    })

    // --- thin-client hooks -----------------------------------------------------------------

    // Tell the model which kind of request this is; only "primary" (the agent loop) is served.
    // This runs in the instance of the session's own location, so record that its bridge serves the
    // session: the bridge's tools and permission requests belong to that location.
    await ctx.session.hook(
      "model.request",
      (event) => {
        event.headers[KIND_HEADER] = event.kind
        sessionBridges().set(event.sessionID, bridge)
        // Auxiliary requests (titles, compaction, ...) may carry a different agent; keep the session's.
        if (event.kind === "primary") bridge.setAgent(event.sessionID, event.agent)
      },
      { providerID: PROVIDER_ID },
    )

    // Antigravity owns the system prompt and the agent loop: send neither the system prompt nor tools
    // as model tools. (With `opencodeTools`, OpenCode's tools reach Antigravity as an MCP server.)
    await ctx.session.hook(
      "context",
      (event) => {
        bridge.setAgent(event.sessionID, event.agent)
        event.system = []
        event.tools = {}
      },
      { providerID: PROVIDER_ID },
    )

    // Titles never cost an Antigravity request: use Antigravity's own title or the first prompt line.
    await ctx.session.hook(
      "title",
      (event) => {
        event.result = bridge.titleFor(event.sessionID, lastUserText(event.messages as any[]))
      },
      { providerID: PROVIDER_ID },
    )

    // Antigravity compacts its own context. Never send OpenCode's transcript for a summary.
    await ctx.session.hook(
      "compaction",
      (event) => {
        event.result = {
          summary:
            "Antigravity keeps the full conversation and compacts it on its own. This marker only trims OpenCode's local view; nothing was sent to Antigravity.",
        }
      },
      { providerID: PROVIDER_ID },
    )

    // Retrying would resend the prompt to a conversation that may already contain it.
    await ctx.session.hook(
      "retry",
      (event) => {
        event.decision = { retry: false }
      },
      { providerID: PROVIDER_ID },
    )

    // --- events ------------------------------------------------------------------------------

    const events = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: ["form.replied", "form.cancelled", "session.deleted"],
          signal: events.signal,
        }) as AsyncIterable<any>) {
          if (event.type === "form.replied") bridge.resolveForm(event.data.id, event.data.answer)
          else if (event.type === "form.cancelled") bridge.resolveForm(event.data.id, undefined)
          else if (event.type === "session.deleted") {
            const sessionID = event.data?.sessionID ?? event.data?.id ?? event.data?.info?.id
            if (typeof sessionID === "string") {
              await bridge.forgetSession(sessionID)
              if (sessionBridges().get(sessionID) === bridge) sessionBridges().delete(sessionID)
            }
          }
        }
      } catch (error) {
        if (!events.signal.aborted) log("event subscription ended", { error: String(error) })
      }
    })()

    // --- catalog refresh -------------------------------------------------------------------

    const save = async (models: CatalogModel[]) => {
      const next: Catalog = { models, updated: Date.now() }
      if (JSON.stringify(next.models) === JSON.stringify(state.catalog.models)) return
      state.catalog = next
      await ctx.storage.set(catalogKey, next as any)
      await ctx.provider.reload()
    }

    bridge.onContextSize = (model, size) => {
      const base = state.catalog.models.find((m) => m.id === model || model.startsWith(`${m.id}-`))
      if (!base || base.context === size) return
      void save(state.catalog.models.map((m) => (m === base ? { ...m, context: size } : m))).catch((error) =>
        log("could not save context size", { error: String(error) }),
      )
    }

    void (async () => {
      if (!binary || state.catalog.updated > Date.now() - 60_000) return
      try {
        const fresh = await listModels(binary)
        const known = new Map(state.catalog.models.map((m) => [m.id, m.context]))
        await save(fresh.map((m) => ({ ...m, context: known.get(m.id) })))
      } catch (error) {
        log("could not refresh the Antigravity model list", { error: String(error) })
      }
    })()

    return async () => {
      events.abort()
      await bridge.dispose()
      const global = globalThis as Record<symbol, unknown>
      if (global[BRIDGE_KEY] === bridge) delete global[BRIDGE_KEY]
      for (const [sessionID, owner] of sessionBridges()) if (owner === bridge) sessionBridges().delete(sessionID)
    }
  },
} satisfies Plugin.Plugin
