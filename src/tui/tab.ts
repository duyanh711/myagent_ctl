// One session = one agent + its conversation in a folder (the repo, or a git worktree of it).
// Sessions are grouped by repo in the tab bar; the class keeps its old name Tab.

import { execFile } from "node:child_process";
import type { Agent, AgentHost, Answer, Ask, FileChange, Todo, Tone, TurnStats } from "../agents/types.js";
import { MarkdownStream } from "../markdown.js";
import { c, describeResult, describeTool, fmtSecs, fmtTokens, renderDiff, renderPatch, renderTodos, setRenderCwd, setRenderWidth, toolDot } from "../ui.js";
import { expandMentions } from "../extras.js";
import { describeImage, type PromptImage } from "../images.js";
import { Editor } from "./editor.js";
import { fit, width, wrap } from "./text.js";

type Block =
  | { kind: "user"; text: string }
  | { kind: "assistant"; text: string; done: boolean }
  | { kind: "thinking"; text: string; done: boolean; start: number; end?: number }
  | { kind: "tool"; id: string; name: string; input: Record<string, any>; sub: boolean; start: number; end?: number; result?: { content: unknown; isError: boolean }; files?: FileChange[] }
  | { kind: "notice"; text: string; tone: Tone }
  | { kind: "summary"; text: string }
  | { kind: "plan"; text: string }
  | { kind: "shell"; cmd: string; output: string; code: number | null }
  | { kind: "lines"; lines: string[] };

type Cached = Block & { _w?: number; _v?: number; _lines?: string[]; _codes?: (string | undefined)[]; v?: number };

export type TabStatus = "idle" | "busy" | "waiting" | "unread" | "error";

export interface PendingAsk {
  ask: Ask;
  resolve: (a: Answer) => void;
  selected: number;
  picked: Set<number>;
  typing: Editor | null;
}

export interface GitChange {
  file: string;
  status: string;
  add: number;
  del: number;
}

let nextId = 1;
const VERBS = ["Thinking", "Pondering", "Brewing", "Crafting", "Cooking", "Musing", "Tinkering", "Noodling", "Hatching", "Conjuring"];

export const NEW_TITLE = "new session";

/** A session title short enough for the tab bar, sidebar and pane titles. */
export function shortTitle(s: string): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > 40 ? t.slice(0, 39) + "…" : t;
}

export class Tab implements AgentHost {
  readonly id = nextId++;
  title: string;
  agent!: Agent;
  blocks: Cached[] = [];
  status: TabStatus = "idle";
  editor: Editor;
  scroll = 0; // lines from the bottom; 0 = follow
  asks: PendingAsk[] = [];
  queue: string[] = [];
  pendingContext: string[] = [];
  /** Images pasted into the prompt, by their [Image #n] number; a message takes the ones it mentions. */
  images = new Map<number, PromptImage>();
  private imageSeq = 0;
  todos: Todo[] = [];
  git: { branch: string; changes: GitChange[] } | null = null;
  /** Set when this session runs in its own git worktree. */
  worktree?: { path: string; branch: string; base: string; root: string };
  /** Started with /bg: runs without being opened. */
  background = false;
  /** The user chose the title (/rename). Otherwise it follows the agent's own title for the conversation. */
  named = false;
  /** Restored from an older mycode, which also set `named` for titles it took from the first prompt. */
  legacyNamed = false;
  showThinking = false;

  totalCost = 0;
  tokensIn = 0;
  tokensOut = 0;
  liveTokens = 0;
  ctxPercent: number | null = null;
  turnStart = 0;
  turnTools = 0;
  verb = "Thinking";
  lastAnswer = "";
  private answerParts: string[] = [];
  private tools = new Map<string, Cached & { kind: "tool" }>();
  private gitTimer: NodeJS.Timeout | null = null;

  constructor(
    readonly cwd: string,
    history: string[],
    private onChange: () => void,
    private onEvent: (tab: Tab, ev: "done" | "waiting" | "error") => void,
  ) {
    this.title = NEW_TITLE;
    this.editor = new Editor(history);
    this.refreshGit();
  }

  get busy() {
    return this.status === "busy" || this.status === "waiting";
  }

  private push(b: Block) {
    this.blocks.push(b as Cached);
    this.changed();
  }

  private touch(b: Cached) {
    b.v = (b.v ?? 0) + 1;
    this.changed();
  }

  changed() {
    this.onChange();
  }

  // ─── Sending ──────────────────────────────────────────────────────────────

  submit(text: string, display = text) {
    if (this.busy) {
      this.queue.push(text);
      this.notice(`queued: ${display.replace(/\s+/g, " ").slice(0, 80)}`, "info");
      return;
    }
    const { text: expanded, attached, images, errors } = expandMentions(text, this.cwd);
    const pasted: PromptImage[] = [];
    for (const m of text.matchAll(/\[Image #(\d+)\]/g)) {
      const img = this.images.get(Number(m[1]));
      if (img && !pasted.includes(img)) pasted.push(img);
    }
    for (const img of pasted) for (const [n, x] of this.images) if (x === img) this.images.delete(n);
    if (!this.named && this.title === NEW_TITLE) {
      // until the agent has a title of its own (after the first turn), use the start of the prompt
      this.title = shortTitle(display.replace(/^\/\S+\s*/, "") || display);
    }
    this.push({ kind: "user", text: display });
    if (attached.length) this.notice(`attached ${attached.join(", ")}`, "info");
    for (const e of errors) this.notice(e, "warn");
    const allImages = [...pasted, ...images];
    const full = this.pendingContext.length ? `${this.pendingContext.splice(0).join("\n\n")}\n\n${expanded}` : expanded;
    this.status = "busy";
    this.turnStart = Date.now();
    this.turnTools = 0;
    this.liveTokens = 0;
    this.verb = VERBS[Math.floor(Math.random() * VERBS.length)];
    this.answerParts = [];
    this.scroll = 0;
    this.agent.send(full, allImages);
    this.changed();
  }

  /** Keep an image for the next message; returns the token that stands for it in the prompt. */
  addImage(img: PromptImage): string {
    const n = ++this.imageSeq;
    this.images.set(n, img);
    return `[Image #${n}]`;
  }

  /** "[Image #1] PNG 812×430 · 96 KB" for a notice. */
  imageLabel(token: string): string {
    const img = this.images.get(Number(token.match(/\d+/)?.[0]));
    return img ? `${token} ${describeImage(img)}` : token;
  }

  interrupt() {
    if (!this.busy) return;
    this.agent.interrupt();
    for (const a of [...this.asks]) a.resolve({ index: -1, text: "" });
    this.asks = [];
    this.notice("interrupted · tell the agent what to do instead", "warn");
  }

  /** Send what is queued right away, as one message: a running turn is stopped and the queue goes next. */
  sendNow(): boolean {
    if (!this.queue.length) return false;
    const text = this.queue.splice(0).join("\n\n");
    if (!this.busy) {
      this.submit(text);
      return true;
    }
    this.queue.push(text); // the end of the stopped turn sends it
    this.agent.interrupt();
    for (const a of [...this.asks]) a.resolve({ index: -1, text: "" });
    this.asks = [];
    this.notice("stopped the turn · sending the queued message now", "warn");
    return true;
  }

  addShell(cmd: string, output: string, code: number | null) {
    this.push({ kind: "shell", cmd, output, code });
    this.pendingContext.push(`<shell command="${cmd}" exit="${code}">\n${output.slice(-8000)}\n</shell>`);
  }

  addLines(lines: string[]) {
    this.push({ kind: "lines", lines });
  }

  /** Take the agent's current title for the conversation, unless the user chose one. Returns whether it changed. */
  async refreshTitle(): Promise<boolean> {
    if (this.named && !this.legacyNamed) return false;
    const t = await this.agent.titles?.().catch(() => undefined);
    if (!t) return false;
    if (this.legacyNamed) {
      this.legacyNamed = false;
      // an older mycode marked titles taken from the first prompt as named: free those, keep real renames
      const head = this.title.replace(/…$/, "").trim();
      if (!t.firstPrompt?.startsWith(head)) return false;
      this.named = false;
    }
    if (!t.title || shortTitle(t.title) === this.title) return false;
    this.title = shortTitle(t.title);
    this.changed();
    return true;
  }

  clearView() {
    this.ctxPercent = null;
    this.blocks = [];
    this.tools.clear();
    this.todos = [];
    this.scroll = 0;
    this.changed();
  }

  refreshGit() {
    if (this.gitTimer) return;
    this.gitTimer = setTimeout(() => {
      this.gitTimer = null;
      execFile("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: this.cwd, timeout: 3000 }, (err, branchOut) => {
        if (err) {
          this.git = null;
          return;
        }
        execFile("git", ["status", "--porcelain=v1", "-uall"], { cwd: this.cwd, timeout: 3000, maxBuffer: 4 << 20 }, (e2, st) => {
          execFile("git", ["diff", "HEAD", "--numstat"], { cwd: this.cwd, timeout: 3000, maxBuffer: 4 << 20 }, (_e3, ns) => {
            const nums = new Map<string, [number, number]>();
            for (const l of (ns || "").split("\n")) {
              const [a, d, f] = l.split("\t");
              if (f) nums.set(f, [Number(a) || 0, Number(d) || 0]);
            }
            const changes: GitChange[] = [];
            for (const l of (e2 ? "" : st).split("\n")) {
              if (!l.trim()) continue;
              const status = l.slice(0, 2).trim() || "M";
              const file = l.slice(3).replace(/^.* -> /, "");
              const [add, del] = nums.get(file) ?? [0, 0];
              changes.push({ file, status, add, del });
            }
            const next = { branch: branchOut.trim(), changes };
            if (JSON.stringify(next) === JSON.stringify(this.git)) return;
            this.git = next;
            this.changed();
          });
        });
      });
    }, 400);
  }

  // ─── AgentHost ────────────────────────────────────────────────────────────

  userEcho(text: string) {
    this.push({ kind: "user", text });
  }

  private current(): (Cached & { kind: "assistant" }) | null {
    const b = this.blocks[this.blocks.length - 1];
    return b && b.kind === "assistant" && !b.done ? (b as any) : null;
  }

  assistantDelta(text: string) {
    const b = this.current();
    if (b) {
      b.text += text;
      this.touch(b);
    } else this.push({ kind: "assistant", text, done: false });
  }

  assistantEnd() {
    const b = this.current();
    if (!b) return;
    b.done = true;
    this.answerParts.push(b.text);
    this.lastAnswer = this.answerParts.join("\n\n");
    this.touch(b);
  }

  assistantText(text: string) {
    this.push({ kind: "assistant", text, done: true });
    this.answerParts.push(text);
    this.lastAnswer = this.answerParts.join("\n\n");
  }

  thinkingDelta(text: string) {
    const b = this.blocks[this.blocks.length - 1] as any;
    if (b && b.kind === "thinking" && !b.done) {
      b.text += text;
      this.touch(b);
    } else this.push({ kind: "thinking", text, done: false, start: Date.now() });
  }

  thinkingEnd() {
    const b = this.blocks[this.blocks.length - 1] as any;
    if (b && b.kind === "thinking") {
      b.done = true;
      b.end = Date.now();
      this.touch(b);
    }
  }

  toolStart(id: string, name: string, input: Record<string, any>, sub: boolean) {
    if (name === "AskUserQuestion" || name === "ExitPlanMode") return;
    const b = { kind: "tool", id, name, input, sub, start: Date.now() } as Cached & { kind: "tool" };
    this.tools.set(id, b);
    if (!sub) this.turnTools++;
    this.push(b);
  }

  toolResult(id: string, content: unknown, isError: boolean) {
    const b = this.tools.get(id);
    if (!b) return;
    b.end = Date.now();
    if (content === undefined) return this.touch(b); // replayed history: no result to show
    b.result = { content, isError };
    b.end = Date.now();
    this.touch(b);
    if (/Edit|Write|Patch|Bash/.test(b.name)) this.refreshGit();
  }

  toolFiles(id: string, files: FileChange[]) {
    const b = this.tools.get(id);
    if (!b) return;
    b.files = files;
    this.touch(b);
  }

  notice(text: string, tone: Tone = "info") {
    this.push({ kind: "notice", text, tone });
  }

  plan(text: string) {
    this.push({ kind: "plan", text });
  }

  setTodos(todos: Todo[]) {
    this.todos = todos;
    this.changed();
  }

  setInfo(info: { model?: string; mode?: string; sessionId?: string; ctxPercent?: number }) {
    if (info.ctxPercent != null) this.ctxPercent = info.ctxPercent;
    if (info.model) this.agent.model = info.model;
    if (info.mode) this.agent.mode = info.mode;
    this.changed();
  }

  setLiveTokens(n: number) {
    this.liveTokens = n;
  }

  turnEnd(s: TurnStats) {
    const b = this.current();
    if (b) this.assistantEnd();
    for (const t of this.tools.values()) if (!t.end) t.end = Date.now();
    const elapsed = Date.now() - this.turnStart;
    if (s.totalCostUsd != null) this.totalCost = s.totalCostUsd;
    this.tokensIn += s.inputTokens ?? 0;
    this.tokensOut += s.outputTokens ?? 0;
    if (!s.ok && s.error && s.error !== "interrupted") this.notice(s.error, "error");
    this.status = s.ok ? "idle" : "error";
    this.agent.contextPercent().then((p) => {
      if (p != null) this.ctxPercent = p;
      const parts = [
        `${s.ok ? c.green("✓") : c.red("✗")} ${fmtSecs(elapsed)}`,
        this.turnTools ? `${this.turnTools} tool${this.turnTools > 1 ? "s" : ""}` : "",
        s.inputTokens != null ? `↑${fmtTokens(s.inputTokens)} ↓${fmtTokens(s.outputTokens ?? 0)}` : "",
        s.costUsd != null ? `$${s.costUsd.toFixed(4)}` : "",
        p != null ? `ctx ${Math.round(p)}%` : "",
      ].filter(Boolean);
      this.push({ kind: "summary", text: parts.join(c.gray(" · ")) });
      this.refreshGit();
      this.onEvent(this, s.ok ? "done" : "error");
      const next = this.queue.shift();
      if (next) this.submit(next);
    });
  }

  ask(a: Ask): Promise<Answer> {
    return new Promise((resolve) => {
      this.asks.push({
        ask: a,
        selected: 0,
        picked: new Set(),
        typing: null,
        resolve: (ans) => {
          this.asks = this.asks.filter((x) => x.ask !== a);
          if (this.status === "waiting" && !this.asks.length) this.status = "busy";
          resolve(ans);
          this.changed();
        },
      });
      this.status = "waiting";
      this.onEvent(this, "waiting");
      this.changed();
    });
  }

  // ─── Rendering ────────────────────────────────────────────────────────────

  /** The block each line of the last render() came from (for mouse clicks). */
  lineBlocks: any[] = [];
  /** The code block text each line of the last render() belongs to, if any (click to copy). */
  lineCodes: (string | undefined)[] = [];

  render(w: number, frame: number): string[] {
    setRenderCwd(this.cwd);
    const out: string[] = [];
    const map: any[] = [];
    const codes: (string | undefined)[] = [];
    for (const b of this.blocks) {
      const animated = (b.kind === "tool" && !b.end) || (b.kind === "thinking" && !b.done);
      if (animated || b._w !== w || b._v !== (b.v ?? 0) || !b._lines) {
        b._codes = undefined;
        b._lines = this.renderBlock(b, w, frame);
        b._w = w;
        b._v = b.v ?? 0;
      }
      out.push(...b._lines);
      for (let i = 0; i < b._lines.length; i++) {
        map.push(b);
        codes.push(b._codes?.[i]);
      }
    }
    this.lineBlocks = map;
    this.lineCodes = codes;
    return out;
  }

  /** @param codes if given, filled with the code block text behind each returned line */
  private md(text: string, w: number, first: string, rest = "  ", codes?: (string | undefined)[]): string[] {
    setRenderWidth(w - 2);
    const lines: string[] = [];
    const idx: (number | undefined)[] = [];
    const s = new MarkdownStream(
      (l, code) => {
        lines.push(l);
        idx.push(code);
      },
      { copyHint: codes ? "click to copy" : undefined },
    );
    s.push(text);
    s.flush();
    const out: string[] = [];
    lines.forEach((l, i) => {
      // hanging indent for list items and quotes
      const lead = l.replace(/\x1b\[[0-9;]*m/g, "").match(/^(\s*(?:[•◦☐☒▎]|\d+[.)])\s)/);
      const wrapped = wrap(l, w - 2, lead ? " ".repeat(width(lead[1])) : "");
      wrapped.forEach((x, j) => {
        out.push((i === 0 && j === 0 ? first : rest) + x);
        codes?.push(idx[i] === undefined ? undefined : s.codeBlocks[idx[i]!]);
      });
    });
    return out;
  }

  private renderBlock(b: Cached, w: number, frame: number): string[] {
    switch (b.kind) {
      case "user": {
        const rows: string[] = [""];
        const lines = b.text.split("\n");
        lines.slice(0, 30).forEach((l, i) => {
          for (const x of wrap(l, w - 4)) rows.push(c.panel(fit((rows.length === 1 && i === 0 ? c.accent(" › ") : "   ") + x, w)));
        });
        if (lines.length > 30) rows.push(c.panel(fit(c.gray(`   … ${lines.length - 30} more lines`), w)));
        return rows;
      }
      case "assistant": {
        const codes: (string | undefined)[] = [undefined];
        const lines = ["", ...this.md(b.text, w, c.accent("⏺ "), "  ", codes)];
        b._codes = codes;
        return lines;
      }
      case "thinking": {
        if (b.done && !b.text.trim()) return [];
        const secs = fmtSecs((b.end ?? Date.now()) - b.start);
        if (!this.showThinking) return ["", c.gray(c.italic(`✻ ${b.done ? "Thought for " + secs : "Thinking… " + secs}`) + c.dim("  (ctrl+o to show)"))];
        return ["", c.gray(c.italic(`✻ Thinking (${secs})`)), ...b.text.split("\n").flatMap((l) => wrap(l, w - 4).map((x) => c.gray(c.italic("┊ " + x))))];
      }
      case "tool":
        return this.renderTool(b, w, frame);
      case "notice": {
        const color = b.tone === "error" ? c.red : b.tone === "warn" ? c.yellow : b.tone === "ok" ? c.green : c.gray;
        const icon = b.tone === "error" ? "✗" : b.tone === "warn" ? "⏹" : b.tone === "ok" ? "✓" : "·";
        return wrap(color(`  ${icon} ${b.text}`), w, "    ");
      }
      case "summary":
        return ["", "  " + c.gray(b.text)];
      case "plan": {
        const body = this.md(b.text, w - 2, c.blue("│ "), c.blue("│ "));
        return ["", c.blue("╭─ ") + c.bold(c.blue("Plan")), ...body, c.blue("╰─")];
      }
      case "shell": {
        const lines = b.output.replace(/\n$/, "").split("\n");
        const shown = lines.slice(-15);
        return [
          "",
          c.green("$ ") + c.bold(b.cmd) + (b.code ? c.red(`  exit ${b.code}`) : ""),
          ...(lines.length > 15 ? [c.gray(`  … ${lines.length - 15} earlier lines`)] : []),
          ...shown.flatMap((l) => wrap(c.gray("  " + l), w)),
          c.gray("  ↳ shared with the agent in your next message"),
        ];
      }
      case "lines":
        return b.lines.flatMap((l) => wrap(l, w));
    }
  }

  private renderTool(b: Cached & { kind: "tool" }, w: number, frame: number): string[] {
    setRenderWidth(w - 4);
    const pre = b.sub ? c.gray("  │ ") : "";
    const running = !b.end;
    const dot = running ? (frame % 2 ? c.accent("⏺") : c.dim(c.accent("⏺"))) : b.result?.isError ? c.red("⏺") : toolDot(b.name);
    if (b.name === "TodoWrite" && Array.isArray(b.input.todos)) {
      return ["", `${pre}${dot} ${c.bold("Update Todos")}`, ...renderTodos(b.input.todos).map((t, i) => `${pre}  ${i === 0 ? c.gray("⎿") : " "}  ${t}`)];
    }
    const head = fit(`${pre}${dot} ${describeTool(b.name, b.input)}`, w, true).trimEnd();
    const rows = b.sub ? [head] : ["", head];
    if (!b.sub) {
      if (b.name === "Edit" && typeof b.input.old_string === "string") rows.push(...renderDiff(b.input.old_string, String(b.input.new_string ?? "")).map((l) => "    " + l));
      else if (b.name === "MultiEdit" && Array.isArray(b.input.edits))
        for (const e of b.input.edits.slice(0, 4)) rows.push(...renderDiff(String(e.old_string ?? ""), String(e.new_string ?? ""), 8).map((l) => "    " + l));
      else if (b.name === "Write" && typeof b.input.content === "string") {
        const all = b.input.content.replace(/\n$/, "").split("\n");
        rows.push(...renderDiff("", all.slice(0, 8).join("\n"), 8).map((l) => "    " + l));
        if (all.length > 8) rows.push(c.gray(`    … ${all.length} lines total`));
      }
      if (b.files?.length) rows.push(...renderPatch(b.files, 20).map((l) => "    " + l));
    }
    if (b.result) {
      const t = b.end! - b.start;
      const time = t > 1500 ? c.gray(` (${fmtSecs(t)})`) : "";
      let summary = describeResult(b.result.content, b.result.isError);
      if (!b.result.isError) {
        const text = typeof b.result.content === "string" ? b.result.content : Array.isArray(b.result.content) ? (b.result.content as any[]).map((x) => x?.text ?? "").join("\n") : "";
        const n = text.split("\n").filter((l) => l.trim()).length;
        if (b.name === "Read") summary = c.gray(`Read ${n} lines`);
        else if (b.name === "Glob") summary = c.gray(`Found ${n} files`);
        else if (/^(Edit|MultiEdit)$/.test(b.name)) summary = c.gray("Updated");
        else if (b.name === "Write") summary = c.gray("Written");
      }
      rows.push(fit(`${pre}  ${c.gray("⎿")}  ${summary}${time}`, w).trimEnd());
    }
    return rows;
  }
}
