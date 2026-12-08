/**
 * OpenCode permission rule evaluation, mirrored exactly.
 *
 * OpenCode keeps a flat list of rules and evaluates the *last* rule that matches an action and a
 * resource (`findLast`). This module reproduces that lookup so the plugin can decide which tools an
 * agent exposes without importing OpenCode internals.
 */

export interface PermissionRule {
  readonly action: string
  readonly resource: string
  readonly effect: "allow" | "deny" | "ask"
}

/** OpenCode folds the file-writing tools into a single permission action. */
export function toolPermissionAction(toolId: string): string {
  return toolId === "edit" || toolId === "write" || toolId === "patch" ? "edit" : toolId
}

/** Glob-ish match where `*` is greedy, `?` is one character, and a trailing ` *` is optional. */
export function matchPattern(subject: string, pattern: string, caseInsensitive = false): boolean {
  const normSubject = subject.replaceAll("\\", "/")
  const normPattern = pattern.replaceAll("\\", "/")
  const optionalTrailingArg = normPattern.endsWith(" *")
  let regex = normPattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", ".")
  if (optionalTrailingArg) regex = regex.replace(/ \.\*$/, "( .*)?")
  return new RegExp(`^${regex}$`, caseInsensitive ? "si" : "s").test(normSubject)
}

/** A resource of `*`, `**`, or `* *` covers every resource. */
export function isWildcardResource(resource: string): boolean {
  return /^\*+(?: \*)?$/.test(resource)
}

/** The effect of the last rule matching both action and resource; `ask` when none does. */
export function evaluateRuleEffect(rules: readonly PermissionRule[], action: string, resource: string): "allow" | "deny" | "ask" {
  for (let i = rules.length - 1; i >= 0; i--) {
    const rule = rules[i]
    if (matchPattern(action, rule.action) && matchPattern(resource, rule.resource)) return rule.effect
  }
  return "ask"
}

/**
 * Whether a tool is permitted overall, without a concrete resource.
 *
 * Mirrors OpenCode's tool-level check: scan backwards, and let a later blanket deny win. `ask` counts
 * as permitted because OpenCode would still offer the tool and prompt on use.
 */
export function isToolPermitted(rules: readonly PermissionRule[], toolId: string): boolean {
  const action = toolPermissionAction(toolId)
  for (let i = rules.length - 1; i >= 0; i--) {
    const rule = rules[i]
    if (!matchPattern(action, rule.action)) continue
    if (rule.effect === "allow" || rule.effect === "ask") {
      if (isWildcardResource(rule.resource)) return true
      // A literal resource can be narrowed by any later deny matching it; a globbed resource is only
      // shadowed by an identical rule (blanket wildcards are caught by the scan itself).
      const hasGlob = rule.resource.includes("*") || rule.resource.includes("?")
      let shadowed = false
      for (let j = i + 1; j < rules.length; j++) {
        const later = rules[j]
        if (later.effect !== "deny" || !matchPattern(action, later.action)) continue
        if (hasGlob ? later.resource === rule.resource : matchPattern(rule.resource, later.resource)) {
          shadowed = true
          break
        }
      }
      if (!shadowed) return true
    }
    // A blanket deny overrides everything earlier under findLast.
    if (rule.effect === "deny" && isWildcardResource(rule.resource)) return false
  }
  // No matching rule: OpenCode defaults to `ask`.
  return true
}

export function permittedTools(rules: readonly PermissionRule[], toolIds: readonly string[]): string[] {
  return toolIds.filter((id) => isToolPermitted(rules, id))
}
