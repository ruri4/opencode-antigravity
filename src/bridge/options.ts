import type { AcpConnection } from "../acp.ts"
import { type LiveSession, optionFor } from "./types.ts"

/** A config option by category, falling back to its id. */
export function option(live: LiveSession, id: string): any {
  return optionFor(live, id)
}

/** The values a config option accepts, including nested groups. */
export function choices(option: any): string[] {
  const values: string[] = []
  for (const entry of option?.options ?? []) {
    if (typeof entry?.value === "string") values.push(entry.value)
    else for (const nested of entry?.options ?? []) if (typeof nested?.value === "string") values.push(nested.value)
  }
  return values
}

export async function setOption(connection: AcpConnection, live: LiveSession, id: string, value: string) {
  const config = option(live, id)
  if (!config || config.currentValue === value) return
  const result = await connection.request("session/set_config_option", {
    sessionId: live.agySessionId,
    configId: config.id,
    value,
  })
  if (Array.isArray(result?.configOptions)) live.configOptions = result.configOptions
  else config.currentValue = value
}

/** Selects the requested model and thinking level, or throws with the account's alternatives. */
export async function applyModel(connection: AcpConnection, live: LiveSession, model: string, thoughtLevel?: string) {
  const modelOption = option(live, "model")
  if (modelOption) {
    const available = choices(modelOption)
    // Some accounts only list level-suffixed ids (gemini-4-neon-high) instead of base id + level.
    const suffixed = thoughtLevel ? `${model}-${thoughtLevel}` : undefined
    if (available.includes(model) || available.length === 0) {
      await setOption(connection, live, "model", model)
    } else if (suffixed && available.includes(suffixed)) {
      await setOption(connection, live, "model", suffixed)
      return
    } else {
      throw new Error(`Antigravity does not offer model ${model} for this account (available: ${available.join(", ")})`)
    }
  }
  if (!thoughtLevel) return
  const levelOption = option(live, "thought_level")
  if (!levelOption) return
  const levels = choices(levelOption)
  if (levels.length > 0 && !levels.includes(thoughtLevel)) {
    throw new Error(`Antigravity model ${model} has no ${thoughtLevel} level (available: ${levels.join(", ")})`)
  }
  await setOption(connection, live, "thought_level", thoughtLevel)
}
