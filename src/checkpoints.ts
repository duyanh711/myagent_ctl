// File checkpoints for /undo and /changes. A PreToolUse hook snapshots each file
// before Edit/Write touches it; PostToolUse confirms the change happened.
// Bash commands are covered in a git repo: the files git reports as changed are
// snapshotted before the command and compared after it, so edits made with sed,
// scripts or heredocs show up as diffs and can be undone too.

import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { HookCallbackMatcher } from "@anthropic-ai/claude-agent-sdk";
import type { FileChange } from "./agents/types.js";
import { diffStat } from "./ui.js";

/** Files bigger than this, or binary, are left out of Bash snapshots. */
const MAX_TEXT = 2 << 20;
/** With more changed files than this in the repo, a Bash command is not tracked (too slow to snapshot). */
const MAX_DIRTY = 400;

function git(cwd: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  return new Promise((r) =>
    execFile("git", args, { cwd, maxBuffer: 32 << 20, timeout: 10000 }, (e, out) => r({ ok: !e || (e as any).code === 1, out: out ?? "" })),
  );
}

/** Unified diff hunks (from the first @@ on) between two texts. */
async function hunks(before: string, after: string): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), "mycode-diff-"));
  try {
    writeFileSync(join(dir, "a"), before);
    writeFileSync(join(dir, "b"), after);
    const r = await git(dir, ["diff", "--no-index", "--no-color", "-U2", "a", "b"]);
    const lines = r.out.split("\n");
    const start = lines.findIndex((l) => l.startsWith("@@"));
    if (start >= 0) return lines.slice(start).filter((l, i, a) => l || i < a.length - 1);
  } catch {
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const a = before ? before.split("\n") : [];
  const b = after ? after.split("\n") : [];
  return ["@@", ...a.map((l) => "-" + l), ...b.map((l) => "+" + l)];
}

type Snapshot = Map<string, string | null>; // absolute path → content before (null = did not exist)

export class Checkpoints {
  private turns: { label: string; files: Snapshot }[] = [];
  private current: { label: string; files: Snapshot } | null = null;
  private pending = new Map<string, { path: string; before: string | null }>(); // by tool_use_id
  private original: Snapshot = new Map(); // first-seen content, for /changes
  /** Running Bash commands: the repo's changed files before each, and files tools wrote meanwhile. */
  private bash = new Map<string, { root: string; before: Map<string, string | null | undefined>; touched: Set<string> }>();
  private rootP?: Promise<string | null>;
  /** Called after a Bash command changed files, with their diffs. */
  onBashChanges?: (toolUseId: string, changes: FileChange[]) => void;

  constructor(private cwd: string) {}

  beginTurn(label: string) {
    this.current = { label, files: new Map() };
  }

  endTurn() {
    if (this.current?.files.size) this.turns.push(this.current);
    this.current = null;
  }

  private pathOf(input: any): string | null {
    const p = input?.file_path ?? input?.notebook_path;
    if (typeof p !== "string" || !p) return null;
    return isAbsolute(p) ? p : resolve(this.cwd, p);
  }

  private read(path: string): string | null {
    try {
      return existsSync(path) ? readFileSync(path, "utf8") : null;
    } catch {
      return null;
    }
  }

  /** Text content, null when missing, undefined when binary or too large to snapshot. */
  private readText(path: string): string | null | undefined {
    try {
      if (!existsSync(path)) return null;
      if (statSync(path).size > MAX_TEXT) return undefined;
      const s = readFileSync(path, "utf8");
      return s.includes("\0") ? undefined : s;
    } catch {
      return undefined;
    }
  }

  private root(): Promise<string | null> {
    this.rootP ??= git(this.cwd, ["rev-parse", "--show-toplevel"]).then((r) => (r.ok && r.out.trim() ? r.out.trim() : null));
    return this.rootP;
  }

  /** Absolute paths git sees as changed (modified, staged, untracked, deleted); null when there are too many. */
  private async dirty(root: string): Promise<string[] | null> {
    const r = await git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
    if (!r.ok) return null;
    const parts = r.out.split("\0");
    const paths: string[] = [];
    for (let i = 0; i < parts.length; i++) {
      const e = parts[i];
      if (e.length < 4) continue;
      paths.push(resolve(root, e.slice(3)));
      if (e[0] === "R" || e[0] === "C") paths.push(resolve(root, parts[++i] ?? "")); // the old name follows
    }
    return paths.length > MAX_DIRTY ? null : paths;
  }

  private async beforeBash(toolUseId: string) {
    const root = await this.root();
    if (!root) return;
    const paths = await this.dirty(root);
    if (!paths) return;
    this.bash.set(toolUseId, { root, before: new Map(paths.map((p) => [p, this.readText(p)])), touched: new Set() });
  }

  private async afterBash(toolUseId: string) {
    const run = this.bash.get(toolUseId);
    if (!run) return;
    this.bash.delete(toolUseId);
    const now = await this.dirty(run.root);
    if (!now) return;
    const changes: FileChange[] = [];
    for (const path of new Set([...run.before.keys(), ...now])) {
      if (run.touched.has(path)) continue; // an Edit/Write that ran meanwhile shows its own diff
      // a file that was clean before the command had its committed content
      let before = run.before.has(path) ? run.before.get(path) : undefined;
      if (!run.before.has(path)) {
        const r = await git(run.root, ["show", `HEAD:${relative(run.root, path)}`]);
        before = r.ok && !r.out.includes("\0") ? r.out : null;
      }
      const after = this.readText(path);
      if (before === undefined || after === undefined || before === after) continue;
      this.record(path, before);
      const patch = await hunks(before ?? "", after ?? "");
      changes.push({
        file: relative(this.cwd, path) || path,
        status: before === null ? "new" : after === null ? "deleted" : "modified",
        add: patch.filter((l) => l.startsWith("+")).length,
        del: patch.filter((l) => l.startsWith("-")).length,
        patch,
      });
    }
    if (changes.length) this.onBashChanges?.(toolUseId, changes);
  }

  /** Remember a file's content from before a change, for /undo and /changes. */
  private record(path: string, before: string | null) {
    if (!this.original.has(path)) this.original.set(path, before);
    if (!this.current) this.current = { label: "(background)", files: new Map() };
    if (!this.current.files.has(path)) this.current.files.set(path, before);
  }

  hooks(): Partial<Record<"PreToolUse" | "PostToolUse", HookCallbackMatcher[]>> {
    const matcher = "Edit|MultiEdit|Write|NotebookEdit";
    const bash = (fn: (id: string) => Promise<void>) => ({
      matcher: "Bash",
      hooks: [
        async (_input: any, toolUseId: string | undefined) => {
          if (toolUseId) await fn(toolUseId).catch(() => {});
          return {};
        },
      ],
    });
    return {
      PreToolUse: [
        bash((id) => this.beforeBash(id)),
        {
          matcher,
          hooks: [
            async (input: any, toolUseId) => {
              const path = this.pathOf(input.tool_input);
              if (path && toolUseId) this.pending.set(toolUseId, { path, before: this.read(path) });
              return {};
            },
          ],
        },
      ],
      PostToolUse: [
        bash((id) => this.afterBash(id)),
        {
          matcher,
          hooks: [
            async (_input: any, toolUseId) => {
              const snap = toolUseId ? this.pending.get(toolUseId) : undefined;
              if (!snap) return {};
              this.pending.delete(toolUseId!);
              this.record(snap.path, snap.before);
              for (const run of this.bash.values()) run.touched.add(snap.path);
              return {};
            },
          ],
        },
      ],
    };
  }

  /** Content a file had before Claude first changed it this session ("" if it did not exist). */
  originalOf(path: string): string {
    return this.original.get(path) ?? "";
  }

  get undoable() {
    return this.turns.length;
  }

  /** Restore files changed in the most recent turn that changed any. */
  undo(): { label: string; files: string[] } | null {
    const turn = this.turns.pop();
    if (!turn) return null;
    for (const [path, before] of turn.files) {
      if (before === null) {
        if (existsSync(path)) unlinkSync(path);
      } else writeFileSync(path, before);
    }
    return { label: turn.label, files: [...turn.files.keys()].map((p) => relative(this.cwd, p) || p) };
  }

  /** Files changed this session with +/- line counts against their first-seen content. */
  changes(): { file: string; add: number; del: number; status: "new" | "modified" | "deleted" }[] {
    const rows = [];
    for (const [path, before] of this.original) {
      const now = this.read(path);
      if (now === before) continue;
      const { add, del } = diffStat(before ?? "", now ?? "");
      rows.push({
        file: relative(this.cwd, path) || path,
        add,
        del,
        status: (before === null ? "new" : now === null ? "deleted" : "modified") as "new" | "modified" | "deleted",
      });
    }
    return rows;
  }
}
