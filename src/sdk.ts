import type { Bridge } from "./bridge.ts"
import { AntigravityLanguageModel } from "./model.ts"

/** The plugin stores its bridge here so the provider module can find it, however OpenCode loads it. */
export const BRIDGE_KEY = Symbol.for("opencode-antigravity.bridge")

export function getBridge(): Bridge {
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
