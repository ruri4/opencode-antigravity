# opencode-antigravity

Use Google Antigravity in [OpenCode](https://opencode.ai) as a thin client. The Antigravity CLI (`agy acp`) stays the agent: it owns its sign-in, system prompt, tools, agent loop and conversation history. OpenCode is the frontend: it sends your prompts and shows what Antigravity does.

It is the OpenCode counterpart of [pi-antigravity-thin-client](https://github.com/patlux/pi-antigravity-thin-client) for Pi, and follows the same rules.

> [!WARNING]
> Not made, endorsed or supported by Google. It is built to stay within Google's [Antigravity Additional Terms](https://antigravity.google/terms/) and [FAQ](https://antigravity.google/docs/faq) as updated on 1 December 2026, but Google decides how its terms apply and can change them. Use at your own risk.

## Staying within the terms

The 1 December 2026 terms forbid using Antigravity credentials outside the official runtime and "repurposing the Antigravity harness to act as a raw model proxy for an external agent loop". They permit "running the unmodified Antigravity harness through its supported interfaces, such as wrapping it with a third-party UI (e.g., via agent client protocol)".

| Rule | What the plugin does |
| --- | --- |
| Unmodified `agy acp`, Antigravity's own sign-in | Starts the installed `agy acp`. Never reads, stores or forwards OAuth tokens. |
| Antigravity owns the system prompt | Sends no OpenCode system prompt, agent instructions, `AGENTS.md`, skills or MCP servers (the `context` hook empties them, and the model ignores everything but the new prompt). |
| Antigravity owns the tools and the loop | OpenCode's tools are never offered as model tools, so OpenCode's agent loop never drives Antigravity. Antigravity's tool calls appear in OpenCode as provider-executed tool parts, which OpenCode shows but never runs. With the opt-in `opencodeTools` option, OpenCode's tools reach Antigravity as an MCP server (see [OpenCode tools](#opencode-tools)); Antigravity's own loop still decides when to call them. |
| Antigravity owns the history | Sends only the new user prompt. Continuing a session reopens the Antigravity conversation with ACP `session/resume`, which does not replay history. A session with history Antigravity never saw (another model earlier, a fork, a lost conversation) is refused rather than replayed. |
| Not a raw inference backend | Titles, compaction summaries and `session.generate` never reach Antigravity: titles come from Antigravity's own title or your first line, and compaction only writes a local marker. Requests without a new user prompt are refused, and OpenCode's automatic retries are off for this provider. |

The rules live in `src/policy.ts` and the hooks in `src/index.ts`. `test/bridge.test.ts` checks them against a scripted stand-in for `agy`.

If you want an external agent loop (OpenCode's own tools) on Gemini, Google points to a Gemini API key from Google AI Studio instead.

## Requirements

- OpenCode 2.4 or newer
- [Antigravity CLI](https://antigravity.google) (`agy`) 1.5.10 or newer, signed in (`agy` once interactively, or `agy acp --login`)

The plugin finds `agy` on `PATH`, in `~/.local/bin` and in `~/.gemini/antigravity-cli/bin`. OpenCode's background service can run with a shorter `PATH`; if `agy` lives elsewhere, set the `agyBin` option or `OPENCODE_AGY_BIN`.

## Install

Add the plugin directory to `plugins` in `~/.config/opencode/opencode.jsonc` (or a project's `.opencode/opencode.jsonc`):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/path/to/opencode-antigravity"],
}
```

OpenCode reloads plugins when the config changes. The `antigravity` provider then lists the models your account has (from `agy models`), with Antigravity's thinking levels as variants:

```sh
opencode models | grep antigravity
opencode run -m antigravity/claude-sonnet-5-5#low "Explain this repo"
```

## Use

1. Start a new session and pick an `antigravity/…` model before the first message.
2. Send prompts as usual. Antigravity works in the session's directory.
3. Switching between Antigravity models (or levels) inside a session is fine: it changes the model of the same Antigravity conversation. Switching to a non-Antigravity model and back is refused, because Antigravity would miss what the other model did.

Each OpenCode session maps to one Antigravity conversation, so the conversation also shows up in `agy`'s own history. Deleting the OpenCode session forgets the mapping but leaves Antigravity's conversation alone.

### Approvals and questions

When Antigravity asks for approval (edits and commands in its default mode), the plugin asks OpenCode's permission system with the action `antigravity` and the resource `<kind>:<subject>`, for example `edit:/repo/src/app.ts` or `execute:npm test`. OpenCode allows every action by default, so add rules to be asked:

```jsonc
{
  "permissions": [
    { "action": "antigravity", "resource": "*", "effect": "ask" },
    { "action": "antigravity", "resource": "read:*", "effect": "allow" },
  ],
}
```

"Always allow" saves the pattern `<kind>:*`. When Antigravity asks a multiple-choice question, it appears as an OpenCode form.

### OpenCode tools

With `"opencodeTools": true` the plugin gives Antigravity OpenCode's tools: shell, read/edit/write, glob/grep, question, subagent, skills, websearch/webfetch, the browser, automations, image generation and every MCP server configured in OpenCode (Paper, Executor, …).

- **How:** each session gets a local MCP server (`127.0.0.1`, random port, per-session secret token) passed to `agy acp` in `session/new` and `session/resume`. HTTP MCP servers need `agy acp --process-per-session`, which the plugin adds. Antigravity loads MCP tools lazily by default, so it reaches them through its `call_mcp_tool` wrapper (`ServerName`, `ToolName`, `Arguments`). OpenCode still shows each call under the tool's own name (`shell`, `read`, …), not `call_mcp_tool`.
- **Eager tools (`"eager": true`):** Antigravity registers an MCP tool in its own tool declarations (as `mcp_opencode_<tool>`, callable in one step) only when the server is defined in its `mcp_config.json`. With `eager`, the plugin runs one MCP server on `127.0.0.1` (port `47821`, change it with `port`) for the whole OpenCode process and writes an `opencode` entry for it into `~/.gemini/config/mcp_config.json` (`mcpConfigPath` changes the file), with every directly declared tool marked eager. It passes no per-session server over ACP, and routes each call to its OpenCode session by the conversation ID Antigravity sends with the call. Other servers in the file are kept, and the entry is removed again when OpenCode stops. The entry holds a bearer token in plain text, and `agy` run outside OpenCode sees the server too (and fails to connect to it) while OpenCode is closed after a crash. Without `eager` each session gets its own server and Antigravity loads the tools lazily.
- **System prompt:** the plugin appends a short "OpenCode tools" section to Antigravity's system prompt (`_meta.antigravity.systemPrompt.append` on `session/new` and `session/resume`). It names the `opencode` server, lists the exposed tools and says how to call them, so a custom Antigravity agent doesn't need its own tool instructions.
- **Locations:** OpenCode loads the plugin once per location. Each instance has its own bridge, and a session always uses the bridge of its own location, so its tools run and its permission requests appear where the session lives.
- **Where they run:** inside OpenCode, in the OpenCode session, through the same executors OpenCode's own agent uses. OpenCode's permission rules apply (a `deny` rule blocks the call; `ask` prompts in OpenCode). Antigravity's own approval prompt for these calls is answered automatically so you aren't asked twice.
- **Size limit:** Antigravity keeps only the smallest MCP tools up to a total size and silently drops the rest (measured: about 58,000 characters of declarations). The plugin therefore declares the smallest tools itself, compacted, up to `directBudget` (30,000 characters by default), plus two helpers that are always present: `tool_search` (find tools, read full descriptions and schemas) and `tool_call` (run any tool by name). Every tool stays reachable even when it isn't declared directly.
- **Timeouts:** Antigravity gives one MCP call about 180 seconds. Long shell commands, subagents or a `question` you leave unanswered fail after that.

This goes further than [pi-antigravity-thin-client](https://github.com/patlux/pi-antigravity-thin-client), which never passes Pi's tools to Antigravity. The terms list MCP servers among the supported ways to extend Antigravity, and Antigravity's loop stays in charge, but whether Google sees it that way is Google's call. It is off by default.

```jsonc
{
  "package": "/path/to/opencode-antigravity",
  "options": {
    "opencodeTools": true,
    // or filter by tool ID (`*` wildcards) and set the direct budget:
    // "opencodeTools": { "exclude": ["paper_*"], "directBudget": 20000 },
    // or register the tools eagerly through a fixed local server:
    // "opencodeTools": { "include": ["shell", "read"], "eager": true },
  },
}
```

### Options

```jsonc
{
  "plugins": [
    {
      "package": "/path/to/opencode-antigravity",
      "options": {
        "agyBin": "~/.local/bin/agy",   // explicit agy path (must exist)
        "agyArgs": ["--sandbox"],        // extra flags for agy acp
        "mode": "accept-edits",          // Antigravity mode for new conversations: default, accept-edits, auto, plan
        "idleReleaseMinutes": 30,        // stop an idle agy acp after N minutes (0 = keep running, the default)
        "opencodeTools": false,          // give Antigravity OpenCode's tools over MCP (see above)
      },
    },
  ],
}
```

`OPENCODE_AGY_DEBUG=1` prints the plugin's diagnostics to the OpenCode server's stderr.

## Limitations

- Work Antigravity does on its own between your prompts (finished background tasks, timers, subagent reports) is not shown yet. The next prompt continues the same conversation, so nothing is lost on Antigravity's side.
- Messages typed while a turn runs are delivered as the next turn, not as live steering.
- Forked OpenCode sessions can't continue in Antigravity (the plugin never replays history); start a new session.
- OpenCode's context meter shows Antigravity's reported context fill. Antigravity compacts on its own; OpenCode's `/compact` only trims OpenCode's local view.
- When the weekly quota is used up, the turn fails with "Antigravity quota exhausted". `agy usage` shows what is left per model family.

## How it works

- `src/index.ts` registers the `antigravity` provider (package `aisdk:file://…/src/sdk.ts`), supplies the model through OpenCode's `aisdk` hook, and adds the thin-client session hooks.
- `src/model.ts` is an AI SDK v3 language model. It takes the new user prompt, runs one Antigravity turn and maps ACP `session/update` events to text, reasoning and provider-executed tool parts.
- `src/bridge.ts` keeps one `agy acp` process, maps OpenCode sessions to Antigravity conversations (`session/new`, `session/resume`, `session/set_config_option` for model and thinking level), and routes permission requests and questions to OpenCode.
- `src/acp.ts` is a small JSON-RPC client for `agy acp` over stdio.
- `src/mcp.ts` is a minimal Streamable HTTP MCP server; `src/tools.ts` lists OpenCode's tools (`ctx.tool.list()`, Effect schemas converted to JSON Schema), picks the direct set, and runs calls with the session's ID, agent and current message.

## Development

```sh
bun install
bun test          # runs against test/mock-agy, uses no Antigravity quota
bun run typecheck
```

## License

MIT
