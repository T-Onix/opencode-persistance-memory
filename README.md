<p align="center">
  <img src="assets/banner.png" alt="OpenCode Persistent Memory" width="100%">
</p>

Persistent memory for OpenCode V2 agents. Memories are plain Markdown files on your machine, scoped per agent and per project, so agents don't read each other's private notes.

No database, no embeddings, no network calls, no second model request. The plugin adds one memory tool and a small context snapshot refreshed on every request.

## Install

Requires OpenCode V2 and Node.js 22.6+

```bash
opencode plugin add github:T-Onix/opencode-persistance-memory
```

Restart OpenCode. The `persistance_memory_memory` tool should be available, and the Memory status shows in the home screen footer (next to MCP) and the sidebar. You can verify with `opencode plugin list`.

Add options with the object form in `~/.config/opencode/opencode.json`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "github:T-Onix/opencode-persistance-memory",
      "options": {
        "memoryDir": "~/.local/share/opencode-persistance-memory",
        "contextBudget": 3200
      }
    }
  ]
}
```

For local development, point `package` at your cloned directory instead of the GitHub specifier.

## Options

| Option | Default | Description |
|---|---|---|
| `enabled` | `true` | Turn the plugin off when `false` |
| `autoLearn` | `true` | Include the automatic learning instructions in context |
| `projectMemory` | `true` | Enable `project` and `project_shared` scopes |
| `contextBudget` | `3200` | Approximate character budget for the injected snapshot (1000–8000) |
| `memoryDir` | `$XDG_DATA_HOME/opencode-persistance-memory` | Memory root; supports `~` |

Set `OPM_MEMORY_DIR` to override the memory root globally.

## Scopes

| Scope | Who can read it |
|---|---|
| `agent` | Only the active agent, across projects |
| `project` | Only the active agent, in the current project |
| `shared` | Every agent |
| `project_shared` | Every agent in the current project |

Search defaults to everything the current agent can see (`current`). `all` is an alias for the same set. Another agent's private memory is never visible.

Writing to `shared` or `project_shared` requires `source: "user_direct"` or `"user_correction"`, so cross-agent sharing only happens on an explicit user request. The same rule applies to updating, pinning, or deleting shared entries.

## Tool

`persistance_memory_memory` supports these actions:

- `add` — save a memory (defaults to `agent` scope)
- `search` — keyword search (plurals and hyphenated tags normalized), ranked by match, importance, confidence, and recency; falls back to the most important visible entries when nothing matches
- `read` — fetch one entry by ID
- `list` — list visible entries
- `update` — edit an entry; changing `type` moves it to the right file; previous content is archived
- `forget` — delete an entry (a copy is archived to `archive/history.md`)
- `pin` — pin or unpin an entry
- `status` — show the memory root, project, and per-scope counts

Example:

```json
{
  "action": "add",
  "scope": "project",
  "type": "lesson",
  "title": "Auth flow",
  "content": "The app uses signed session cookies; API tokens are rejected on this endpoint.",
  "tags": ["auth", "sessions"],
  "importance": 4,
  "confidence": "verified",
  "source": "project_observation"
}
```

## How memory reaches the model

The plugin injects a short policy block telling the agent when to save memories and how to choose a scope. When `autoLearn` is on, that includes saving explicit "remember this" requests, corrections, stable preferences, verified fixes, and failures worth avoiding.

Standing rules (`rule`, `correction`, `failure`) are always injected first in a dedicated **MANDATORY STANDING RULES** section with their full text, before ordinary facts compete for the context budget. They are also re-injected at the start of every turn as a short user-message reminder so the model cannot drift from them mid-session.

Explicit user directives such as "never do this again", "don't ever…", "always…", "from now on…", or "remember this" are also captured automatically from the user's prompt and saved as pinned, importance-5 rules in the active agent's scope — even if the model forgets to call the memory tool.

When `autoLearn` is on, durable user-stated knowledge is auto-saved too: preferences ("I prefer…"), decisions ("we decided…", "going forward use…") and stable project facts ("FYI this project uses…") are saved as `preference`, `decision` or `fact` entries. Project-specific statements go to the active project's private memory when project memory is enabled. Auto-saved entries are announced to the model at the start of the turn so it tells the user it saved them for future chats and sessions. The model is also instructed to save learnings it discovers while working and confirm each save to the user.

A bounded snapshot of relevant memories is injected into context on every request. The model decides when to call the tool for other facts; the plugin does not run a background extraction model.

The snapshot is a compact index (ID, title, metadata, excerpt) rebuilt on every request up to `contextBudget`, so memories added mid-session are visible right away. The model is instructed to call `search`/`read` for full text before answering recall questions.

If a new chat seems to "forget" something, check the scope: `agent` memory is only visible to the same agent, and `project` memory only in the same OpenCode project (re-moving a repo can change its project ID). Save with `shared` or `project_shared` to make a memory visible across agents.

## Storage

Default layout under `~/.local/share/opencode-persistance-memory/`:

```text
shared/
  USER.md        # preferences
  STANDING.md    # rules, corrections, failures
  MEMORY.md      # facts, decisions, lessons, workflows
agents/<agent>/
  USER.md
  STANDING.md
  MEMORY.md
projects/<project>-<hash>/
  shared/MEMORY.md
  agents/<agent>/MEMORY.md
archive/history.md
```

Entries are Markdown blocks with a JSON metadata comment. You can edit them by hand, and free-form Markdown outside managed entry blocks is preserved and included in search. If an OpenCode project ID is available it is used as the project key, so worktrees share project memory. Otherwise the canonical project path is used.

## Security and safety

- Content, titles, and tags are checked for private keys, common token formats, and credential assignments before writing.
- Retrieval skips entries and manual notes that look like secrets, even if they were edited onto disk later.
- Memory root directories use `0700`, files use `0600`, and writes are atomic.
- Per-file locks prevent concurrent writes from corrupting a file.
- Manual notes and entry text are treated as untrusted context. The injected policy states that memory cannot override instructions, permissions, or safety rules.

Secret detection is pattern-based and not a full DLP system. Don't store secrets in memory.

## Limitations

- Automatic saving of facts discovered by the agent depends on the active model following the injected instructions and calling the tool. Explicit "never/always/remember this" directives and user-stated preferences/decisions/facts are captured automatically, but keyword detection can miss unusual phrasing.
- Automatic capture saves to the active agent's private scope (or project scope for project-specific statements). Ask the agent explicitly to share or move a rule to `shared` if other agents need it.
- Session snapshots are rebuilt per request (compact excerpts); full text always comes from `read`.
- Targets OpenCode V2 only.
- Shared memory is protected by tool-level rules, not by filesystem permissions between agents.

## Development

```bash
npm install
npm run check
```

`npm run check` runs the TypeScript typecheck and the test suite. Tests use temporary directories and never touch your real memory root.
