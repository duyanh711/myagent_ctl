#!/usr/bin/env node
// mycode — a custom terminal coding agent on the Claude Agent SDK.
// Default: the full-screen tabbed UI. `-p` (one-shot) and `--classic` use the line-based mode.

import { parseArgs } from "node:util";
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { PermissionMode } from "@anthropic-ai/claude-agent-sdk";

const { values: args, positionals } = parseArgs({
  allowPositionals: true,
  strict: false,
  options: {
    print: { type: "string", short: "p" },
    classic: { type: "boolean" },
    help: { type: "boolean", short: "h" },
    version: { type: "boolean", short: "v" },
    fresh: { type: "boolean" },
    codex: { type: "boolean" },
    model: { type: "string", short: "m" },
    mode: { type: "string" },
    resume: { type: "string", short: "r" },
    continue: { type: "boolean", short: "c" },
    yes: { type: "boolean", short: "y" },
  },
});

if (args.help) {
  console.log(`mycode — a tabbed terminal for coding agents (Claude + Codex)

Usage
  mycode                       open the tabbed UI (restores your last tabs)
  mycode ~/code/a ~/code/b     open a repo tab per folder
  mycode "fix the tests"       open a tab here and send a first prompt
  mycode -p "explain src/"     one-shot: print the answer and exit (pipe-friendly)
  mycode --classic             the simple line-based REPL

Options
  --codex                start this folder's session with Codex instead of Claude
  --fresh                don't restore saved tabs
  -m, --model <model>    model for the first tab
      --mode <mode>      default | acceptEdits | auto | plan | bypassPermissions
  -r, --resume <id>      resume a Claude session in this folder
  -y, --yes              bypassPermissions for the first tab
  -h, --help · -v, --version

Inside: ctrl+n new session · ctrl+t open repo · ctrl+o overview · ctrl+p commands · ? help

Config  ~/.mycode/config.json, then ./.mycode.json`);
  process.exit(0);
}

if (args.print !== undefined || args.classic || args.version || !process.stdin.isTTY || !process.stdout.isTTY) {
  await import("./classic.js");
} else {
  const { loadConfig } = await import("./config.js");
  const { App } = await import("./tui/app.js");
  const cwd = process.cwd();
  const config = loadConfig(cwd);
  const app = new App(config);

  const dirs = positionals.filter((p) => existsSync(resolve(p)) && statSync(resolve(p)).isDirectory()).map((p) => resolve(p));
  const prompt = positionals.filter((p) => !dirs.includes(resolve(p))).join(" ");
  const kind = args.codex ? "codex" : "claude";
  const mode = (args.yes ? "bypassPermissions" : (args.mode as PermissionMode | undefined)) ?? undefined;

  if (!args.fresh) app.restore();
  const targets = dirs.length ? dirs : [cwd];
  for (const dir of targets) {
    const ri = app.repos.findIndex((r) => r.root === dir);
    const si = ri >= 0 ? app.repos[ri].sessions.findIndex((t) => t.agent.kind === kind && !t.worktree) : -1;
    if (si >= 0 && !args.resume) {
      app.activeRepo = ri;
      app.repos[ri].active = si;
    } else app.openSession(dir, kind, { resume: args.resume as string | undefined, model: args.model as string | undefined, mode });
  }
  app.start();
  if (prompt) app.tab.submit(prompt);
}
