# mycode

A custom terminal coding agent built on the [Claude Agent SDK](https://platform.claude.com/docs/en/agent-sdk/overview). You get the same engine as Claude Code (file editing, Bash, search, subagents, MCP, CLAUDE.md) behind your own CLI, with your own tools, prompt, UI and permission rules.

## Setup

```sh
npm install
npm run build
npm link                       # puts `mycode` on your PATH
```

Then sign in from inside mycode with `/login` (Claude subscription, Anthropic Console or SSO; Codex too if installed). It runs the `claude` CLI's own sign-in, which opens the browser; mycode stores no credentials. `/account` shows who is signed in. An `ANTHROPIC_API_KEY` in the environment still works and takes precedence over `/login`.

Requires Node 18.14+. During development, `npm run dev -- [args]` runs the TypeScript directly.

## Use

```sh
mycode                         # full-screen UI (restores your repos and sessions)
mycode ~/code/api ~/code/web   # one repo tab per folder
mycode --codex                 # this folder's session runs Codex instead of Claude
mycode "add tests for utils"   # open with a first prompt
mycode -p "summarize src/"     # one-shot: print the answer and exit (pipe-friendly)
mycode --classic               # the simple line-based REPL
mycode --fresh                 # don't restore saved tabs
```

### Repos and sessions

Tabs are **repos**. Inside each repo you can run any number of **sessions** (Claude or Codex conversations), listed in the sidebar, so ten agents across three repos are still three tabs.

```
 ✻ mycode │▎ 1 api ⠧2 ?1 │  2 web ●1 │  3 infra ○ │ + ctrl+t       ← tabs = repos, with session counts
  › fix the flaky retry test                         │ ◆ api  ⎇ main
                                                     │ SESSIONS 4            ctrl+n new
 ⏺ Edit(src/retry.ts)                                │ ▸⠧ fix flaky retry     cl⎇
     - await sleep(10)                               │  ? refactor db layer   cx⎇   ← waiting for you
     + await sleep(backoff(attempt))                 │  ⠧ write tests         cl⎇
   ⎿  Updated                                        │  ● explain auth        cl    ← finished
                                                     │ THIS SESSION  Claude · accept edits · 23%
╭─ Claude · api › fix flaky retry ⎇ ─────────────────────────────────────────╮
│ › Ask Claude…  @ files · ! shell · / commands                                │
╰──────────────────────────────────────────────────────────────────────────────╯
```

- **New session** (`ctrl+n`): pick Claude or Codex; by default it works **in the repo folder**, so the edits you approve land straight in your checkout. Choose "its own git worktree" to give it a separate branch that can't clash with other sessions.
- **Commits only when you ask**: Claude edits the working tree and never runs `git commit`/`push`/`merge`/`rebase` unless your latest message asks it to commit or push (e.g. `/commit`, "commit đi"); anything else is refused. In the default mode every edit asks for your approval first.
- **Code blocks** in answers are drawn in a box with a `⧉ click to copy` label: click anywhere on the block to copy its code. `/copy code` copies the last code block of the last answer, `/copy code 2` the second.
- **Background task** (`/bg write tests for utils`): starts a session in its own worktree without opening it. When it finishes you get a notification and a summary card.
- **Finish a worktree session**: `/diff` shows everything it changed, `/merge` commits it and merges the branch into the main checkout (aborted cleanly on conflicts), `/discard` deletes it. `ctrl+w` offers the same three choices.
- **Split view** (`F3` or `/split`): the repo's sessions in panes, two across on a wide terminal and up to four in a grid. Each pane has its own input box (drafts are kept per session) and shows its own permission questions; the highlighted pane is the one you type in. Click another pane (or `ctrl+↑/↓`) to switch. `F3` again goes back to one session.
- **Overview** (`ctrl+o`): every session of every repo, sorted *needs you → working → done → idle*, with time, cost and the last message; Enter jumps there.
- **Status everywhere**: session icons `⠧` working, `?` needs your answer, `●` finished while you were away, `✗` error; repo tabs show the counts; the footer tells you when another session needs you; desktop notifications for background sessions.
- **Open repos** (`ctrl+t`): search your repos (found under ~/Documents, ~/code, ~/projects…, plus recent folders) or type a path.
- **Everything is saved** in `~/.mycode/tabs.json` and reopens with its history next time; `/sessions` resumes any earlier Claude session in the folder.
- **Claude and Codex together**: sessions of both kinds live side by side in a repo; `/agent codex` switches the current one.

### Keys

| Key | Action |
|---|---|
| `ctrl+o` / `F2` | overview of all sessions |
| `F3` · `/split` | split view: up to 4 sessions of this repo side by side (click a pane to type there) |
| `ctrl+n` · `ctrl+w` | new session in this repo · close session |
| `ctrl+↑/↓` · `alt+↑/↓` | previous / next session in this repo |
| `ctrl+t` | open another repo as a tab |
| `alt+1…9` · `alt+←/→` · `ctrl+pgup/pgdn` | switch repo tab |
| `ctrl+p` | command palette |
| `enter` · `alt+enter` / `ctrl+j` | send (queues if busy) · new line |
| `shift+tab` | cycle mode (Claude: ask / accept edits / auto / plan · Codex: sandbox) |
| `esc` · `ctrl+c` | interrupt (ctrl+c twice on an empty prompt quits) |
| `pgup/pgdn` · mouse wheel · `end` | scroll · follow |
| `ctrl+b` · `ctrl+r` · `ctrl+g` | sidebar · show thinking · edit prompt in $EDITOR |
| `@path` · `!cmd` · `/cmd` · `tab` | attach file · run shell · command · complete |
| `?` / `F1` | help |

### Mouse

| Click | Does |
|---|---|
| a repo tab · `+ ctrl+t` · `✻ mycode` | switch repo · open a repo · overview |
| a session in the sidebar · `+ new` · `overview` | switch session · new session · overview |
| a file under CHANGES | its whole diff (vs HEAD, or vs where the worktree started) |
| a tool line in the chat (`⏺ Edit(…)`, `⏺ Bash(…)`, …) | that edit's full diff, or the command's full output |
| a code block in an answer | copy its code to the clipboard |
| a `$ command` block · `✻ Thinking` | full shell output · show/hide thinking |
| an option in a dialog or picker | choose it (click outside a dialog closes it) |
| the mode in the footer · `ctrl+o overview` · `ctrl+p commands` · `? help` | cycle mode · open them |

The wheel scrolls the chat (and moves the selection in pickers). Mouse capture means you hold **Shift** to select text; turn capture off in the palette (`ctrl+p` → Mouse) if you prefer.

### Commands

`/new` `/bg <task>` `/open [dir]` `/overview` `/close` `/merge` `/discard` `/diff [file]` `/agent claude|codex` `/split` `/rename` `/model` `/mode` `/plan` `/sessions` `/undo` (Claude) `/changes` `/context` `/copy [code [n]]` `/save [file]` `/clear` `/thinking` `/cost` `/login` `/logout` `/account` `/exit`, the shortcuts `/review` `/commit` `/test` `/explain …` `/fix …` (add your own in config), and anything else is passed to Claude Code (e.g. `/compact`, your `.claude/commands`).

Worktrees live in `~/.mycode/worktrees/<repo>/` on branches named `mycode/<agent>-<id>`.

Codex tabs run `codex exec --json` per turn and resume the same thread; Codex has no per-tool approvals there, so its modes are sandbox levels (`workspace-write`, `read-only`, full access via `/mode`).

## Configure

`~/.mycode/config.json` (global), overridden by `./.mycode.json` (per project):

```json
{
  "name": "mycode",
  "model": "sonnet",
  "permissionMode": "default",
  "appendSystemPrompt": "Prefer pnpm. Always run the tests after editing.",
  "allowedTools": ["Read", "Glob", "Grep", "mcp__mycode__*", "Bash(git status:*)", "Bash(npm test:*)"],
  "disallowedTools": ["WebFetch"],
  "loadProjectSettings": true,
  "maxTurns": 50,
  "maxBudgetUsd": 5,
  "notifyAfterSeconds": 20,
  "showThinking": false,
  "repoRoots": ["~/work"],
  "shortcuts": {
    "deploy": "Build the project and deploy a preview. $ARGS"
  }
}
```

- `appendSystemPrompt` adds to Claude Code's built-in prompt. Set `systemPrompt` instead to replace it entirely (a fully custom agent, but you lose Claude Code's coding guidance).
- `loadProjectSettings` loads `CLAUDE.md`, `.claude/settings.json`, `.claude/commands`, hooks, and MCP servers from `.mcp.json`.

## Add your own tools

Edit `src/tools.ts`. Each tool is a name, description, zod schema, and async handler; the model sees it as `mcp__mycode__<name>`. Three examples ship: `now`, `save_note`, `read_notes`.

```ts
tool(
  "deploy_preview",
  "Deploy the current branch to a preview URL.",
  { branch: z.string() },
  async ({ branch }) => text(await myDeploy(branch)),
),
```

Tools under `mcp__mycode__*` are pre-approved by default. Remove that entry from `allowedTools` if you want to approve each call.

## Where to customize

| File | Change it to… |
|---|---|
| `src/cli.ts` | flags and startup |
| `src/tui/app.ts` | the UI: repos, sessions, layout, keys, commands, overlays |
| `src/tui/workspace.ts` | repo discovery, saved state, git worktrees (merge/discard) |
| `src/tui/tab.ts` | one session: its conversation and how it is rendered |
| `src/agents/*.ts` | the Claude and Codex backends (add another agent here) |
| `src/classic.ts` | the line-based REPL and `-p` mode |
| `src/ui.ts` | colors, how tool calls and results are shown, diffs, the spinner |
| `src/markdown.ts` | how Claude's Markdown is rendered |
| `src/extras.ts` | @mentions, !shell, clipboard, notifications, history, completion |
| `src/checkpoints.ts` | what /undo and /changes track |
| `src/tools.ts` | give the agent new abilities |
| `src/config.ts` | defaults and new settings |
| `package.json` → `bin` | rename the command |

## How it works

The interactive mode keeps one long-lived `query()` and feeds it user messages through an async queue (streaming input mode). That's what makes interrupt, `setModel` and `setPermissionMode` work mid-session. `-p` mode makes one `query()` call with a string prompt. Sessions are saved by the SDK, so `-c`/`-r` resume them.
# myagent_ctl
# myagent_ctl
