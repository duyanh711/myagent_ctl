# mycode

A terminal workspace for coding agents, built on the [Claude Agent SDK](https://platform.claude.com/docs/en/agent-sdk/overview). You get the same engine as Claude Code (file editing, Bash, search, subagents, MCP, CLAUDE.md) behind your own full-screen UI: several repos as tabs, several Claude or Codex sessions per repo, side by side if you like, with approvals, diffs and commits under your control.

<!-- capture:01-start -->
```text
 ✻ mycode │▎ 1 demo-app ○ │ + ctrl+t
                                                                                   │ ◆ demo-app  ⎇ main
                                                                                   │ ~/demo-app
                                                                                   │
                                                                                   │ SESSIONS 1  + new ctrl+n
                                                                                   │ ▸○ new session                cl
                                                                                   │   ctrl+↑/↓ switch · overview
                                                                                   │
                                                                                   │ THIS SESSION
                             █▀▄▀█ █▄█ █▀▀ █▀█ █▀▄ █▀▀                             │ Claude default
                             █ ▀ █  █  █▄▄ █▄█ █▄▀ ██▄                             │ ask before edits
                                                                                   │ $0.000 · ↑0 ↓0 tokens
                          ◆ Claude in ~/demo-app  ⎇ main                           │
                                                                                   │
     Try "explain this repo" · /review · @src/ · !git status · /bg write tests     │
                                                                                   │
 ctrl+n new session · ctrl+t open repo · ctrl+o overview · ctrl+p commands · ? help│
                                                                                   │
                                                                                   │
                                                                                   │
                                                                                   │
                                                                                   │
                                                                                   │
                                                                                   │
                                                                                   │
                                                                                   │
                                                                                   │
                                                                                   │
╭─ Claude · demo-app › new session ────────────────────────────────────────────────────────────────────────────────────╮
│ › Ask Claude…  @ files · ! shell · / commands                                                                        │
╰──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────╯
 ask before edits (shift+tab)                                                ctrl+o overview · ctrl+p commands · ? help
```
<!-- /capture -->

**Contents**

- [Install](#install)
- [Sign in](#sign-in)
- [Quick start](#quick-start)
- [How to use](#how-to-use)
  - [The screen](#the-screen)
  - [Repos and sessions](#repos-and-sessions)
  - [Talking to the agent](#talking-to-the-agent)
  - [Approvals and modes](#approvals-and-modes)
  - [Reviewing changes](#reviewing-changes)
  - [Commits happen only when you ask](#commits-happen-only-when-you-ask)
  - [Code blocks and copying](#code-blocks-and-copying)
  - [Split view](#split-view)
  - [Worktrees and background tasks](#worktrees-and-background-tasks)
  - [Overview, palette and help](#overview-palette-and-help)
  - [Context, cost and usage limits](#context-cost-and-usage-limits)
  - [Saved state and starting fresh](#saved-state-and-starting-fresh)
  - [One-shot and classic mode](#one-shot-and-classic-mode)
  - [Codex sessions](#codex-sessions)
- [Reference](#reference): [keys](#keys), [mouse](#mouse), [commands](#commands), [command-line flags](#command-line-flags)
- [Configure](#configure)
- [Screenshots](#screenshots)
- [Troubleshooting](#troubleshooting)
- [Develop](#develop)

## Install

Requires Node 18.14+ and the `claude` CLI (Claude Code) for signing in. The `codex` CLI is optional.

```sh
git clone <this repo> && cd myagent_cli
npm install
npm run build
```

Put the `mycode` command on your PATH, either way works:

```sh
npm link                                                   # needs a writable npm prefix (or sudo)
ln -s "$PWD/dist/cli.js" ~/.local/bin/mycode               # no sudo; ~/.local/bin must be on PATH
```

Both point at `dist/`, so after you change the code, `npm run build` is all it takes. Open a new terminal (or run `rehash` in zsh) if the shell still says `command not found`.

## Sign in

Start `mycode` and type `/login`. It runs the `claude` CLI's own sign-in in the terminal, opens the browser, then brings you back; mycode stores no credentials.

| Choice in `/login` | Billing |
|---|---|
| Claude subscription | your Pro / Max / Team / Enterprise plan and its usage limits |
| Anthropic Console | API usage, paid per token from Console credits |
| SSO | your organization's sign-in |

`/account` shows who is signed in, `/logout` signs out. Idle sessions reconnect with the new account right away; a busy one keeps the old account until `/clear`.

An API key in the environment overrides `/login` for that run only:

```sh
ANTHROPIC_API_KEY=sk-ant-... mycode
```

See [usage limits](#context-cost-and-usage-limits) for switching to API billing when the plan runs out.

## Quick start

1. `cd` into a git repo and run `mycode`. The repo opens as a tab with one Claude session.
2. Type what you want, e.g. `explain this repo` or `fix the failing test in tests/test_app.py`, and press Enter.
3. When Claude wants to edit a file or run a command, it asks. Press `y` (or click **Yes**) and the change lands in your working tree.
4. Check the work: the diff is shown in the chat, the sidebar lists changed files (click one for its full diff).
5. When you are happy, type `/commit` (or "commit this"). Nothing is committed before that.

## How to use

### The screen

```
 ✻ mycode │▎ 1 demo-app ○ │ + ctrl+t                        ← tab bar: one tab per repo, + opens another
                                          │ ◆ demo-app ⎇ main ← sidebar (ctrl+b): repo, branch, folder
   conversation                           │ SESSIONS          ← this repo's sessions, click to switch
                                          │ THIS SESSION      ← agent, model, mode, context bar, cost
                                          │ Todos / Changes   ← the agent's todo list, changed files
╭─ Claude · demo-app › new session ──────────────────╮      ← input box: agent · repo › session
│ › Ask Claude…                                      │
╰────────────────────────────────────────────────────╯
 ask before edits (shift+tab)        ctrl+o overview …      ← footer: mode, notices, shortcuts
```

Status icons, used in tabs, the sidebar and pane titles: `⠧` working, `?` waiting for your answer, `●` finished while you were looking elsewhere, `✗` error, `○` idle.

### Repos and sessions

- **Tabs are repos.** `mycode` opens the current folder; `mycode ~/code/api ~/code/web` opens one tab per folder. `ctrl+t` searches your repos (under `~/Documents`, `~/code`, `~/projects`… plus recent folders) or takes a path. Switch tabs with `alt+1…9`, `alt+←/→` or a click.
- **Sessions are conversations** inside a repo, each with its own agent (Claude or Codex), history, mode and model. `ctrl+n` starts one; `ctrl+↑/↓` or a click in the sidebar switches; `/rename` names it; `ctrl+w` closes it.
- **Where a new session works.** In a git repo `ctrl+n` asks:

<!-- capture:02-new-session -->
```text
 ✻ mycode │▎ 1 demo-app ○ │ + ctrl+t
                                                                                   │ ◆ demo-app  ⎇ main
                                                                                   │ ~/demo-app
                                                                                   │
                                                                                   │ SESSIONS 1  + new ctrl+n
                                                                                   │ ▸○ new session                cl
                                                                                   │   ctrl+↑/↓ switch · overview
     ╭─ Where should it work? ────────────────────────────────────────────────────────────────────────────────────╮
     │ › type to filter                                                                                           │
     │ ────────────────────────────────────────────────────────────────────────────────────────────────────────── │
     │ ❯ The repo folder (default)  approved edits go straight into the repo · nothing is committed               │
     │   Its own git worktree  new branch · no clashes with other sessions · /merge when done                     │
     │ ↑↓ select · enter open · esc cancel                                                                        │
     ╰────────────────────────────────────────────────────────────────────────────────────────────────────────────╯
     Try "explain this repo" · /review · @src/ · !git status · /bg write tests     │
                                                                                   │
 ctrl+n new session · ctrl+t open repo · ctrl+o overview · ctrl+p commands · ? help│
                                                                                   │
                                                                                   │
                                                                                   │
                                                                                   │
                                                                                   │
                                                                                   │
                                                                                   │
                                                                                   │
                                                                                   │
                                                                                   │
                                                                                   │
╭─ Claude · demo-app › new session ────────────────────────────────────────────────────────────────────────────────────╮
│ › Ask Claude…  @ files · ! shell · / commands                                                                        │
╰──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────╯
 ask before edits (shift+tab)                                                ctrl+o overview · ctrl+p commands · ? help
```
<!-- /capture -->

  - **The repo folder** (default): approved edits go straight into your checkout, the same files you see in your editor.
  - **Its own git worktree**: a separate folder and branch, so parallel sessions cannot overwrite each other. See [worktrees](#worktrees-and-background-tasks).

### Talking to the agent

| Type | What happens |
|---|---|
| plain text + `enter` | sent to the agent. While it is busy, the message is queued and sent when it finishes |
| `alt+enter` or `ctrl+j` | new line in the prompt |
| `@path` | attaches a file (or lists a folder) in the message; `tab` completes paths |
| `!command` | runs a shell command in the session's folder and shows the output; it is shared with the agent in your next message |
| `/command` | a mycode command (see [commands](#commands)); anything mycode does not know, such as `/compact` or your `.claude/commands`, is passed to Claude Code |
| `↑` / `↓` | prompt history |
| `ctrl+g` | write the prompt in `$EDITOR` |
| `esc` | interrupt the agent; then tell it what to do instead |

Built-in shortcuts expand to full prompts: `/review` (review uncommitted changes), `/commit`, `/test` (run and fix tests), `/explain <thing>`, `/fix <problem>`. Add your own in [config](#configure).

### Approvals and modes

`shift+tab` (or a click on the mode in the footer) cycles the mode of the current Claude session; `/mode` picks one from a list.

| Mode | Edits | Commands |
|---|---|---|
| **ask before edits** (default) | asks you first | asks you first |
| **⏵⏵ accept edits** | applied without asking | asks you first |
| **⏵⏵ auto mode** | a classifier approves safe actions and asks you about the rest | same |
| **⏸ plan mode** | read-only: Claude explores and writes a plan, then asks whether to start | read-only |
| **⚠ bypass permissions** | everything is approved (via `/mode` only) | everything |

<!-- capture:05-auto-mode -->
```text
 ✻ mycode │▎ 1 demo-app ○2 │ + ctrl+t
                                                                                   │ ◆ demo-app  ⎇ main
                                                                                   │ ~/demo-app
                                                                                   │
                                                                                   │ SESSIONS 2  + new ctrl+n
                                                                                   │  ○ new session                cl
                                                                                   │ ▸○ write tests                cl
                                                                                   │   ctrl+↑/↓ switch · overview
                                                                                   │
                             █▀▄▀█ █▄█ █▀▀ █▀█ █▀▄ █▀▀                             │ THIS SESSION
                             █ ▀ █  █  █▄▄ █▄█ █▄▀ ██▄                             │ Claude default
                                                                                   │ ⏵⏵ auto mode
                          ◆ Claude in ~/demo-app  ⎇ main                           │ $0.000 · ↑0 ↓0 tokens
                                                                                   │
     Try "explain this repo" · /review · @src/ · !git status · /bg write tests     │
                                                                                   │
 ctrl+n new session · ctrl+t open repo · ctrl+o overview · ctrl+p commands · ? help│
                                                                                   │
                                                                                   │
                                                                                   │
                                                                                   │
                                                                                   │
                                                                                   │
                                                                                   │
                                                                                   │
                                                                                   │
                                                                                   │
                                                                                   │
╭─ Claude · demo-app › write tests ────────────────────────────────────────────────────────────────────────────────────╮
│ › Ask Claude…  @ files · ! shell · / commands                                                                        │
╰──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────╯
 ⏵⏵ auto mode (shift+tab)                                                    ctrl+o overview · ctrl+p commands · ? help
```
<!-- /capture -->

An approval prompt shows the diff or the command. Answer with `y` (yes), `a` (yes, and don't ask again for this tool in this session), `n` (no), or type what Claude should do instead. If your plan or model does not offer auto mode, the footer says `mode change failed`.

### Reviewing changes

- **In the chat** every edit shows its diff (`- old` / `+ new` on a faint red / green background). Click the `⏺ Update(…)` line for the whole diff, or a `⏺ Bash(…)` line for the full command output.
- **In the sidebar** `Changes` lists every file that differs from `HEAD`, with `+added -deleted` counts. Click a file for its whole diff. The list refreshes after each tool call and every few seconds, so commits and edits made outside mycode show up too.
- `/diff [file]` shows `git diff` (for a worktree session: everything since it started), `/changes` lists changed files.
- `/undo` reverts the file edits of Claude's last turn (edits made through its file tools; use git for the rest).

### Commits happen only when you ask

Claude edits the working tree and leaves the commit to you:

- It may run `git commit`, `push`, `merge`, `rebase`, `cherry-pick`, `revert` or `am` only when your latest message asks for it: `/commit`, "commit this", "push it"… Otherwise the command is refused and Claude is told to leave the changes uncommitted. This holds in every mode, auto and bypass included.
- Words inside attached files or `!command` output (for example `git log`) do not count as asking.
- Codex sessions are not covered: Codex runs its own tools, which mycode cannot intercept.

### Code blocks and copying

Code in an answer is drawn in a box with its language and a copy button:

<!-- capture:07-answer -->
```text
  Here is the fix:
  
  ╭─ python ─────────────────────────────────────────── ⧉ click to copy ─╮
  │ def greet(name: str) -> str:                                         │
  │     return f"Hello, {name.strip()}!"                                 │
  ╰──────────────────────────────────────────────────────────────────────╯

⏺ Update(src/app.py)
    - def greet(name):
    -     return f"Hello, {name}!"
    + def greet(name: str) -> str:
    +     return f"Hello, {name.strip()}!"
  ⎿  Updated
```
<!-- /capture -->

- **Click** anywhere on the box to copy the code (without the frame) to the clipboard.
- `/copy code` copies the last code block of the last answer, `/copy code 2` the second one, `/copy` the whole answer.
- Copying uses `wl-copy`, `xclip`, `xsel` or `pbcopy` when installed, otherwise the terminal's OSC 52 clipboard.
- To copy any text on screen, drag over it with the mouse: it is highlighted and copied when you let go (`esc` clears the highlight). The selection stays inside the pane you started in (chat, sidebar, a split pane or a dialog). Shift+drag still gives you the terminal's own selection.

### Split view

`F3` (or `/split`, or the palette) shows the repo's sessions next to each other: two across on a wide terminal, up to four in a grid. Press `F3` again for one session at a time.

<!-- capture:06-split-view -->
```text
 ✻ mycode │▎ 1 demo-app ○3 │ + ctrl+t
── ○ fix login bug  Claude ────────────────────────────────┬━━ ○ write tests  Claude ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
                                                           │
                 █▀▄▀█ █▄█ █▀▀ █▀█ █▀▄ █▀▀                 │                 █▀▄▀█ █▄█ █▀▀ █▀█ █▀▄ █▀▀
                 █ ▀ █  █  █▄▄ █▄█ █▄▀ ██▄                 │                 █ ▀ █  █  █▄▄ █▄█ █▄▀ ██▄
                                                           │
              ◆ Claude in ~/demo-app  ⎇ main               │               ◆ Claude in ~/demo-app  ⎇ main
                                                           │
 Try "explain this repo" · /review · @src/ · !git status ·…│ Try "explain this repo" · /review · @src/ · !git status · …
                                                           │
 ctrl+n new session · ctrl+t open repo · ctrl+o overview ·…│ ctrl+n new session · ctrl+t open repo · ctrl+o overview · …
                                                           │
╭─ Claude · demo-app › fix login bug ─────────────────────╮│╭─ Claude · demo-app › write tests ────────────────────────╮
│ › find why login fails for emails with a plus sign      │││ › add tests for greet()                                  │
╰─────────────────────────────────────────────────────────╯│╰──────────────────────────────────────────────────────────╯
────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
── ○ review api  Claude ────────────────────────────────────────────────────────────────────────────────────────────────

                                               █▀▄▀█ █▄█ █▀▀ █▀█ █▀▄ █▀▀
                                               █ ▀ █  █  █▄▄ █▄█ █▄▀ ██▄

                                             ◆ Claude in ~/demo-app  ⎇ main

                       Try "explain this repo" · /review · @src/ · !git status · /bg write tests

                   ctrl+n new session · ctrl+t open repo · ctrl+o overview · ctrl+p commands · ? help


╭─ Claude · demo-app › review api ─────────────────────────────────────────────────────────────────────────────────────╮
│ › Ask Claude…  @ files · ! shell · / commands                                                                        │
╰──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────╯
 ask before edits (shift+tab)  split view on · click a pane to type there · F3 to go back
```
<!-- /capture -->

- **Each pane has its own input box.** The highlighted pane (orange title) is the one you type in; drafts stay in their own pane when you switch.
- **Switch panes** by clicking anywhere in one, or with `ctrl+↑/↓`.
- **Permission questions** appear inside the pane that asks; you can click an answer even if that pane is not focused.
- Each title shows the session's status icon, so you can watch several agents work at once.
- Hide the sidebar (`ctrl+b`) to give the panes more room. You need at least two sessions (`ctrl+n`).

### Worktrees and background tasks

- A **worktree session** works in `~/.mycode/worktrees/<repo>/` on a branch named `mycode/<agent>-<id>`. Your checkout is untouched until you finish it:
  - `/diff` shows everything it changed since it started,
  - `/merge` commits its work and merges the branch into your checkout (aborted cleanly on conflicts),
  - `/discard` deletes the worktree and branch,
  - `ctrl+w` offers merge, keep or discard.
- `/bg <task>` starts a session in its own worktree without opening it. You get a desktop notification and a summary card when it finishes; `ctrl+o` shows its progress.

### Overview, palette and help

- `ctrl+o` (or `F2`) lists every session of every repo, sorted *needs you → working → done → idle*, with time, cost and the last message. Enter jumps there.
- The footer tells you when another session needs your answer, and you get a desktop notification when a background session asks or finishes (or when a turn takes longer than `notifyAfterSeconds`).
- `ctrl+p` opens the command palette: every action, session and command, searchable.

<!-- capture:03-palette -->
```text
 ✻ mycode │▎ 1 demo-app ○2 │ + ctrl+t
     ╭─ Commands ─────────────────────────────────────────────────────────────────────────────────────────────────╮
     │ › type to search                                                                                           │
     │ ────────────────────────────────────────────────────────────────────────────────────────────────────────── │
     │ ❯ Overview of all sessions  ctrl+o                                                                         │
     │   ○ demo-app › new session  Claude · idle                                                                  │
     │   ○ demo-app › write tests  Claude · idle                                                                  │
     │   New session in this repo  ctrl+n                                                                         │
     │   Open another repo  ctrl+t                                                                                │
     │   Close session  ctrl+w                                                                                    │
     │   Toggle sidebar  ctrl+b                                                                                   │
     │   Split view: this repo's sessions side by side  F3                                                        │
     │   Toggle thinking  ctrl+r                                                                                  │
     │   Edit prompt in $EDITOR  ctrl+g                                                                           │
     │   Mouse on/off  off hands clicks and selection back to the terminal                                        │
     │   Help  ? or F1                                                                                            │
     │   /help  keys and commands                                                                                 │
     │   /overview  all sessions of all repos (ctrl+o)                                                            │
     │   /new  new session in this repo (ctrl+n)                                                                  │
     │   /bg  run a task in the background in its own worktree                                                    │
     │   /open  open another repo as a tab (ctrl+t)                                                               │
     │   /close  close this session (ctrl+w)                                                                      │
     │   /merge  merge this worktree session into the main checkout                                               │
     │   /discard  drop this worktree session and its changes                                                     │
     │   /agent  switch this session to claude or codex                                                           │
     │ ↑↓ select · enter open · esc cancel · 45 items                                                             │
     ╰────────────────────────────────────────────────────────────────────────────────────────────────────────────╯
                                                                                   │
╭─ Claude · demo-app › write tests ────────────────────────────────────────────────────────────────────────────────────╮
│ › Ask Claude…  @ files · ! shell · / commands                                                                        │
╰──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────╯
 ask before edits (shift+tab)                                                ctrl+o overview · ctrl+p commands · ? help
```
<!-- /capture -->

- `?` or `F1` lists all keys and commands.

<!-- capture:04-help -->
```text
 ✻ mycode │▎ 1 demo-app ○2 │ + ctrl+t
     ╭─ mycode · keys ────────────────────────────────────────────────────────────────────────────────────────────╮
     │ Repos (tabs) and sessions                                                                                  │
     │   ctrl+o · F2              overview: every session of every repo, most urgent first                        │
     │   ctrl+t                   open a repo as a tab                                                            │
     │   ctrl+n                   new session in this repo (repo folder by default, or its own worktree)          │
     │   /bg <task>               start a session in the background, in its own worktree                          │
     │   ctrl+↑/↓ · alt+↑/↓       previous / next session in this repo                                            │
     │   alt+1…9 · alt+←/→        switch repo tab (also ctrl+pgup/pgdn)                                           │
     │   ctrl+w                   close session (worktree: merge, keep or discard)                                │
     │   /merge · /discard · /diff finish a worktree session                                                      │
     │   ctrl+p                   command palette                                                                 │
     │                                                                                                            │
     │ Input                                                                                                      │
     │   enter                    send (while busy: queue)                                                        │
     │   alt+enter · ctrl+j       new line                                                                        │
     │   ctrl+g                   write the prompt in $EDITOR                                                     │
     │   @path · !command · /command attach file · run shell · command (Tab completes)                            │
     │   ↑ / ↓                    history                                                                         │
     │                                                                                                            │
     │ Agent                                                                                                      │
     │   shift+tab                cycle mode (Claude: ask/accept edits/auto/plan · Codex: sandbox)                │
     │   esc · ctrl+c             interrupt                                                                       │
     │   ctrl+r                   show/hide thinking                                                              │
     │                                                                                                            │
     │ ↑↓ scroll · 1-23 of 67 · esc or click outside to close                                                     │
     ╰────────────────────────────────────────────────────────────────────────────────────────────────────────────╯
                                                                                   │
╭─ Claude · demo-app › write tests ────────────────────────────────────────────────────────────────────────────────────╮
│ › Ask Claude…  @ files · ! shell · / commands                                                                        │
╰──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────╯
 ask before edits (shift+tab)                                                ctrl+o overview · ctrl+p commands · ? help
```
<!-- /capture -->

### Context, cost and usage limits

- The sidebar's **THIS SESSION** block shows the context bar (how full the model's context window is, updated during each turn) and the session's cost and tokens.
- Every finished turn adds a summary line: time, tool count, tokens, cost of the turn, context %.
- `/context` breaks the context down by category, `/compact` summarizes the conversation to free space, `/cost` shows this session's and all sessions' spend, `/model` switches model.

**When your subscription hits its usage limit**, switch to API billing:

- for this run only: quit and start `ANTHROPIC_API_KEY=sk-ant-... mycode` (create the key at console.anthropic.com → API Keys). Your subscription login is untouched; start `mycode` without the variable to go back. Keep the key out of `~/.zshrc`, or every run would bill the API.
- or for everything: `/login` → **Anthropic Console**, and later `/login` → **Claude subscription** to switch back. This changes the `claude` CLI's login, so Claude Code elsewhere switches too.

`/account` warns when an `ANTHROPIC_API_KEY` is set, so you can always tell which one you are paying with.

### Saved state and starting fresh

Everything lives in `~/.mycode/` (or `$MYCODE_HOME`):

| File | Holds |
|---|---|
| `tabs.json` | open repos and sessions, reopened by the next `mycode` |
| `history` | your prompt history (`↑`) |
| `recent.json` | recently opened folders, for `ctrl+t` |
| `worktrees/` | worktree sessions' folders |
| `config.json` | your settings |

| To… | Do |
|---|---|
| start a new conversation in this session | `/clear` (the old one stays available in `/resume`) |
| close a session | `ctrl+w` or `/close` |
| resume an earlier Claude conversation in this folder | `/resume`, or `mycode -r <id>` |
| open without restoring tabs | `mycode --fresh` |
| forget all tabs and sessions | quit, then `rm ~/.mycode/tabs.json` |

Conversations themselves are stored by Claude Code in `~/.claude/projects/`, so removing mycode's files does not delete them.

### One-shot and classic mode

```sh
mycode -p "summarize src/"          # print the answer and exit (pipe-friendly)
git diff | mycode -p "review this"  # stdin is part of the prompt
mycode --classic                    # a simple line-based REPL instead of the full-screen UI
```

### Codex sessions

If the `codex` CLI is installed, `ctrl+n` lets you pick Codex, `mycode --codex` starts with it, and `/agent codex|claude` switches the current session. Codex runs `codex exec --json` per turn and resumes the same thread. It has no per-tool approvals, so its modes are sandbox levels (`workspace-write`, `read-only`, full access via `/mode`). Sign in with `/login` → **Codex: sign in**.

## Reference

### Keys

| Key | Action |
|---|---|
| `ctrl+o` / `F2` | overview of all sessions |
| `F3` · `/split` | split view: up to 4 sessions of this repo side by side |
| `ctrl+n` · `ctrl+w` | new session in this repo · close session |
| `ctrl+↑/↓` · `alt+↑/↓` | previous / next session in this repo (in split view: previous / next pane) |
| `ctrl+t` | open another repo as a tab |
| `alt+1…9` · `alt+←/→` · `ctrl+pgup/pgdn` | switch repo tab |
| `ctrl+p` | command palette |
| `enter` · `alt+enter` / `ctrl+j` | send (queues if busy) · new line |
| `shift+tab` | cycle mode (Claude: ask / accept edits / auto / plan · Codex: sandbox) |
| `esc` · `ctrl+c` | interrupt (`ctrl+c` twice on an empty prompt quits; so does `ctrl+d`) |
| `pgup/pgdn` · mouse wheel · `end` | scroll · follow |
| `ctrl+b` · `ctrl+r` · `ctrl+g` · `ctrl+l` | sidebar · show thinking · edit prompt in `$EDITOR` · redraw |
| `@path` · `!cmd` · `/cmd` · `tab` | attach file · run shell · command · complete |
| `?` / `F1` | help |

### Mouse

| Click | Does |
|---|---|
| a repo tab · `+ ctrl+t` · `✻ mycode` | switch repo · open a repo · overview |
| a session in the sidebar · `+ new` · `overview` | switch session · new session · overview |
| a pane in split view | type in that session |
| a file under Changes | its whole diff (vs `HEAD`, or vs where the worktree started) |
| a tool line in the chat (`⏺ Update(…)`, `⏺ Bash(…)`, …) | that edit's full diff, or the command's full output |
| a code block in an answer | copy its code |
| a `$ command` block · `✻ Thinking` | full shell output · show/hide thinking |
| an option in a dialog or picker | choose it (click outside a dialog closes it) |
| the mode in the footer · `ctrl+o overview` · `ctrl+p commands` · `? help` | cycle mode · open them |

The wheel scrolls the chat (and moves the selection in pickers). Dragging selects text and copies it on release; hold **Shift** for the terminal's own selection.

### Commands

| Command | Does |
|---|---|
| `/new` · `/bg <task>` · `/open [dir]` | new session · background session in a worktree · open a repo tab |
| `/close` · `/rename <name>` · `/split` | close session · name it · split view |
| `/overview` · `/resume` | all sessions · resume an earlier conversation in this folder |
| `/merge` · `/discard` · `/diff [file]` · `/changes` | finish a worktree session · show changes |
| `/agent claude\|codex` · `/model` · `/mode` · `/plan` | switch agent, model, mode · plan mode |
| `/undo` | revert the last turn's file edits (Claude) |
| `/copy [code [n]]` · `/save [file]` | copy the last answer or one of its code blocks · save the conversation as Markdown |
| `/clear` · `/context` · `/cost` · `/thinking` | new conversation · context breakdown · spend · show thinking |
| `/login` · `/logout` · `/account` | sign in or switch account · sign out · who is signed in |
| `/review` `/commit` `/test` `/explain …` `/fix …` | prompt shortcuts (add your own in config) |
| `/help` · `/exit` | keys and commands · quit |

Anything else starting with `/` is passed to Claude Code, e.g. `/compact` or your `.claude/commands`. Those commands also show up in the `/` suggestions, with their descriptions: mycode remembers the last list Claude Code reported for each folder (in `~/.mycode/commands.json`), so they are there before the first message.

### Command-line flags

```
mycode                         full-screen UI (restores your repos and sessions)
mycode ~/code/a ~/code/b       one repo tab per folder
mycode "fix the tests"         open here and send a first prompt
mycode -p "explain src/"       one-shot: print the answer and exit
mycode --classic               the line-based REPL
mycode --codex                 this folder's session runs Codex
mycode --fresh                 don't restore saved tabs
mycode -m <model>              model for the first session
mycode --mode <mode>           default | acceptEdits | auto | plan | bypassPermissions
mycode -r <id>                 resume a Claude session in this folder
mycode -y                      bypassPermissions for the first session
```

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

- `permissionMode`: the starting mode (`default`, `acceptEdits`, `auto`, `plan`, `bypassPermissions`).
- `appendSystemPrompt` adds to Claude Code's built-in prompt. Set `systemPrompt` instead to replace it entirely (a fully custom agent, but you lose Claude Code's coding guidance). The commit rule is appended either way.
- `allowedTools` never need approval; `disallowedTools` are never available.
- `loadProjectSettings` loads `CLAUDE.md`, `.claude/settings.json`, `.claude/commands`, hooks, and MCP servers from `.mcp.json`.
- `maxBudgetUsd` stops a session once it has spent that much; `maxTurns` caps the agent's steps per message.
- `shortcuts`: your own slash commands; `$ARGS` is replaced by what follows the command.
- `repoRoots`: extra folders `ctrl+t` searches for repos.

## Screenshots

The screens in this README are real captures, made by driving mycode in a virtual terminal:

```sh
pip3 install --user --break-system-packages pyte   # once
npm run capture                                    # build, then python3 scripts/capture.py
```

It runs mycode against a throwaway `HOME` and demo repo (your tabs, sessions and account are not touched, and no API calls are made), saves each screen to `docs/captures/*.txt`, and refreshes every `<!-- capture:NAME -->` block in this README. Run it again after changing the UI. To add a screen, add a scene in `capture_all()` and a matching block here.

## Troubleshooting

| Problem | Fix |
|---|---|
| `zsh: command not found: mycode` | link it (see [Install](#install)), then open a new terminal or run `rehash` |
| my code change does not show up | `npm run build`, then restart `mycode` |
| `/login` fails | install Claude Code so the `claude` CLI is on PATH |
| "usage limit reached" | switch to API billing, see [usage limits](#context-cost-and-usage-limits) |
| still billed to the API | `/account`: an `ANTHROPIC_API_KEY` set in your shell overrides `/login` |
| can't select text with the mouse | drag selects and copies; if your terminal sends no drag events, hold Shift or `ctrl+p` → Mouse to turn capture off |
| copy does nothing | install `wl-copy` (Wayland) or `xclip` (X11); otherwise your terminal must support OSC 52 |
| colors look wrong | use a terminal with 24-bit color (`COLORTERM=truecolor`); without it, diffs fall back to a gray background |
| `mode change failed` when picking auto mode | your plan or model does not offer it; use ask or accept edits |
| Claude refused to commit | say "commit" in your message or use `/commit` (see [commits](#commits-happen-only-when-you-ask)) |

## Develop

```sh
npm run dev -- [args]    # run the TypeScript directly
npm run typecheck
npm run build
```

### Add your own tools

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

### Where to customize

| File | Change it to… |
|---|---|
| `src/cli.ts` | flags and startup |
| `src/tui/app.ts` | the UI: repos, sessions, layout, split view, keys, commands, overlays |
| `src/tui/workspace.ts` | repo discovery, saved state, git worktrees (merge/discard) |
| `src/tui/tab.ts` | one session: its conversation and how it is rendered |
| `src/agents/*.ts` | the Claude and Codex backends (add another agent here); the commit guard is in `claude.ts` |
| `src/auth.ts` | `/login`, `/logout`, `/account` |
| `src/classic.ts` | the line-based REPL and `-p` mode |
| `src/ui.ts` | colors, how tool calls and results are shown, diffs, the spinner |
| `src/markdown.ts` | how Claude's Markdown and code blocks are rendered |
| `src/extras.ts` | @mentions, !shell, clipboard, notifications, history, completion |
| `src/checkpoints.ts` | what /undo and /changes track |
| `src/tools.ts` | give the agent new abilities |
| `src/config.ts` | defaults and new settings |
| `scripts/capture.py` | the README screenshots |
| `package.json` → `bin` | rename the command |

### How it works

Each Claude session keeps one long-lived `query()` and feeds it user messages through an async queue (streaming input mode). That is what makes interrupt, `setModel` and `setPermissionMode` work mid-session. A `PreToolUse` hook records file snapshots for `/undo` and refuses commits the user did not ask for. `-p` mode makes one `query()` call with a string prompt. Sessions are saved by the SDK, so `-r` and `/resume` resume them.
