// File checkpoints for /undo and /changes. A PreToolUse hook snapshots each file
// before Edit/Write touches it; PostToolUse confirms the change happened. Only
// changes made through file tools are tracked, not ones made by Bash commands.

import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { HookCallbackMatcher } from "@anthropic-ai/claude-agent-sdk";
import { diffStat } from "./ui.js";

type Snapshot = Map<string, string | null>; // absolute path → content before (null = did not exist)

export class Checkpoints {
  private turns: { label: string; files: Snapshot }[] = [];
  private current: { label: string; files: Snapshot } | null = null;
  private pending = new Map<string, { path: string; before: string | null }>(); // by tool_use_id
  private original: Snapshot = new Map(); // first-seen content, for /changes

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

  hooks(): Partial<Record<"PreToolUse" | "PostToolUse", HookCallbackMatcher[]>> {
    const matcher = "Edit|MultiEdit|Write|NotebookEdit";
    return {
      PreToolUse: [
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
        {
          matcher,
          hooks: [
            async (_input: any, toolUseId) => {
              const snap = toolUseId ? this.pending.get(toolUseId) : undefined;
              if (!snap) return {};
              this.pending.delete(toolUseId!);
              if (!this.original.has(snap.path)) this.original.set(snap.path, snap.before);
              if (!this.current) this.current = { label: "(background)", files: new Map() };
              if (!this.current.files.has(snap.path)) this.current.files.set(snap.path, snap.before);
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
