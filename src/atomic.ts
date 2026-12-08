import { randomBytes } from "node:crypto"
import { lstat, mkdir, open, readFile, readlink, realpath, rename, stat, unlink } from "node:fs/promises"
import path from "node:path"

export class ConcurrentWriteError extends Error {
  readonly filePath: string
  constructor(filePath: string, attempts: number) {
    super(`Concurrent writes detected for ${filePath} after ${attempts} attempt(s)`)
    this.name = "ConcurrentWriteError"
    this.filePath = filePath
  }
}

export class ParseFileError extends Error {
  filePath: string
  constructor(filePath: string, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    super(`Failed to parse ${filePath}: ${detail}`)
    this.name = "ParseFileError"
    this.filePath = filePath
    this.cause = cause
  }
}

export interface AtomicEditOptions {
  /** Retries after the first attempt loses a concurrent write race. */
  retries?: number
  /** Mode used when creating a new file; an existing file's mode is preserved. */
  mode?: number
  /** Hook invoked right before the re-read check and rename. */
  beforeRename?: () => Promise<void> | void
}

const isEnoent = (err: unknown): boolean =>
  typeof err === "object" && err !== null && (err as NodeJS.ErrnoException).code === "ENOENT"

const realpathOrNull = (target: string): Promise<string | null> => realpath(target).catch(() => null)

const isMissingPath = (err: unknown): boolean => {
  const code = typeof err === "object" && err !== null ? (err as NodeJS.ErrnoException).code : undefined
  return code === "ENOENT" || code === "ENOTDIR"
}

/** Realpath the deepest existing ancestor, then re-append the still-missing segments. */
async function realpathAncestor(target: string): Promise<string> {
  let dir = path.dirname(path.resolve(target))
  const missing = [path.basename(target)]
  for (;;) {
    try {
      return path.join(await realpath(dir), ...missing)
    } catch (err) {
      // Only a missing path means "walk up"; anything else (EACCES, ELOOP, ...) is a real failure.
      if (!isMissingPath(err)) throw err
    }
    const parent = path.dirname(dir)
    if (parent === dir) return path.resolve(target)
    missing.unshift(path.basename(dir))
    dir = parent
  }
}

/** Best-effort directory fsync; some platforms/filesystems reject it (EINVAL/EPERM/EISDIR/EBADF). */
async function syncDir(dir: string): Promise<void> {
  try {
    const fh = await open(dir, "r")
    try {
      await fh.sync()
    } finally {
      await fh.close()
    }
  } catch {
    // Ignored: the write itself already succeeded.
  }
}

async function readTextOrNull(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8")
  } catch (err) {
    if (isEnoent(err)) return null
    throw err
  }
}

async function existingModeFor(target: string): Promise<number | undefined> {
  try {
    return (await stat(target)).mode & 0o777
  } catch (err) {
    if (isEnoent(err)) return undefined
    throw err
  }
}

/** Resolve the real file a write should replace, following chains of broken symlinks. */
export async function resolveTargetPath(filePath: string): Promise<string> {
  const origin = path.resolve(filePath)
  let current = origin
  for (let hop = 0; hop < 40; hop++) {
    const real = await realpathOrNull(current)
    if (real !== null) return real
    const info = await lstat(current).catch((err) => {
      if (!isEnoent(err)) throw err
      return null
    })
    if (info === null || !info.isSymbolicLink()) return realpathAncestor(current)
    // Resolve the link's parent first so `..` in a relative target is applied to the real directory.
    const parent = await realpath(path.dirname(current))
    current = path.resolve(parent, await readlink(current))
  }
  const loopError: NodeJS.ErrnoException = new Error(`ELOOP: too many symbolic links while resolving ${origin}`)
  loopError.code = "ELOOP"
  throw loopError
}

type WriteOptions = { mode?: number; expectedContent?: string | null; beforeRename?: () => Promise<void> | void }

export async function writeFileAtomic(filePath: string, content: string, options?: WriteOptions): Promise<boolean> {
  const target = await resolveTargetPath(filePath)
  const dir = path.dirname(target)
  await mkdir(dir, { recursive: true })
  const existingMode = await existingModeFor(target)
  const tmpPath = path.join(dir, `.${path.basename(target)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`)
  let tmpExists = false
  try {
    const fh = await open(tmpPath, "wx", existingMode ?? options?.mode ?? 0o644)
    tmpExists = true
    try {
      await fh.writeFile(content, "utf8")
      await fh.sync()
      if (existingMode !== undefined) await fh.chmod(existingMode)
    } finally {
      await fh.close()
    }
    if (options?.beforeRename) await options.beforeRename()
    if (options?.expectedContent !== undefined) {
      const current = await readTextOrNull(target)
      if (current !== options.expectedContent) {
        await unlink(tmpPath)
        tmpExists = false
        return false
      }
    }
    await rename(tmpPath, target)
    tmpExists = false
    await syncDir(dir)
    return true
  } catch (err) {
    if (tmpExists) {
      try {
        await unlink(tmpPath)
      } catch {
        // Best effort: the temp file may already be gone.
      }
    }
    throw err
  }
}

export async function atomicUpdateText(
  filePath: string,
  transform: (current: string | null) => string | undefined,
  options?: AtomicEditOptions,
): Promise<boolean> {
  const attempts = Math.max(0, options?.retries ?? 4) + 1
  for (let attempt = 0; attempt < attempts; attempt++) {
    const target = await resolveTargetPath(filePath)
    const current = await readTextOrNull(target)
    const next = transform(current)
    if (next === undefined || next === current) return false
    const written = await writeFileAtomic(target, next, {
      mode: options?.mode,
      expectedContent: current,
      beforeRename: options?.beforeRename,
    })
    if (written) return true
  }
  throw new ConcurrentWriteError(filePath, attempts)
}

function parseJsonObject<T>(filePath: string, raw: string | null): T {
  if (raw === null || raw.trim() === "") return {} as T
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new ParseFileError(filePath, err)
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ParseFileError(filePath, new TypeError("expected a JSON object"))
  }
  return parsed as T
}

/** Read/modify/write JSON with optimistic concurrency; returns false when nothing changed. */
export async function atomicUpdateJson<T extends Record<string, unknown> = Record<string, unknown>>(
  filePath: string,
  transform: (current: T) => T | undefined,
  options?: AtomicEditOptions,
): Promise<boolean> {
  return atomicUpdateText(
    filePath,
    (raw) => {
      const blank = raw === null || raw.trim() === ""
      const next = transform(parseJsonObject<T>(filePath, raw))
      if (next === undefined) return undefined
      const serialized = `${JSON.stringify(next, null, 2)}\n`
      return serialized === (blank ? "{}\n" : raw) ? undefined : serialized
    },
    options,
  )
}
