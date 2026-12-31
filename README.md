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

- `add` — save a memory immediately as active (defaults to `agent` scope); pass `ttl` (`30m`, `2h`, `1d`, or `session`) to save it as temporary memory
- `search` — keyword search (plurals and hyphenated tags normalized), ranked by match, importance, confidence, recency, and exact-phrase matches; supports `type` and `tags` filters (all listed tags must match); falls back to the most important visible entries when nothing matches
- `read` — fetch one entry by ID
- `list` — list visible entries; supports `type` and `tags` filters; temporary entries are marked with their expiry
- `update` — edit an entry; changing `type` moves it to the right file; previous content is archived
- `forget` — delete an entry (a copy is archived to `archive/history.md`; secret-like fields are redacted)
- `pin` — pin or unpin an entry
- `status` — show the memory root, project, and per-scope counts

## Saving behavior

All memories — tool writes, rules, shared entries, and auto-captured entries — are saved as `active` immediately. There is no pending review queue. When the plugin auto-captures something from a prompt, it adds a small notice at the start of the turn so the agent briefly tells the user it remembered it in persistent memory. `pending` and `rejected` statuses in existing files are still recognized for compatibility; a missing status means `active`.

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

## Temporary memory

Use temporary memory for scratch facts, in-progress findings, and anything the user asks to keep only for a while. It uses the same scopes, files, and tool, plus an optional `ttl`:

- `ttl: "30m"` (also `s`, `m`, `h`, `d`, `w`, `ms`; capped at 30 days) — expires at that time
- `ttl: "session"` — cleared automatically when the session finishes its task (the `experimental.idle` hook) or when the session ends
- Prompts starting with `!temp <text>`, `!temp 2h: <text>`, or natural requests like "save this for temp memory: …" and "remember this temporarily for this task: …" are captured automatically with the active agent's private scope (project scope for project-specific statements)

Expired temporary entries are hidden immediately from search, list, read, snapshot, status, and overview. A background sweep (throttled on context builds, on session idle, and on writes to the same file) removes them from disk and records an `expire` / `session-end` entry with secret redaction in `archive/history.md`. Temporary entries never enter the MANDATORY STANDING RULES section, even if typed as a rule; they appear in their own **TEMPORARY MEMORY** section with their expiry, so they can never masquerade as durable instructions. `status` and the TUI show the active temporary count, and clearing session-scoped entries yields a brief notice at the next step.

## How memory reaches the model

The plugin injects a short policy block telling the agent when to save memories and how to choose a scope. When `autoLearn` is on, that includes saving explicit "remember this" requests, corrections, stable preferences, verified fixes, and failures worth avoiding. Automatic capture only runs for short prompt directives (up to 400 characters) or prompts explicitly prefixed with `!remember`, and captured entries are saved active immediately with a brief remembered notice.

Standing rules (`rule`, `correction`, `failure`) are always injected first in a dedicated **MANDATORY STANDING RULES** section with their full text, before ordinary facts compete for the context budget. They are exempt from `contextBudget`: rules are never truncated or dropped by the budget, so a long rule list or long ordinary memory cannot push them out. They are also re-injected at the start of every turn as a short user-message reminder even when unchanged, so the model cannot drift from them mid-session. Injected memory tags are neutralized so entry text cannot close the snapshot or rule reminder blocks.

Explicit user directives such as "never do this again", "don't ever…", "always…", "from now on…", "remember this", or `!remember …` are also captured automatically from the user's prompt as active, importance-5 rules in the active agent's scope (project scope for project-specific statements) — even if the model forgets to call the memory tool.

When `autoLearn` is on, durable user-stated knowledge is auto-saved too: preferences ("I prefer…"), decisions ("we decided…", "going forward use…") and stable project facts ("FYI this project uses…") are saved as active `preference`, `decision` or `fact` entries. Project-specific statements go to the active project's private memory when project memory is enabled. Auto-saved entries are announced to the model at the start of the turn so it briefly tells the user it remembered them in persistent memory. The model is also instructed to save learnings it discovers while working and confirm each save to the user.

A bounded snapshot of relevant memories is injected into context on every request. The model decides when to call the tool for other facts; the plugin does not run a background extraction model.

The snapshot is a compact index (ID, title, metadata, excerpt) rebuilt on every request up to `contextBudget`, so memories added mid-session are visible right away. Parsed memory files are cached by file metadata and reused until the file changes, so long memory files do not get re-read and re-parsed on every request or on every idle sweep. The model is instructed to call `search`/`read` for full text before answering recall questions.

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

Entries are Markdown blocks with a JSON metadata comment, including an optional `status` (`active`, `pending`, or `rejected`; missing means `active`) and optional temporary fields `expiresAt` (ISO timestamp) and `sessionId` (for session-scoped entries). Entries without those fields are durable. Managed entry content is escaped so literal `<!--` marker text round-trips losslessly. Malformed managed blocks are preserved verbatim and never retrieved as entries. You can edit entries by hand, and free-form Markdown outside managed entry blocks is preserved and included in search. `archive/history.md` is bounded to 256 KB with the oldest records dropped and secret-like archived fields redacted. If an OpenCode project ID is available it is used as the project key, so worktrees share project memory. Otherwise the canonical project path is used.

## Security and safety

- Content, titles, and tags are checked for private keys, common token formats (GitHub, AWS, OpenAI-style, JWT, Slack, Stripe, Google, npm, GitLab, PyPI, Bearer, URL credentials), and credential assignments before writing.
- Retrieval skips entries and manual notes that look like secrets, even if they were edited onto disk later.
- Malformed or unreadable/oversized individual memory files are skipped on reads so one bad file cannot blank other memory.
- Memory root directories use `0700`, files use `0600`, and writes are atomic.
- Per-file locks prevent concurrent writes from corrupting a file.
- Manual notes and entry text are treated as untrusted context. The injected policy states that memory cannot override instructions, permissions, or safety rules.

Secret detection is pattern-based and not a full DLP system. Don't store secrets in memory.

## Limitations

- Automatic saving of facts discovered by the agent depends on the active model following the injected instructions and calling the tool. Explicit "never/always/remember this" directives, `!remember …` prompts, and user-stated preferences/decisions/facts are captured automatically only for short prompts (up to 400 characters) unless prefixed with `!remember`; keyword detection can miss unusual phrasing.
- Auto-captured entries, rules, and shared entries are saved active immediately; there is no manual approval queue. The user only sees a brief remembered notice in the agent's reply.
- Automatic capture saves to the active agent's private scope (or project scope for project-specific statements). Ask the agent explicitly to share or move a rule to `shared` if other agents need it; shared entries still require an explicit user request.
- Session snapshots are rebuilt per request (compact excerpts); full text always comes from `read`.
- Temporary memory expiry is evaluated on read and swept lazily (throttled during context builds, on writes to the same file, and on session idle). If OpenCode stays closed past an expiry, the entry is still hidden on the next read and cleaned up on the first sweep. Task-scoped cleanup ties entries to the creating session ID; subagents or other sessions are unaffected.
- Targets OpenCode V2 only.
- Shared memory is protected by tool-level rules, not by filesystem permissions between agents.

## Development

```bash
npm install
npm run check
```

`npm run check` runs the TypeScript typecheck and the test suite. Tests use temporary directories and never touch your real memory root.
