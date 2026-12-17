// Loads settings from ~/.mycode/config.json and ./.mycode.json (project wins).

import { readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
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
  /** Desktop notifications + terminal bell at all (false = never, whatever notifyAfterSeconds says). */
  notifications: boolean;
  /** Desktop notification + bell when a turn takes longer than this many seconds (0 = off). */
  notifyAfterSeconds: number;
  /** Stream Claude's thinking (dimmed) while it works. Toggle with /thinking. */
  showThinking: boolean;
  /** Extra folders the new-tab picker searches for git repos (besides ~/Documents, ~/code, …). */
  repoRoots?: string[];
  /**
   * Give Claude the Claude in Chrome tools (your browser, through the Chrome extension). Unset: as in Claude Code,
   * which turns it on when you enabled Chrome there by default.
   */
  chrome?: boolean;
}

/** Whether Claude Code itself starts with Claude in Chrome on (its "enabled by default" choice). */
export function claudeCodeChromeDefault(): boolean {
  const dir = process.env.CLAUDE_CONFIG_DIR || homedir();
  try {
    return JSON.parse(readFileSync(join(dir, ".claude.json"), "utf8")).claudeInChromeDefaultEnabled === true;
  } catch {
    return false;
  }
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
  notifications: true,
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

/** Where /settings saves: the user config. */
export function userConfigPath(): string {
  return join(process.env.MYCODE_HOME || join(homedir(), ".mycode"), "config.json");
}

/** What ./.mycode.json set at startup (it wins over the user config). */
let projectConfig: Partial<Config> = {};

export function loadConfig(cwd: string): Config {
  const user = readJson(userConfigPath());
  const project = readJson(join(cwd, ".mycode.json"));
  projectConfig = project;
  return {
    ...DEFAULTS,
    ...user,
    ...project,
    shortcuts: { ...DEFAULTS.shortcuts, ...user.shortcuts, ...project.shortcuts },
  };
}

// ─── /settings ──────────────────────────────────────────────────────────────

export type SettingKey =
  | "notifications" | "notifyAfterSeconds" | "showThinking" | "model" | "permissionMode"
  | "chrome" | "loadProjectSettings" | "maxBudgetUsd" | "maxTurns";

/** A choice of a setting. value undefined = take the key out of the file (back to the default). */
export interface SettingOption {
  label: string;
  value: unknown;
  hint?: string;
}

export interface SettingDef {
  key: SettingKey;
  label: string;
  hint: string;
  options: SettingOption[];
  /** What may be typed instead of picking an option. */
  custom?: "number" | "text";
  /** false: only sessions started (or cleared) afterwards see the change. */
  live: boolean;
}

const ON_OFF: SettingOption[] = [{ label: "on", value: true }, { label: "off", value: false }];

export const SETTINGS: SettingDef[] = [
  { key: "notifications", label: "Notifications", hint: "desktop notification + bell when a session finishes or needs you", options: ON_OFF, live: true },
  {
    key: "notifyAfterSeconds", label: "Notify after", hint: "also notify for the session on screen when a turn takes longer than this",
    options: [{ label: "off", value: 0 }, ...[10, 20, 30, 60, 120].map((n) => ({ label: `${n}s`, value: n }))], custom: "number", live: true,
  },
  { key: "showThinking", label: "Show thinking", hint: "stream Claude's thinking while it works (ctrl+r toggles)", options: ON_OFF, live: true },
  {
    key: "model", label: "Default model", hint: "model of new Claude sessions (/model changes the current one)",
    options: [{ label: "default", value: undefined, hint: "Claude Code's default" }, { label: "opus", value: "opus" }, { label: "sonnet", value: "sonnet" }, { label: "haiku", value: "haiku" }],
    custom: "text", live: false,
  },
  {
    key: "permissionMode", label: "Default mode", hint: "permission mode of new Claude sessions (shift+tab changes the current one)",
    options: [
      { label: "default", value: "default", hint: "ask before edits and commands" },
      { label: "acceptEdits", value: "acceptEdits", hint: "auto-approve file edits" },
      { label: "auto", value: "auto", hint: "a classifier approves safe actions" },
      { label: "plan", value: "plan", hint: "read-only: plan first" },
      { label: "bypassPermissions", value: "bypassPermissions", hint: "approve everything (careful)" },
    ],
    live: false,
  },
  {
    key: "chrome", label: "Claude in Chrome", hint: "give Claude your browser through the Chrome extension",
    options: [{ label: "auto", value: undefined, hint: "as in Claude Code" }, ...ON_OFF], live: false,
  },
  { key: "loadProjectSettings", label: "Project settings", hint: "load CLAUDE.md and .claude/settings.json", options: ON_OFF, live: false },
  {
    key: "maxBudgetUsd", label: "Budget per session", hint: "stop a session once it has spent this much (USD)",
    options: [{ label: "no limit", value: undefined }, ...[1, 5, 10, 20].map((n) => ({ label: `$${n}`, value: n }))], custom: "number", live: false,
  },
  {
    key: "maxTurns", label: "Max turns", hint: "agent steps per message",
    options: [{ label: "no limit", value: undefined }, ...[20, 50, 100].map((n) => ({ label: String(n), value: n }))], custom: "number", live: false,
  },
];

/** A setting by key or label, loosely: "notifications", "notify-after", "default_model"… */
export function findSetting(name: string): SettingDef | undefined {
  const n = name.toLowerCase().replace(/[\s_-]/g, "");
  const names = (d: SettingDef) => [d.key.toLowerCase(), d.label.toLowerCase().replace(/\s/g, "")];
  const exact = SETTINGS.find((d) => names(d).includes(n));
  if (exact || !n) return exact;
  // a part of a name ("mode", "budget", "thinking") when only one setting has it, ends of names first
  for (const has of [(x: string) => x.endsWith(n), (x: string) => x.includes(n)]) {
    const hits = SETTINGS.filter((d) => names(d).some(has));
    if (hits.length === 1) return hits[0];
  }
}

/** The current value as an option label ("on", "20s", "opus"…). */
export function settingText(config: Config, d: SettingDef): string {
  const v = config[d.key];
  const o = d.options.find((x) => x.value === v);
  if (o) return o.label;
  if (v === undefined) return "default";
  return d.key === "maxBudgetUsd" ? `$${v}` : d.key === "notifyAfterSeconds" ? `${v}s` : String(v);
}

/** Read what was typed for a setting: an option label or value, or a custom number / model ID. */
export function parseSetting(d: SettingDef, text: string): { value: unknown } | { error: string } {
  const t = text.trim();
  const lower = t.toLowerCase();
  const o = d.options.find((x) => x.label.toLowerCase() === lower || (x.value !== undefined && String(x.value).toLowerCase() === lower));
  if (o) return { value: o.value };
  if (d.options === ON_OFF && ["true", "yes", "1"].includes(lower)) return { value: true };
  if (d.options === ON_OFF && ["false", "no", "0"].includes(lower)) return { value: false };
  if (["default", "unset", "none", "reset"].includes(lower)) return { value: undefined };
  if (d.custom === "number") {
    const n = Number(t.replace(/^\$|s$/g, ""));
    if (t && Number.isFinite(n) && n >= 0) return { value: n };
  }
  if (d.custom === "text" && t && !/\s/.test(t)) return { value: t };
  const kinds = d.custom === "number" ? " or a number" : d.custom === "text" ? " or a model ID" : "";
  return { error: `${d.label}: use ${d.options.map((x) => x.label).join(" | ")}${kinds}` };
}

/**
 * Change a setting now and save it to the user config, keeping the file's other keys. The note says when
 * ./.mycode.json sets the same key, since that file wins the next time mycode starts.
 */
export function saveSetting(config: Config, key: SettingKey, value: unknown): { path: string; note?: string } {
  const path = userConfigPath();
  // a file that does not parse throws here, so it is never overwritten
  const raw: Record<string, unknown> = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  const fallback = (DEFAULTS as unknown as Record<string, unknown>)[key];
  const next = Object.fromEntries(Object.entries(raw).filter(([k]) => k !== key));
  if (value !== undefined) next[key] = value;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(next, null, 2) + "\n");
  (config as unknown as Record<string, unknown>)[key] = value === undefined ? fallback : value;
  return { path, note: key in projectConfig ? `./.mycode.json also sets ${key} and wins on the next start` : undefined };
}
