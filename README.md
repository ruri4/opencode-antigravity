# opencode-antigravity

Use Google Antigravity (`agy acp`) inside [OpenCode](https://opencode.ai) as a thin client. Antigravity stays the agent (sign-in, loop, built-in tools, conversation history); OpenCode is the UI.

> [!WARNING]
> Not made, endorsed, or supported by Google. Built to stay within Google's [Antigravity Additional Terms](https://antigravity.google/terms/) and [FAQ](https://antigravity.google/docs/faq) (updated 1 December 2026), but Google decides how its terms apply. Use at your own risk.

## Staying within the terms

Google's terms allow wrapping the unmodified `agy` harness over supported interfaces (such as ACP) and prohibit extracting credentials or using Antigravity as a raw model proxy for an external agent loop.

| Rule | What the plugin does |
| --- | --- |
| Unmodified `agy acp` | Runs your installed `agy acp` binary. Never reads or forwards OAuth tokens. |
| Antigravity runs the loop | Sends no OpenCode tools as model tools; Antigravity's own loop decides every tool call. Optional `opencodeTools` exposes OpenCode's tools as a standard MCP server. |
| Antigravity owns history | Sends only the new prompt and reopens conversations via ACP resume—never replays history. Sessions with unseen history (another model, fork, lost conversation) are refused. |
| Not a raw model backend | Titles, compaction summaries, and one-off generations never reach Antigravity; automatic retries are off. |

For an external agent loop on Gemini, use a Gemini API key from Google AI Studio instead.

## Requirements

- OpenCode 2.4+
- [Antigravity CLI](https://antigravity.google) (`agy`) 1.5.10+, signed in (`agy` or `agy acp --login`)

The plugin checks `PATH`, `~/.local/bin`, and `~/.gemini/antigravity-cli/bin` (override with `agyBin` or `OPENCODE_AGY_BIN`).

## Install

Add the plugin to `~/.config/opencode/opencode.jsonc` (or `.opencode/opencode.jsonc`):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/path/to/opencode-antigravity"],
}
```

Your account's models appear under `antigravity/<model>` with thinking levels as variants:

```sh
opencode models | grep antigravity
opencode run -m antigravity/gemini-4-neon#low "hello"
```

## Use

Pick an `antigravity/…` model on a new session before sending the first message. Each OpenCode session maps to one Antigravity conversation (visible in `agy`'s history; deleting the OpenCode session only removes the mapping).

- **Models:** switching between Antigravity models/thinking levels mid-session works; switching to a non-Antigravity model and back is refused.
- **Agents:** each OpenCode agent `<id>` runs its own `agy acp --agent opencode-<id>` process using a temporary generated file at `~/.gemini/config/agents/opencode-<id>/agent.md` (with the OpenCode agent's prompt). Generated files are removed when idle or on exit, and stale ones are cleaned up on startup. Unmarked files at that path are never overwritten. Because Antigravity locks an agent when a conversation starts, switching OpenCode agents mid-session is refused—start a new session or switch back. Passing `--agent <name>` in `agyArgs` opts out of generated files and uses that Antigravity agent for all sessions.
- **Approvals & questions:** when using `opencodeTools`, your normal OpenCode permission rules apply (`read`, `edit`, `shell`, etc.). If Antigravity's own built-in tools ask for approval instead (e.g. with `opencodeTools` off), they route through OpenCode under `action: "antigravity"` and `resource: "<kind>:<subject>"`. Multiple-choice questions appear as OpenCode forms.

### OpenCode tools (`opencodeTools`, off by default)

Exposes OpenCode's tools (built-ins and configured MCP servers) to Antigravity over a local MCP server. Calls execute inside OpenCode under your OpenCode permission rules; Antigravity's own approval prompt for these calls is auto-accepted so you aren't prompted twice.

- **Default (`true`):** per-session local HTTP MCP server (uses `agy acp --process-per-session`, tools loaded lazily).
- **Eager (`{ "eager": true }`):** one shared local MCP server (`127.0.0.1:47821`) written atomically into `~/.gemini/config/mcp_config.json` and removed on exit. Needs no per-session worker processes (one process per active agent) and exposes tools directly as `mcp_opencode_<tool>`. Note: stores a plain-text bearer token in `mcp_config.json`, and an abrupt crash can leave the entry until the next clean exit.
- **Per-agent access:** OpenCode enforces tool permissions at call time; if an agent's permissions allow no OpenCode tools, MCP is disabled for its generated agent file.
- **Limits:** large tool catalogs are trimmed to `directBudget` (default `30000` chars) with `tool_search` and `tool_call` always available; Antigravity times out individual MCP calls after ~180s.

### Options

```jsonc
{
  "plugins": [
    {
      "package": "/path/to/opencode-antigravity",
      "options": {
        "agyBin": "~/.local/bin/agy",     // explicit agy path
        "agyArgs": ["--sandbox"],          // extra agy acp flags (--agent overrides generated agents)
        "mode": "accept-edits",            // default, accept-edits, auto, or plan
        "idleReleaseMinutes": 30,          // stop idle agent fronts after N minutes (0 = never)
        "opencodeTools": {                 // boolean or filter object
          "include": ["*"],
          "exclude": [],
          "directBudget": 30000,
          "eager": true,
          "port": 47821,
          "mcpConfigPath": "~/.gemini/config/mcp_config.json",
        },
      },
    },
  ],
}
```

Set `OPENCODE_AGY_DEBUG=1` to log diagnostics to stderr.

## Limitations

- Background work Antigravity does between turns isn't streamed live; it appears on the next turn.
- Messages sent mid-turn queue for the next turn rather than steering live.
- Forked sessions cannot continue in Antigravity (history is never replayed).
- `/compact` only trims OpenCode's local view; Antigravity compacts on its own.
- Weekly quota limits fail with "Antigravity quota exhausted" (check `agy usage`).

## Development

```sh
bun install
bun test          # runs against test/mock-agy (no quota used)
bun run typecheck
```

## License

MIT
