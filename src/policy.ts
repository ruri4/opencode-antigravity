/**
 * Thin-client policy.
 *
 * Google's Antigravity Additional Terms (updated 1 December 2026) allow running the unmodified
 * Antigravity harness through its supported interfaces, including wrapping it with a third-party UI
 * over the Agent Client Protocol. They prohibit using Antigravity credentials outside the official
 * runtime and repurposing the harness as a raw model proxy for an external agent loop.
 *
 * This plugin therefore keeps Antigravity in charge of everything that makes it an agent:
 *
 * - `agy acp` owns the sign-in. The plugin never reads, stores or forwards OAuth tokens.
 * - Antigravity owns the system prompt. OpenCode's system prompt, agent instructions, AGENTS.md,
 *   skills and MCP servers are never sent.
 * - Antigravity owns the tools and the agent loop. OpenCode's tools are never offered as model tools,
 *   so OpenCode's loop never drives Antigravity; Antigravity's own tool calls are shown in OpenCode as
 *   provider-executed tool parts that OpenCode does not run. The opt-in `opencodeTools` option adds
 *   OpenCode's tools to Antigravity as an MCP server (a supported extension mechanism); Antigravity's
 *   loop decides when to call them.
 * - Antigravity owns the conversation history. Only the new user prompt is sent. Earlier messages,
 *   compaction summaries or another model's history are never replayed.
 * - Antigravity is not a raw inference backend. Auxiliary requests (titles, compaction summaries,
 *   `session.generate`) never reach it, and requests without a new user prompt are refused.
 */

export class ThinClientPolicyError extends Error {
  constructor(reason: string) {
    super(`Antigravity: ${reason}`)
    this.name = "ThinClientPolicyError"
  }
}

export const AUXILIARY_REFUSED =
  "refusing an auxiliary request (title, summary or one-off generation). Antigravity is an agent harness, not a raw inference backend."

export const NO_NEW_PROMPT_REFUSED = "refusing a request without a new user prompt. Send a message to continue."

export const REPLAY_REFUSED =
  "this OpenCode session already has history that Antigravity never saw (another model, a fork, or a lost Antigravity conversation). The plugin never replays history into Antigravity. Start a new session and pick an Antigravity model before the first message."

export const RESUME_FAILED =
  "the Antigravity conversation behind this session could not be reopened, and the plugin never replays history into Antigravity. Start a new session."

export function agentSwitchRefused(from: string, to: string): string {
  return `Antigravity binds an agent persona when a session starts and cannot switch from "${from}" to "${to}" mid-session. Start a new session or switch back to "${from}".`
}
