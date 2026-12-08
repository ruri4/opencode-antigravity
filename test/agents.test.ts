import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  AgentFiles,
  antigravityAgentName,
  evaluateRuleEffect,
  hasGeneratedMarker,
  isToolPermitted,
  matchPattern,
  type PermissionRule,
  permittedTools,
  renderAgentFile,
  toolPermissionAction,
  UnmanagedAgentFileError,
} from "../src/agents.ts"

const dirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "agy-agents-"))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

const rule = (action: string, resource: string, effect: PermissionRule["effect"]): PermissionRule => ({ action, resource, effect })

/** The ruleset an OpenCode orchestrator agent runs with. */
const orchestratorRules: PermissionRule[] = [
  rule("*", "*", "deny"),
  rule("read", "*", "ask"),
  rule("edit", "*", "ask"),
  rule("shell", "*", "allow"),
  rule("shell", "ls *", "deny"),
  rule("question", "*", "allow"),
  rule("skill", "*", "allow"),
  rule("subagent", "build/explore/review", "allow"),
  rule("browser", "*", "deny"),
  rule("skill", "browser", "deny"),
]

const allToolIds = ["read", "edit", "write", "patch", "shell", "question", "skill", "subagent", "glob", "grep", "browser"]

describe("tool permission actions", () => {
  test("file tools collapse to edit", () => {
    expect(toolPermissionAction("edit")).toBe("edit")
    expect(toolPermissionAction("write")).toBe("edit")
    expect(toolPermissionAction("patch")).toBe("edit")
    expect(toolPermissionAction("shell")).toBe("shell")
    expect(toolPermissionAction("browser")).toBe("browser")
  })
})

describe("matchPattern", () => {
  test("normalizes separators and escapes metacharacters", () => {
    expect(matchPattern("src/a.ts", "src/*")).toBe(true)
    expect(matchPattern("src\\a.ts", "src/*")).toBe(true)
    expect(matchPattern("a.ts", "a.ts")).toBe(true)
    expect(matchPattern("axts", "a.ts")).toBe(false)
    expect(matchPattern("ls", "l?")).toBe(true)
  })

  test("a trailing \" *\" matches with and without arguments", () => {
    expect(matchPattern("ls", "ls *")).toBe(true)
    expect(matchPattern("ls -la", "ls *")).toBe(true)
    expect(matchPattern("lsof", "ls *")).toBe(false)
  })
})

describe("rule evaluation", () => {
  test("the last matching rule wins", () => {
    const laterDeny = [rule("read", "*", "allow"), rule("*", "*", "deny")]
    expect(evaluateRuleEffect(laterDeny, "read", "src/a.ts")).toBe("deny")

    const laterAllow = [rule("*", "*", "deny"), rule("read", "*", "allow")]
    expect(evaluateRuleEffect(laterAllow, "read", "src/a.ts")).toBe("allow")

    const shadowed = [rule("shell", "*", "allow"), rule("shell", "rm *", "deny")]
    expect(evaluateRuleEffect(shadowed, "shell", "rm -rf x")).toBe("deny")
    expect(evaluateRuleEffect(shadowed, "shell", "ls")).toBe("allow")
  })

  test("tool-level checks follow the same backwards scan", () => {
    expect(isToolPermitted([rule("read", "*", "allow"), rule("*", "*", "deny")], "read")).toBe(false)
    expect(isToolPermitted([rule("*", "*", "deny"), rule("read", "*", "allow")], "read")).toBe(true)
    expect(isToolPermitted([rule("shell", "*", "allow"), rule("shell", "rm *", "deny")], "shell")).toBe(true)
  })

  test("later narrower denies do not shadow glob allows", () => {
    const globAllow = [rule("*", "*", "deny"), rule("read", "src/*", "allow"), rule("read", "src/?", "deny")]
    expect(isToolPermitted(globAllow, "read")).toBe(true)

    const literalShadowed = [rule("*", "*", "deny"), rule("read", "src/a.ts", "allow"), rule("read", "src/*", "deny")]
    expect(isToolPermitted(literalShadowed, "read")).toBe(false)
  })

  test("no rules means ask, which still offers the tool", () => {
    expect(evaluateRuleEffect([], "read", "x")).toBe("ask")
    expect(isToolPermitted([], "read")).toBe(true)
    expect(permittedTools([], allToolIds)).toEqual(allToolIds)
  })

  test("orchestrator ruleset permits its own tools and denies the rest", () => {
    const permitted = permittedTools(orchestratorRules, allToolIds)
    expect(permitted).toEqual(["read", "edit", "write", "patch", "shell", "question", "skill", "subagent"])
    expect(permitted).not.toContain("glob")
    expect(permitted).not.toContain("grep")
    expect(permitted).not.toContain("browser")
  })

  test("deny-all ruleset permits nothing", () => {
    expect(permittedTools([rule("*", "*", "deny")], allToolIds)).toEqual([])
  })
})

describe("agent names and rendering", () => {
  test("maps and sanitizes ids", () => {
    expect(antigravityAgentName("orchestrator")).toBe("opencode-orchestrator")
    expect(antigravityAgentName("a:b")).toBe("opencode-a-b")
    expect(antigravityAgentName("a/b")).toBe("opencode-a-b")
    expect(antigravityAgentName("a\\b")).toBe("opencode-a-b")
    expect(() => antigravityAgentName("..")).toThrow()
    expect(() => antigravityAgentName("a..b")).toThrow()
    expect(() => antigravityAgentName("  ")).toThrow()
  })

  test("rejects newlines and other control characters", () => {
    expect(() => antigravityAgentName("a\nb")).toThrow()
    expect(() => antigravityAgentName("a\rb")).toThrow()
    expect(() => antigravityAgentName("a\x00b")).toThrow()
    expect(() => antigravityAgentName("a\x7fb")).toThrow()
  })

  test("renders a marked frontmatter and the exact system body", () => {
    const content = renderAgentFile({ id: "orchestrator", system: "You are the orchestrator." }, { inheritMcp: true, pid: 42 })
    expect(hasGeneratedMarker(content)).toBe(true)
    expect(content).toContain("pid=42")
    expect(content).toContain("name: opencode-orchestrator")
    expect(content).toContain("mainAgent: true")
    expect(content).toContain("subagent: false")
    expect(content).toContain("hidden: true")
    expect(content).toContain("excludeDefaultComponents: true")
    expect(content).toContain("inheritMcp: true")
    expect(content.endsWith("You are the orchestrator.\n")).toBe(true)
  })

  test("omits the body entirely when system is absent", () => {
    const content = renderAgentFile({ id: "plain" }, { inheritMcp: false })
    const body = content.split("---\n").slice(2).join("---\n")
    expect(body).toBe("")
    expect(content.endsWith("---\n")).toBe(true)
  })
})

describe("AgentFiles lifecycle", () => {
  test("ensure writes a marked file and skips an unchanged rewrite", async () => {
    const agentsDir = tempDir()
    const files = new AgentFiles({ agentsDir, pid: 7 })
    const first = await files.ensure({ id: "orchestrator", system: "Body.\n" }, ["read", "shell"])
    expect(first).toMatchObject({ name: "opencode-orchestrator", inheritMcp: true, changed: true })
    expect(existsSync(first.path)).toBe(true)
    const written = readFileSync(first.path, "utf8")
    expect(hasGeneratedMarker(written)).toBe(true)
    expect(written.endsWith("Body.\n")).toBe(true)

    const second = await files.ensure({ id: "orchestrator", system: "Body.\n" }, ["read", "shell"])
    expect(second.changed).toBe(false)
    expect(files.hasOwned("orchestrator")).toBe(true)
    expect(files.ownedIds()).toEqual(["orchestrator"])
  })

  test("ensure sets inheritMcp false when no tool is permitted", async () => {
    const agentsDir = tempDir()
    const files = new AgentFiles({ agentsDir })
    const result = await files.ensure({ id: "locked", permissions: [rule("*", "*", "deny")] }, ["read", "shell"])
    expect(result.inheritMcp).toBe(false)
    expect(readFileSync(result.path, "utf8")).toContain("inheritMcp: false")
  })

  test("ensure refuses to clobber an unmarked file", async () => {
    const agentsDir = tempDir()
    const dir = path.join(agentsDir, "opencode-orchestrator")
    mkdirSync(dir, { recursive: true })
    const file = path.join(dir, "agent.md")
    writeFileSync(file, "hand written\n")
    const files = new AgentFiles({ agentsDir })
    let error: unknown
    try {
      await files.ensure({ id: "orchestrator" }, [])
    } catch (err) {
      error = err
    }
    expect(error).toBeInstanceOf(UnmanagedAgentFileError)
    expect((error as UnmanagedAgentFileError).filePath).toBe(file)
    expect((error as Error).message).toContain(file)
    expect(readFileSync(file, "utf8")).toBe("hand written\n")
    expect(files.hasOwned("orchestrator")).toBe(false)
  })

  test("remove and removeAll delete generated files and their empty dirs", async () => {
    const agentsDir = tempDir()
    const files = new AgentFiles({ agentsDir })
    const one = await files.ensure({ id: "one" }, [])
    const two = await files.ensure({ id: "two" }, [])
    expect(await files.remove("one")).toBe(true)
    expect(existsSync(one.path)).toBe(false)
    expect(existsSync(path.dirname(one.path))).toBe(false)
    expect(await files.remove("one")).toBe(false)

    await files.removeAll()
    expect(existsSync(two.path)).toBe(false)
    expect(files.ownedIds()).toEqual([])
  })

  test("remove refuses an unmarked file", async () => {
    const agentsDir = tempDir()
    const dir = path.join(agentsDir, "opencode-kept")
    mkdirSync(dir, { recursive: true })
    const file = path.join(dir, "agent.md")
    writeFileSync(file, "hand written\n")
    const files = new AgentFiles({ agentsDir })
    expect(await files.remove("kept")).toBe(false)
    expect(existsSync(file)).toBe(true)
  })

  test("cleanupStale removes only marked opencode dirs", async () => {
    const agentsDir = tempDir()
    const marked = path.join(agentsDir, "opencode-stale")
    mkdirSync(marked, { recursive: true })
    writeFileSync(path.join(marked, "agent.md"), renderAgentFile({ id: "stale" }, { inheritMcp: false }))

    const unmarked = path.join(agentsDir, "opencode-manual")
    mkdirSync(unmarked, { recursive: true })
    writeFileSync(path.join(unmarked, "agent.md"), "hand written\n")

    const user = path.join(agentsDir, "orchestrator")
    mkdirSync(user, { recursive: true })
    writeFileSync(path.join(user, "agent.md"), "user agent\n")

    const files = new AgentFiles({ agentsDir })
    expect(await files.cleanupStale()).toEqual(["opencode-stale"])
    expect(existsSync(marked)).toBe(false)
    expect(readFileSync(path.join(unmarked, "agent.md"), "utf8")).toBe("hand written\n")
    expect(readFileSync(path.join(user, "agent.md"), "utf8")).toBe("user agent\n")
  })

  test("cleanupStale keeps directories owned by the active instance", async () => {
    const agentsDir = tempDir()
    const files = new AgentFiles({ agentsDir })
    const mine = await files.ensure({ id: "mine" }, [])
    const stale = path.join(agentsDir, "opencode-stale")
    mkdirSync(stale, { recursive: true })
    writeFileSync(path.join(stale, "agent.md"), renderAgentFile({ id: "stale" }, { inheritMcp: false }))

    expect(await files.cleanupStale()).toEqual(["opencode-stale"])
    expect(existsSync(mine.path)).toBe(true)
    expect(existsSync(stale)).toBe(false)
  })

  test("cleanupStale on a missing directory is a no-op", async () => {
    const files = new AgentFiles({ agentsDir: path.join(tempDir(), "absent") })
    expect(await files.cleanupStale()).toEqual([])
  })
})
