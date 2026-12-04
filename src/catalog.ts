import { spawn } from "node:child_process"

/** One OpenCode model per Antigravity base model; thinking levels become OpenCode variants. */
export interface CatalogModel {
  id: string
  name: string
  thoughtLevels: string[]
  context?: number
}

export interface Catalog {
  models: CatalogModel[]
  updated: number
}

const LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"]
const LEVEL_SUFFIX = new RegExp(`^(.+)-(${LEVELS.join("|")})$`)
const NAME_SUFFIX = /^(.+?)\s*\((?:Minimal|Low|Medium|High|XHigh|Extra|Max)\)$/i

/** Parses `agy models` output: one `<id>\t<name>` line per model, levels as id suffixes. */
export function parseModelList(output: string): CatalogModel[] {
  const models = new Map<string, CatalogModel>()
  for (const raw of output.split("\n")) {
    const line = raw.trim()
    if (!line.includes("\t")) continue
    const [id, ...rest] = line.split("\t")
    const name = rest.join("\t").trim()
    if (!id || !/^[a-z0-9][a-z0-9._-]*$/i.test(id)) continue
    const match = LEVEL_SUFFIX.exec(id)
    const base = match ? match[1]! : id
    const level = match ? match[2]! : undefined
    const entry = models.get(base) ?? { id: base, name: NAME_SUFFIX.exec(name)?.[1] ?? name, thoughtLevels: [] }
    if (level && !entry.thoughtLevels.includes(level)) entry.thoughtLevels.push(level)
    models.set(base, entry)
  }
  for (const model of models.values()) {
    model.thoughtLevels.sort((a, b) => LEVELS.indexOf(a) - LEVELS.indexOf(b))
  }
  return [...models.values()]
}

/** Runs `agy models`. It lists the signed-in account's models without starting a conversation. */
export function listModels(bin: string, timeoutMs = 30_000): Promise<CatalogModel[]> {
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, ["models"], { stdio: ["ignore", "pipe", "pipe"], env: process.env, windowsHide: true })
    let out = ""
    let err = ""
    proc.stdout.setEncoding("utf8").on("data", (c: string) => (out += c))
    proc.stderr.setEncoding("utf8").on("data", (c: string) => (err += c))
    const timer = setTimeout(() => {
      proc.kill("SIGTERM")
      reject(new Error("agy models timed out"))
    }, timeoutMs)
    proc.on("error", (e) => {
      clearTimeout(timer)
      reject(e)
    })
    proc.on("exit", (code) => {
      clearTimeout(timer)
      const models = parseModelList(out)
      if (code === 0 && models.length > 0) return resolve(models)
      reject(new Error(`agy models failed (exit ${code}): ${(err || out).trim().slice(0, 400)}`))
    })
  })
}

export function defaultContext(id: string): number {
  return id.startsWith("gemini") ? 1_048_576 : 200_000
}
