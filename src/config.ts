// Loads settings from ~/.mycode/config.json and ./.mycode.json (project wins).

import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PermissionMode } from "@anthropic-ai/claude-agent-sdk";

export interface Config {
  /** Name shown in the banner and prompt. */
  name: string;
  /** Model alias or ID, e.g. "sonnet", "opus", "claude-opus-5-5". */
  model?: string;
  /** Starting permission mode. */
  permissionMode: PermissionMode;
  /** Extra instructions appended to Claude Code's system prompt. */
  appendSystemPrompt?: string;
  /** Replace the system prompt entirely (you lose Claude Code's built-in guidance). */
  systemPrompt?: string;
  /** Tools that never need approval, e.g. ["Read", "Glob", "Grep", "Bash(git status:*)"]. */
  allowedTools: string[];
  /** Tools the agent may never use. */
  disallowedTools: string[];
  /** Load CLAUDE.md and .claude/settings.json from the project. */
  loadProjectSettings: boolean;
  maxTurns?: number;
  /** Hard stop on spend per session, in USD. */
  maxBudgetUsd?: number;
  /** Your own slash commands: name → prompt. "$ARGS" is replaced by what follows the command. */
  shortcuts: Record<string, string>;
  /** Desktop notification + bell when a turn takes longer than this many seconds (0 = off). */
  notifyAfterSeconds: number;
  /** Stream Claude's thinking (dimmed) while it works. Toggle with /thinking. */
  showThinking: boolean;
  /** Extra folders the new-tab picker searches for git repos (besides ~/Documents, ~/code, …). */
  repoRoots?: string[];
}

const DEFAULTS: Config = {
  name: "mycode",
  permissionMode: "default",
  appendSystemPrompt:
    "You are running inside `mycode`, a custom terminal agent. Keep answers short and terminal-friendly.",
  allowedTools: ["Read", "Glob", "Grep", "mcp__mycode__*"],
  disallowedTools: [],
  loadProjectSettings: true,
  shortcuts: {
    review: "Review the uncommitted changes in this repo (git diff). List real bugs first, then risky spots, then small nits. $ARGS",
    commit: "Look at the staged and unstaged changes, then create a git commit with a clear, conventional message. $ARGS",
    test: "Find and run this project's tests. If any fail, diagnose and fix them, then run them again. $ARGS",
    explain: "Explain $ARGS: what it does, how it fits into the project, and anything surprising. Keep it concise.",
    fix: "Fix this problem: $ARGS. Find the root cause, make the smallest correct change, and verify it.",
  },
  notifyAfterSeconds: 20,
  showThinking: false,
};

function readJson(path: string): Partial<Config> {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    console.error(`warning: could not parse ${path}: ${(e as Error).message}`);
    return {};
  }
}

export function loadConfig(cwd: string): Config {
  const user = readJson(join(process.env.MYCODE_HOME || join(homedir(), ".mycode"), "config.json"));
  const project = readJson(join(cwd, ".mycode.json"));
  return {
    ...DEFAULTS,
    ...user,
    ...project,
    shortcuts: { ...DEFAULTS.shortcuts, ...user.shortcuts, ...project.shortcuts },
  };
}
