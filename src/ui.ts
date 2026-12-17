// Terminal rendering helpers: colors, boxes, tool-call summaries, diffs, a spinner.

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const trueColor = /truecolor|24bit/i.test(process.env.COLORTERM ?? "");
const wrap = (open: string, close: string) => (s: string) =>
  useColor ? `\x1b[${open}m${s}\x1b[${close}m` : s;

export const c = {
  bold: wrap("1", "22"),
  dim: wrap("2", "22"),
  italic: wrap("3", "23"),
  underline: wrap("4", "24"),
  inverse: wrap("7", "27"),
  red: wrap("31", "39"),
  green: wrap("32", "39"),
  yellow: wrap("33", "39"),
  blue: wrap("34", "39"),
  magenta: wrap("35", "39"),
  cyan: wrap("36", "39"),
  gray: wrap("90", "39"),
  /** Brand color (warm orange). */
  accent: wrap("38;5;209", "39"),
  /** Inline code. */
  code: wrap("38;5;180", "39"),
  /** Codex brand color. */
  teal: wrap("38;5;79", "39"),
  /** Subtle background for user messages and selections. */
  panel: wrap("48;5;236", "49"),
  select: wrap("48;5;238", "49"),
  /** Faint diff backgrounds, so the code on them stays readable. */
  addBg: wrap(trueColor ? "48;2;24;44;30" : "48;5;234", "49"),
  delBg: wrap(trueColor ? "48;2;48;24;26" : "48;5;234", "49"),
};

export const out = (s = "") => process.stdout.write(s);
export const line = (s = "") => process.stdout.write(s + "\n");

let renderWidth = 0;
/** Width that Markdown, diffs and summaries are laid out for (the chat pane in the full-screen UI). */
export const setRenderWidth = (w: number) => (renderWidth = w);
export const termWidth = () => Math.max(30, renderWidth || Math.min(process.stdout.columns || 100, 160));

const ANSI = /\x1b\[[0-9;]*m/g;
const WIDE = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦\u{1F300}-\u{1FAFF}]/u;

/** Printed width of a string: ignores color codes and combining marks, counts CJK/emoji as 2. */
export function visibleWidth(s: string): number {
  let w = 0;
  for (const ch of s.replace(ANSI, "").normalize("NFC")) {
    if (/\p{M}/u.test(ch)) continue;
    w += WIDE.test(ch) ? 2 : 1;
  }
  return w;
}

export const stripAnsi = (s: string) => s.replace(ANSI, "");

export const padEnd =(s: string, w: number) => s + " ".repeat(Math.max(0, w - visibleWidth(s)));

export function truncate(s: string, max = 100): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > max ? one.slice(0, max - 1) + "…" : one;
}

/** Cut one line (no wrapping) to `max` visible characters. */
export const clip = (s: string, max: number) => (s.length > max ? s.slice(0, max - 1) + "…" : s);

export function box(lines: string[], color: (s: string) => string = c.accent): string {
  const w = Math.max(...lines.map(visibleWidth));
  return [
    color("╭" + "─".repeat(w + 2) + "╮"),
    ...lines.map((l) => color("│") + " " + padEnd(l, w) + " " + color("│")),
    color("╰" + "─".repeat(w + 2) + "╯"),
  ].join("\n");
}

export const fmtTokens = (n: number) => (n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n));
export const fmtSecs = (ms: number) =>
  ms < 60_000 ? (ms / 1000).toFixed(1) + "s" : `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`;

/** A text bar like ████░░░░ for a 0–100 percentage. */
export function bar(pct: number, width = 20): string {
  const filled = Math.round((Math.min(100, Math.max(0, pct)) / 100) * width);
  const color = pct > 80 ? c.red : pct > 50 ? c.yellow : c.green;
  return color("█".repeat(filled)) + c.gray("░".repeat(width - filled));
}

// ─── Tool calls ─────────────────────────────────────────────────────────────

const TOOL_COLOR: Record<string, (s: string) => string> = {
  Read: c.cyan, Glob: c.cyan, Grep: c.cyan, LS: c.cyan,
  Edit: c.yellow, MultiEdit: c.yellow, Write: c.yellow, NotebookEdit: c.yellow,
  Bash: c.green, BashOutput: c.green,
  WebFetch: c.blue, WebSearch: c.blue,
  Task: c.magenta, Agent: c.magenta,
  TodoWrite: c.accent,
};

export const toolDot = (name: string) => (TOOL_COLOR[name] ?? c.accent)("⏺");

/** One-line description of a tool call, e.g. `Bash(npm test)`. */
export function describeTool(name: string, input: Record<string, unknown>): string {
  const str = (k: string) => (typeof input[k] === "string" ? (input[k] as string) : "");
  let arg: string;
  switch (name) {
    case "Bash":
      arg = str("command");
      break;
    case "Read":
    case "Write":
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      arg = relPath(str("file_path") || str("notebook_path"));
      break;
    case "Glob":
    case "Grep":
      arg = str("pattern") + (str("path") ? ` in ${relPath(str("path"))}` : "");
      break;
    case "WebFetch":
      arg = str("url");
      break;
    case "WebSearch":
      arg = str("query");
      break;
    case "Task":
    case "Agent":
      arg = str("description");
      break;
    case "TodoWrite":
      arg = "";
      break;
    default: {
      // Show the first plain string argument (e.g. Skill(python-conventions)), else compact JSON.
      const first = Object.values(input).find((v) => typeof v === "string" && v.length < 200) as string | undefined;
      arg = first ?? (Object.keys(input).length ? JSON.stringify(input) : "");
    }
  }
  const shown = name.startsWith("mcp__") ? name.split("__").slice(1).join(":") : name;
  return `${c.bold(shown)}${arg ? c.gray("(") + truncate(arg, termWidth() - shown.length - 12) + c.gray(")") : ""}`;
}

let renderCwd = "";
/** Folder that tool paths are shown relative to (the session's folder in the full-screen UI). */
export const setRenderCwd = (d: string) => (renderCwd = d);
const relPath = (p: string) => {
  const base = renderCwd || process.cwd();
  return p.startsWith(base + "/") ? p.slice(base.length + 1) : p;
};

/** Short summary of a tool_result block's content. */
export function describeResult(content: unknown, isError: boolean): string {
  let text = "";
  if (typeof content === "string") text = content;
  else if (Array.isArray(content))
    text = content
      .map((b: any) => (b?.type === "text" ? b.text : b?.type ? `[${b.type}]` : ""))
      .join("\n");
  const lines = text.split("\n").filter((l) => l.trim()).length;
  const max = termWidth() - 12;
  if (isError) return c.red(truncate(text || "error", max));
  if (lines <= 1) return c.gray(truncate(text || "(no output)", max));
  return c.gray(`${truncate(text.split("\n").find((l) => l.trim()) ?? "", max - 16)}  … ${lines} lines`);
}

/** Render a TodoWrite list as checkboxes. */
export function renderTodos(todos: any[]): string[] {
  return todos.map((t) => {
    const s = String(t.content ?? t.activeForm ?? "");
    if (t.status === "completed") return c.green("☒ ") + c.gray(c.dim(s));
    if (t.status === "in_progress") return c.accent("◐ ") + c.bold(s);
    return c.gray("☐ ") + s;
  });
}

// ─── Diffs ──────────────────────────────────────────────────────────────────

/** Colored -/+ lines for replacing `oldS` with `newS`, trimmed to the lines that differ. */
export function renderDiff(oldS: string, newS: string, maxLines = 16): string[] {
  const a = oldS === "" ? [] : oldS.split("\n");
  const b = newS === "" ? [] : newS.split("\n");
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  const del = a.slice(p, a.length - s);
  const add = b.slice(p, b.length - s);
  const w = termWidth() - 10;
  const rows: string[] = [];
  if (p > 0) rows.push(c.gray("  " + clip(a[p - 1], w)));
  for (const l of del) rows.push(c.delBg(c.red("- ") + clip(l, w)));
  for (const l of add) rows.push(c.addBg(c.green("+ ") + clip(l, w)));
  if (s > 0) rows.push(c.gray("  " + clip(a[a.length - s], w)));
  if (rows.length > maxLines) {
    const hidden = rows.length - maxLines;
    return [...rows.slice(0, maxLines), c.gray(`  … ${hidden} more lines`)];
  }
  return rows;
}

/** Colored diffs of files a command changed: a header per file, then its hunks (⋯ between them). */
export function renderPatch(files: { file: string; status: string; add: number; del: number; patch: string[] }[], maxLines = 16): string[] {
  const w = termWidth() - 10;
  const rows: string[] = [];
  for (const f of files) {
    const tag = f.status === "new" ? " (new)" : f.status === "deleted" ? " (deleted)" : "";
    rows.push(`${c.bold("✎ " + f.file)}${c.gray(tag)}  ${c.green("+" + f.add)} ${c.red("-" + f.del)}`);
    let hunk = 0;
    for (const l of f.patch) {
      if (l.startsWith("@@")) {
        if (hunk++) rows.push(c.gray("  ⋯"));
      } else if (l.startsWith("+")) rows.push(c.addBg(c.green("+ ") + clip(l.slice(1), w)));
      else if (l.startsWith("-")) rows.push(c.delBg(c.red("- ") + clip(l.slice(1), w)));
      else if (!l.startsWith("\\")) rows.push(c.gray("  " + clip(l.slice(1), w)));
    }
  }
  if (rows.length > maxLines) return [...rows.slice(0, maxLines), c.gray(`  … ${rows.length - maxLines} more lines · click for the full diff`)];
  return rows;
}

export function diffStat(oldS: string, newS: string): { add: number; del: number } {
  const a = oldS ? oldS.split("\n") : [];
  const b = newS ? newS.split("\n") : [];
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  return { del: a.length - p - s, add: b.length - p - s };
}

// ─── Spinner ────────────────────────────────────────────────────────────────

const VERBS = ["Thinking", "Pondering", "Brewing", "Crafting", "Cooking", "Musing", "Tinkering", "Noodling"];

export class Spinner {
  private frames = ["✶", "✸", "✹", "✺", "✹", "✸"];
  private i = 0;
  private timer: NodeJS.Timeout | null = null;
  private label = "";
  private since = 0;
  /** Set by the session to show live output-token counts. */
  tokens = 0;

  start(label?: string) {
    if (!process.stdout.isTTY) return;
    this.label = label ?? VERBS[Math.floor(Math.random() * VERBS.length)];
    if (this.timer) return;
    if (!this.since) this.since = Date.now();
    this.timer = setInterval(() => this.draw(), 100);
  }

  private draw() {
    const secs = Math.floor((Date.now() - this.since) / 1000);
    const extra = [`${secs}s`, this.tokens ? `↓ ${fmtTokens(this.tokens)} tokens` : "", "esc to interrupt"]
      .filter(Boolean)
      .join(" · ");
    out(`\r\x1b[2K${c.accent(this.frames[this.i++ % this.frames.length])} ${c.accent(this.label + "…")} ${c.gray("(" + extra + ")")}`);
  }

  /** Show the spinner again with its previous label (after a prompt hid it). */
  resume() {
    if (!process.stdout.isTTY || this.timer || !this.since) return;
    this.timer = setInterval(() => this.draw(), 100);
  }

  stop() {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    out("\r\x1b[2K");
  }

  /** Forget the elapsed time; call when a turn ends. */
  reset() {
    this.stop();
    this.since = 0;
    this.tokens = 0;
  }
}
