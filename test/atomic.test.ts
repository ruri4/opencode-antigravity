import { afterEach, describe, expect, test } from "bun:test"
import { chmod, lstat, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { atomicUpdateJson, atomicUpdateText, ConcurrentWriteError, ParseFileError } from "../src/atomic.ts"

const dirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "agy-atomic-"))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true })
})

async function tempFiles(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter((entry) => entry.endsWith(".tmp"))
}

describe("writeFileAtomic", () => {
  test("creates a new file in nested missing directories and leaves no temp files", async () => {
    const dir = await tempDir()
    const file = path.join(dir, "a", "b", "c", "config.json")
    const written = await atomicUpdateJson(file, () => ({ hello: "world" }))
    expect(written).toBe(true)
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ hello: "world" })
    expect(await tempFiles(path.dirname(file))).toEqual([])
  })

  test("preserves the permissions of an existing file", async () => {
    const dir = await tempDir()
    const file = path.join(dir, "secret.json")
    await writeFile(file, `${JSON.stringify({ a: 1 }, null, 2)}\n`)
    await chmod(file, 0o600)

    const written = await atomicUpdateJson(file, (current) => ({ ...current, b: 2 }))
    expect(written).toBe(true)
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ a: 1, b: 2 })
  })

  test("writes through a symlink and keeps the link itself intact", async () => {
    const dir = await tempDir()
    const target = path.join(dir, "target.json")
    const link = path.join(dir, "link.json")
    await writeFile(target, `${JSON.stringify({ a: 1 }, null, 2)}\n`)
    await symlink(target, link)

    const written = await atomicUpdateJson(link, (current) => ({ ...current, b: 2 }))
    expect(written).toBe(true)
    expect(JSON.parse(await readFile(target, "utf8"))).toEqual({ a: 1, b: 2 })
    expect((await lstat(link)).isSymbolicLink()).toBe(true)
  })

  test("writes through a chain of broken symlinks and leaves every link intact", async () => {
    const dir = await tempDir()
    const a = path.join(dir, "a.json")
    const b = path.join(dir, "b.json")
    const final = path.join(dir, "missing", "file.json")
    await symlink("b.json", a)
    await symlink(path.join("missing", "file.json"), b)

    const written = await atomicUpdateJson(a, () => ({ hello: "chain" }))
    expect(written).toBe(true)
    expect(JSON.parse(await readFile(final, "utf8"))).toEqual({ hello: "chain" })
    expect((await lstat(a)).isSymbolicLink()).toBe(true)
    expect((await lstat(b)).isSymbolicLink()).toBe(true)
    expect(await tempFiles(dir)).toEqual([])
  })

  test("throws ELOOP on a cyclic symlink instead of spinning", async () => {
    const dir = await tempDir()
    const a = path.join(dir, "a.json")
    const b = path.join(dir, "b.json")
    await symlink("b.json", a)
    await symlink("a.json", b)

    let error: unknown
    try {
      await atomicUpdateJson(a, () => ({ loop: true }))
    } catch (err) {
      error = err
    }

    expect((error as NodeJS.ErrnoException)?.code).toBe("ELOOP")
  })

  test("cleans up the temp file when beforeRename throws", async () => {
    const dir = await tempDir()
    const file = path.join(dir, "config.json")
    await writeFile(file, `${JSON.stringify({ a: 1 }, null, 2)}\n`)

    const boom = new Error("boom")
    let error: unknown
    try {
      await atomicUpdateJson(file, (current) => ({ ...current, b: 2 }), {
        beforeRename: () => {
          throw boom
        },
      })
    } catch (err) {
      error = err
    }

    expect(error).toBe(boom)
    expect(await tempFiles(dir)).toEqual([])
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ a: 1 })
  })
})

describe("atomicUpdateJson no-op", () => {
  test("does not touch the file when the transform returns undefined", async () => {
    const dir = await tempDir()
    const file = path.join(dir, "config.json")
    const original = `${JSON.stringify({ a: 1 }, null, 2)}\n`
    await writeFile(file, original)
    const past = new Date(Date.now() - 60_000)
    await utimes(file, past, past)
    const before = await stat(file)

    const written = await atomicUpdateJson(file, () => undefined)
    const after = await stat(file)

    expect(written).toBe(false)
    expect(await readFile(file, "utf8")).toBe(original)
    expect(after.mtimeMs).toBe(before.mtimeMs)
  })

  test("does not rewrite identical content", async () => {
    const dir = await tempDir()
    const file = path.join(dir, "config.json")
    const original = `${JSON.stringify({ a: 1 }, null, 2)}\n`
    await writeFile(file, original)
    const past = new Date(Date.now() - 60_000)
    await utimes(file, past, past)
    const before = await stat(file)

    const written = await atomicUpdateText(file, (current) => current ?? undefined)
    const after = await stat(file)

    expect(written).toBe(false)
    expect(after.mtimeMs).toBe(before.mtimeMs)
    expect(await tempFiles(dir)).toEqual([])
  })
})

describe("parse failures", () => {
  test("throws ParseFileError and leaves corrupted content untouched", async () => {
    const dir = await tempDir()
    const file = path.join(dir, "broken.json")
    const corrupted = "{ this is not json"
    await writeFile(file, corrupted)

    let error: unknown
    try {
      await atomicUpdateJson(file, (current) => ({ ...current, added: true }))
    } catch (err) {
      error = err
    }

    expect(error).toBeInstanceOf(ParseFileError)
    expect((error as ParseFileError).filePath).toBe(file)
    expect((error as ParseFileError).message).toContain(file)
    expect(await readFile(file, "utf8")).toBe(corrupted)
    expect(await tempFiles(dir)).toEqual([])
  })

  test("rejects non-object JSON such as [] and null", async () => {
    const dir = await tempDir()
    const file = path.join(dir, "list.json")
    for (const raw of ["[]", "null"]) {
      await writeFile(file, raw)
      let error: unknown
      try {
        await atomicUpdateJson(file, () => ({ ok: true }))
      } catch (err) {
        error = err
      }
      expect(error).toBeInstanceOf(ParseFileError)
      expect(await readFile(file, "utf8")).toBe(raw)
    }
  })
})

describe("empty files", () => {
  test("treats an empty file as {} and reports no change for an equivalent object", async () => {
    const dir = await tempDir()
    const file = path.join(dir, "empty.json")
    await writeFile(file, "")

    const written = await atomicUpdateJson(file, (current) => ({ ...current }))

    expect(written).toBe(false)
    expect(await readFile(file, "utf8")).toBe("")
  })
})

describe("optimistic concurrency", () => {
  test("retries after an external write and merges cleanly", async () => {
    const dir = await tempDir()
    const file = path.join(dir, "config.json")
    await writeFile(file, `${JSON.stringify({ a: 1 }, null, 2)}\n`)

    let interfered = false
    const written = await atomicUpdateJson(
      file,
      (current) => ({ ...current, b: 2 }),
      {
        beforeRename: async () => {
          if (interfered) return
          interfered = true
          await writeFile(file, `${JSON.stringify({ a: 1, c: 3 }, null, 2)}\n`)
        },
      },
    )

    expect(written).toBe(true)
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ a: 1, b: 2, c: 3 })
    expect(await tempFiles(dir)).toEqual([])
  })

  test("throws ConcurrentWriteError when every attempt loses the race", async () => {
    const dir = await tempDir()
    const file = path.join(dir, "config.json")
    await writeFile(file, `${JSON.stringify({ a: 1 }, null, 2)}\n`)

    let external = 0
    let error: unknown
    try {
      await atomicUpdateJson(
        file,
        (current) => ({ ...current, mine: true }),
        {
          retries: 2,
          beforeRename: async () => {
            external += 1
            await writeFile(file, `${JSON.stringify({ external }, null, 2)}\n`)
          },
        },
      )
    } catch (err) {
      error = err
    }

    expect(error).toBeInstanceOf(ConcurrentWriteError)
    expect((error as Error).message).toContain(file)
    expect(await tempFiles(dir)).toEqual([])
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ external: 3 })
  })
})
