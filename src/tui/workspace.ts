// Repos, saved state and git worktrees for the tabbed UI.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { AgentKind } from "../agents/types.js";

export const home = homedir();
export const STATE_DIR = process.env.MYCODE_HOME || join(home, ".mycode");
export const TABS_FILE = join(STATE_DIR, "tabs.json");
export const RECENT_FILE = join(STATE_DIR, "recent.json");
export const short = (p: string) => (p.startsWith(home) ? "~" + p.slice(home.length) : p);

export function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

export function writeJson(file: string, data: unknown) {
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    writeFileSync(file, JSON.stringify(data, null, 2));
  } catch {}
}

export function hasCodex(): boolean {
  try {
    execFileSync("codex", ["--version"], { stdio: "ignore", timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

export function isGitRepo(dir: string): boolean {
  return spawnSync("git", ["-C", dir, "rev-parse", "--is-inside-work-tree"], { stdio: "ignore" }).status === 0;
}

/** Git repos under the usual folders (depth ≤ 3), then plain folders directly under them. */
export function findRepos(extraRoots: string[] = []): string[] {
  const roots = [...extraRoots, "Documents", "projects", "Projects", "code", "dev", "src", "work", "repos", "git", "workspace", "Downloads", "Desktop"]
    .map((r) => (r.startsWith("/") ? r : join(home, r.replace(/^~\/?/, ""))))
    .filter((r) => existsSync(r));
  const found = new Set<string>();
  let budget = 4000;
  const walk = (dir: string, depth: number) => {
    if (budget-- <= 0) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some((e) => e.name === ".git")) {
      found.add(dir);
      return;
    }
    if (depth >= 3) return;
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".") || e.name === "node_modules" || e.name === "venv" || e.name === "__pycache__") continue;
      walk(join(dir, e.name), depth + 1);
    }
  };
  for (const r of roots) walk(r, 0);
  const plain: string[] = [];
  for (const r of roots) {
    try {
      for (const e of readdirSync(r, { withFileTypes: true }))
        if (e.isDirectory() && !e.name.startsWith(".") && !found.has(join(r, e.name))) plain.push(join(r, e.name));
    } catch {}
  }
  return [...found, ...plain];
}

// ─── Worktrees ──────────────────────────────────────────────────────────────

export interface Worktree {
  path: string;
  branch: string;
  base: string; // commit the branch started from
  root: string; // the main checkout
}

const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 }).toString().trim();

export function createWorktree(root: string, kind: AgentKind): Worktree {
  const slug = `${kind}-${Date.now().toString(36)}`;
  const dir = join(STATE_DIR, "worktrees", basename(root));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, slug);
  const branch = `mycode/${slug}`;
  const base = git(root, ["rev-parse", "HEAD"]);
  git(root, ["worktree", "add", "-b", branch, path, base]);
  return { path, branch, base, root };
}

/** Commit everything left in the worktree, so its branch holds all of the session's work. */
function commitAll(w: Worktree, message: string): boolean {
  git(w.path, ["add", "-A"]);
  if (!git(w.path, ["status", "--porcelain"])) return false;
  let hasIdentity = true;
  try {
    hasIdentity = !!git(w.path, ["config", "user.email"]);
  } catch {
    hasIdentity = false;
  }
  const id = hasIdentity ? [] : ["-c", "user.name=mycode", "-c", "user.email=mycode@localhost"];
  git(w.path, [...id, "commit", "-q", "-m", message]);
  return true;
}

/** Files changed in the worktree relative to where it started (committed or not). */
export function worktreeDiff(w: Worktree): string {
  git(w.path, ["add", "-A", "-N"]); // show new files in the diff
  return execFileSync("git", ["diff", "--color=always", w.base], { cwd: w.path, maxBuffer: 32 << 20 }).toString();
}

export function worktreeStat(w: Worktree): string {
  git(w.path, ["add", "-A", "-N"]);
  return git(w.path, ["diff", "--shortstat", w.base]);
}

/** Merge the worktree's branch into whatever is checked out in the main repo, then remove the worktree. */
export function mergeWorktree(w: Worktree, title: string): string {
  commitAll(w, `mycode: ${title}`);
  const target = git(w.root, ["rev-parse", "--abbrev-ref", "HEAD"]);
  try {
    git(w.root, ["merge", "--no-ff", "--no-edit", "-m", `Merge ${w.branch}: ${title}`, w.branch]);
  } catch (e) {
    try {
      git(w.root, ["merge", "--abort"]);
    } catch {}
    throw new Error(`merge into ${target} failed and was undone (conflicts or local changes in ${short(w.root)}). The branch ${w.branch} is kept. ${(e as any).stderr?.toString().split("\n")[0] ?? ""}`);
  }
  removeWorktree(w, false);
  return target;
}

export function removeWorktree(w: Worktree, deleteBranch: boolean) {
  try {
    git(w.root, ["worktree", "remove", "--force", w.path]);
  } catch {}
  try {
    git(w.root, ["branch", deleteBranch ? "-D" : "-d", w.branch]);
  } catch {}
}

// ─── Saved state ────────────────────────────────────────────────────────────

export interface SavedSession {
  cwd: string;
  agent: AgentKind;
  sessionId?: string;
  title?: string;
  /** Older files only: the title was set, by the user or from the first prompt. */
  named?: boolean;
  /** The user chose the title; otherwise it follows the agent's title for the conversation. */
  userTitle?: boolean;
  model?: string;
  mode?: string;
  worktree?: Worktree;
}
export interface SavedRepo {
  root: string;
  active: number;
  sessions: SavedSession[];
}
export interface SavedState {
  activeRepo: number;
  repos: SavedRepo[];
}

export function loadState(): SavedState {
  const raw = readJson<any>(TABS_FILE, {});
  let repos: SavedRepo[] = raw.repos ?? [];
  if (!raw.repos && Array.isArray(raw.tabs)) {
    // v0.3 format: one tab per session → group by folder
    const by = new Map<string, SavedRepo>();
    for (const t of raw.tabs) {
      const root = t.worktree?.root ?? t.cwd;
      if (!by.has(root)) by.set(root, { root, active: 0, sessions: [] });
      by.get(root)!.sessions.push({ ...t, worktree: undefined, named: false });
    }
    repos = [...by.values()];
  }
  repos = repos
    .filter((r) => existsSync(r.root))
    .map((r) => ({ ...r, sessions: r.sessions.filter((s) => existsSync(s.cwd)) }))
    .filter((r) => r.sessions.length);
  return { activeRepo: raw.activeRepo ?? 0, repos };
}

export function rememberRecent(dir: string) {
  const recent = readJson<string[]>(RECENT_FILE, []).filter((d) => d !== dir);
  recent.unshift(dir);
  writeJson(RECENT_FILE, recent.slice(0, 30));
}

export const recentDirs = () => readJson<string[]>(RECENT_FILE, []).filter((d) => existsSync(d));
