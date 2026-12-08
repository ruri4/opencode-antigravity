import type { Bridge } from "./bridge.ts"
import { AntigravityLanguageModel } from "./model.ts"

/**
 * OpenCode loads the plugin once per location, and each instance has its own bridge (its tools and
 * permission service belong to that location). The provider module is shared, so the plugin stores
 * its bridges here, however OpenCode loads it.
 */
export const BRIDGE_KEY = Symbol.for("opencode-antigravity.bridge")
export const SESSION_BRIDGES_KEY = Symbol.for("opencode-antigravity.session-bridges")

type Registry = Record<symbol, unknown>

/** Which bridge serves which session: the one from the session's own location. */
export function sessionBridges(): Map<string, Bridge> {
  const registry = globalThis as Registry
  return (registry[SESSION_BRIDGES_KEY] ??= new Map<string, Bridge>()) as Map<string, Bridge>
}

/** The bridge of the session's location. Falls back to the most recently loaded bridge. */
export function getBridge(sessionID?: string): Bridge {
  const own = sessionID ? sessionBridges().get(sessionID) : undefined
  if (own) return own
  const bridge = (globalThis as Record<symbol, Bridge | undefined>)[BRIDGE_KEY]
  if (!bridge) throw new Error("The opencode-antigravity plugin is not loaded. Add it to `plugins` in opencode.json(c).")
  return bridge
}

/**
 * AI SDK provider factory. OpenCode resolves the provider's `aisdk:file://.../sdk.ts` package to
 * this export (the first export whose name starts with `create`).
 */
export function createAntigravity(_options: Record<string, unknown> = {}) {
  return {
    specificationVersion: "v3" as const,
    languageModel: (modelId: string) => new AntigravityLanguageModel(modelId, getBridge),
  }
}
