// The full-screen app. Tabs are repos; each repo holds sessions (agent conversations),
// listed in the sidebar. Overview (ctrl+o) shows every session of every repo.

import { execFile, spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { listSessions } from "@anthropic-ai/claude-agent-sdk";
import { SETTINGS, findSetting, parseSetting, saveSetting, settingText, type Config, type SettingDef } from "../config.js";
import type { AgentKind, McpServer } from "../agents/types.js";
import { ClaudeAgent } from "../agents/claude.js";
import { CodexAgent } from "../agents/codex.js";
import { codeBlocksOf } from "../markdown.js";
import { c, bar, fmtSecs, fmtTokens, stripAnsi, renderTodos, describeTool, renderDiff, renderPatch, setRenderWidth } from "../ui.js";
import { clipboardProblem, copyToClipboard, loadHistory, makeCompleter, notify, saveHistory } from "../extras.js";
import { imagesFromPaste, readClipboardImage, type PromptImage } from "../images.js";
import { authActions, claudeStatus, envOverride, hasClaudeCli, runAuth, type AuthAction } from "../auth.js";
import { Editor } from "./editor.js";
import { InputParser, Screen, type Key } from "./term.js";
import { paint, posAt, selectedText, type Box, type Sel } from "./select.js";
import { NEW_TITLE, Tab, shortTitle } from "./tab.js";
import { fit, fuzzy, width, wrap } from "./text.js";
import {
  TABS_FILE, home, short, writeJson, hasCodex, isGitRepo, findRepos, createWorktree, worktreeDiff, worktreeStat,
  mergeWorktree, removeWorktree, loadState, rememberRecent, recentDirs, type SavedSession, type Worktree,
} from "./workspace.js";

const SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const STAR = ["✶", "✸", "✹", "✺", "✹", "✸"];
const STATUS_ORDER = { waiting: 0, error: 1, busy: 2, unread: 3, idle: 4 } as const;
const STATUS_TEXT = { waiting: "needs you", error: "error", busy: "working", unread: "done", idle: "idle" } as const;
/** The label on a code block's top border (see Tab.md) and what it reads right after a copy, padded to the same width. */
const COPY_HINT = " ⧉ click to copy ";
const COPIED_HINT = " ✓ copied        ";

interface Item {
  label: string;
  hint?: string;
  value?: any;
}
interface Picker {
  type: "picker";
  title: string;
  items: Item[];
  query: Editor;
  selected: number;
  placeholder?: string;
  custom?: string; // label for "use what I typed"
  onPick: (item: Item | null, text: string) => void;
}
interface Info {
  type: "info";
  title: string;
  lines: string[];
  scroll: number;
}
type Overlay = Picker | Info;

/** A tab: one folder (usually a git repo) with its sessions. */
export interface Repo {
  root: string;
  title: string;
  sessions: Tab[];
  active: number;
}

interface OpenOpts {
  resume?: string;
  model?: string;
  mode?: string;
  title?: string;
  named?: boolean;
  legacyNamed?: boolean;
  worktree?: Worktree;
  activate?: boolean;
  background?: boolean;
}

/** "120 chars (3 lines)" */
function describeText(text: string): string {
  const n = text.split("\n").length;
  return `${text.length} chars${n > 1 ? ` (${n} lines)` : ""}`;
}

/** Whether Claude Code has a session file for this id (a session started but never used leaves none). */
function listSessionFile(cwd: string, id: string): boolean {
  const dir = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
  return existsSync(join(dir, `${id}.jsonl`));
}

export class App {
  repos: Repo[] = [];
  activeRepo = 0;
  private screen = new Screen();
  private parser = new InputParser();
  private overlay: Overlay | null = null;
  private sidebar = true;
  /** Show the repo's sessions side by side (F3 or /split). */
  private split = false;
  private frame = 0;
  private scheduled = false;
  private quitArmed = 0;
  /** ctrl+x was pressed: the next key finishes the chord (s: send the queue now). */
  private chordX = false;
  private compSel = 0;
  private compKey = "";
  private showThinking: boolean;
  private history = loadHistory();
  private codexAvailable = hasCodex();
  private repoCache: string[] | null = null;
  private notice = "";
  private noticeUntil = 0;
  private mouse = true;
  /** Clickable regions of the last frame. */
  private hits: { row: number; x1: number; x2: number; fn: () => void; layer: "base" | "overlay" }[] = [];
  private overlayBox: { x: number; y: number; w: number; h: number } | null = null;
  /** Areas a mouse selection stays inside (chat, sidebar, split panes, dialog), from the last frame. */
  private boxes: Box[] = [];
  /** Left button held: where it went down, where it is now, and whether it has moved (a drag, not a click). */
  private press: { x: number; y: number; lx: number; ly: number; moved: boolean } | null = null;
  /** The text selected with the mouse, kept highlighted until esc or another key. */
  private sel: Sel | null = null;
  /** Scrolls a chat pane while a drag is held above or below it. */
  private dragScroll: ReturnType<typeof setInterval> | null = null;
  /** The code block just copied: its "click to copy" label reads "✓ copied" for a moment. */
  private copied: { code: string; until: number } | null = null;

  constructor(private config: Config) {
    this.showThinking = config.showThinking;
  }

  get repo(): Repo {
    return this.repos[this.activeRepo];
  }
  get tab(): Tab {
    return this.repo.sessions[this.repo.active];
  }
  private get sessions(): Tab[] {
    return this.repos.flatMap((r) => r.sessions);
  }
  private repoOf(t: Tab): Repo | undefined {
    return this.repos.find((r) => r.sessions.includes(t));
  }

  // ─── Lifecycle ────────────────────────────────────────────────────────────

  start() {
    if (!process.stdin.isTTY) throw new Error("mycode needs an interactive terminal (use -p for one-shot mode)");
    process.stdin.setRawMode(true);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (d: string) => {
      for (const k of this.parser.parse(d)) {
        try {
          this.key(k);
        } catch (e) {
          this.flash(`error: ${(e as Error).message}`);
        }
      }
      this.schedule();
    });
    process.stdout.on("resize", () => {
      this.screen.invalidate();
      this.schedule();
    });
    const restore = () => this.screen.leave();
    process.on("exit", restore);
    process.on("uncaughtException", (e) => {
      restore();
      console.error(e);
      process.exit(1);
    });
    process.on("SIGTERM", () => this.quit());
    this.screen.enter();
    setInterval(() => {
      this.frame++;
      // Pick up commits, checkouts and edits made outside mycode (another terminal, the editor).
      if (this.frame % 25 === 0) this.repo?.sessions[this.repo.active]?.refreshGit();
      if (this.sessions.some((t) => t.busy) || this.noticeUntil) this.schedule();
      if (this.noticeUntil && Date.now() > this.noticeUntil) this.noticeUntil = 0;
    }, 120);
    this.schedule();
  }

  quit() {
    this.saveState();
    for (const t of this.sessions) t.agent.close();
    this.screen.leave();
    try {
      process.stdin.setRawMode(false);
    } catch {}
    const cost = this.sessions.reduce((a, t) => a + t.totalCost, 0);
    if (cost) console.log(c.gray(`session cost: $${cost.toFixed(4)}`));
    console.log(c.gray(`${this.repos.length} repo tab(s), ${this.sessions.length} session(s) saved · reopen with: mycode   (fresh start: mycode --fresh)`));
    process.exit(0);
  }

  private schedule() {
    if (this.scheduled) return;
    this.scheduled = true;
    setTimeout(() => {
      this.scheduled = false;
      this.render();
    }, 16);
  }

  private flash(msg: string) {
    this.notice = msg;
    this.noticeUntil = Date.now() + 4000;
    this.schedule();
  }

  // ─── Repos & sessions ─────────────────────────────────────────────────────

  /** Open a session for `root` (creating its repo tab if needed). */
  openSession(root: string, kind: AgentKind, opts: OpenOpts = {}): Tab {
    let ri = this.repos.findIndex((r) => r.root === root);
    if (ri < 0) {
      this.repos.push({ root, title: basename(root) || root, sessions: [], active: 0 });
      ri = this.repos.length - 1;
    }
    const repo = this.repos[ri];
    const cwd = opts.worktree?.path ?? root;
    const tab = new Tab(cwd, this.history, () => this.schedule(), (t, ev) => this.sessionEvent(t, ev));
    tab.showThinking = this.showThinking;
    tab.worktree = opts.worktree;
    tab.background = !!opts.background;
    if (opts.title) tab.title = opts.title;
    tab.named = !!opts.named;
    tab.legacyNamed = !!opts.legacyNamed;
    this.attachAgent(tab, kind, opts);
    if (opts.resume) tab.refreshTitle().then((changed) => changed && this.saveState());
    repo.sessions.push(tab);
    if (opts.activate !== false) {
      this.activeRepo = ri;
      repo.active = repo.sessions.length - 1;
    }
    rememberRecent(root);
    this.saveState();
    return tab;
  }

  private attachAgent(tab: Tab, kind: AgentKind, opts: { resume?: string; model?: string; mode?: string } = {}) {
    if (kind === "codex") tab.agent = new CodexAgent(tab, opts);
    else {
      const agent = new ClaudeAgent(tab, this.config, opts);
      tab.agent = agent;
      if (opts.resume) agent.loadHistory();
    }
  }

  private viewed(t: Tab) {
    if (t.status === "unread") t.status = "idle";
    t.refreshGit();
  }

  private switchRepo(i: number) {
    if (i < 0 || i >= this.repos.length) return;
    this.activeRepo = i;
    this.viewed(this.tab);
    this.schedule();
  }

  private toggleSplit() {
    this.split = !this.split;
    const n = this.repo?.sessions.length ?? 0;
    if (this.split && n < 2) this.flash("split view on · open another session with ctrl+n to see two side by side");
    else this.flash(this.split ? "split view on · click a pane to type there · F3 to go back" : "split view off");
    this.schedule();
  }

  private focusSession(t: Tab) {
    const i = this.repo.sessions.indexOf(t);
    if (i >= 0 && i !== this.repo.active) this.switchSession(i);
  }

  /** The sessions shown in split view: up to `max` of this repo's, always including the active one. */
  private splitSessions(max: number): Tab[] {
    const all = this.repo.sessions;
    if (all.length <= max) return all;
    const others = all.filter((s) => s !== this.tab).slice(0, max - 1);
    return all.filter((s) => s === this.tab || others.includes(s));
  }

  /** One session's conversation in a w×h box at (x0, row0), with its click targets. */
  private chatPane(t: Tab, x0: number, row0: number, w: number, h: number, focused: boolean): string[] {
    let chat: string[] = t.blocks.length ? t.render(w - 2, this.frame) : this.welcome(t, w - 2, h);
    if (t.busy) {
      const secs = Math.floor((Date.now() - t.turnStart) / 1000);
      const color = this.agentColor(t.agent.kind);
      const info = [`${secs}s`, t.liveTokens ? `↓ ${fmtTokens(t.liveTokens)} tokens` : "", "esc to interrupt"].filter(Boolean).join(" · ");
      chat = [...chat, "", t.status === "waiting" ? c.yellow("◆ waiting for your answer below") : `${color(STAR[this.frame % STAR.length])} ${color(t.verb + "…")} ${c.gray("(" + info + ")")}`];
    }
    const maxScroll = Math.max(0, chat.length - h);
    if (t.scroll > maxScroll) t.scroll = maxScroll;
    const end = chat.length - t.scroll;
    const startIdx = Math.max(0, end - h);
    const visible = chat.slice(startIdx, end);
    const copied = this.copied && Date.now() < this.copied.until ? this.copied.code : undefined;
    if (copied !== undefined && t.blocks.length)
      visible.forEach((l, i) => {
        if (t.lineCodes[startIdx + i] === copied && l.includes(COPY_HINT)) visible[i] = l.replace(COPY_HINT, c.green(COPIED_HINT));
      });
    const pad = h - visible.length;
    while (visible.length < h) visible.unshift("");
    if (t.scroll > 0) visible[visible.length - 1] = c.select(c.yellow(` ↓ ${t.scroll} more lines · click or End to follow `));
    const code = t.blocks.length ? chat.map((_, i) => t.lineCodes[i] !== undefined) : undefined;
    this.boxes.push({ x1: x0, x2: x0 + w, y1: row0, y2: row0 + h, content: { key: t, lines: chat.map((l) => " " + l), first: startIdx - pad, code } });
    const out: string[] = [];
    for (let i = 0; i < h; i++) {
      out.push(fit(" " + visible[i], w));
      const row = row0 + i;
      if (!focused) {
        this.hit(row, x0, x0 + w, () => this.focusSession(t));
        continue;
      }
      const idx = startIdx + i - pad;
      const block = i >= pad && t.blocks.length ? t.lineBlocks[idx] : undefined;
      const code = i >= pad && t.blocks.length ? t.lineCodes[idx] : undefined;
      if (t.scroll > 0 && i === h - 1) this.hit(row, x0, x0 + w, () => (t.scroll = 0));
      else if (code !== undefined) this.hit(row, x0, x0 + w, () => this.copyCode(code));
      else if (block && (block.kind === "tool" || block.kind === "shell" || block.kind === "thinking")) this.hit(row, x0, x0 + w, () => this.clickBlock(t, block));
    }
    return out;
  }

  /**
   * Split view: the repo's sessions in a grid of panes. Each pane has a title row, its conversation,
   * and its own input box (or the question it is waiting on). Returns h lines of width w and the cursor.
   */
  private splitPanes(
    w: number,
    h: number,
    comp: { items: Item[]; token: string },
    popupFor: (w: number) => string[],
  ): { lines: string[]; cursor: { row: number; col: number } | null } {
    const cols = w >= 2 * 44 + 1 ? 2 : 1;
    const maxRows = Math.max(1, Math.floor(h / 10));
    const panes = this.splitSessions(Math.min(4, cols * maxRows));
    const nCols = panes.length === 1 ? 1 : cols;
    const nRows = Math.ceil(panes.length / nCols);
    const out: string[] = Array.from({ length: h }, () => "");
    const ph = Math.floor((h - (nRows - 1)) / nRows);
    let cursor: { row: number; col: number } | null = null;
    for (let r = 0; r < nRows; r++) {
      const row = panes.slice(r * nCols, r * nCols + nCols);
      const top = r * (ph + 1); // line index of this row's title, inside the chat area
      const rh = r === nRows - 1 ? h - top : ph; // the last row takes the leftover lines
      let x = 0;
      row.forEach((t, ci) => {
        const pw = ci === row.length - 1 ? w - x : Math.floor((w - (nCols - 1)) / nCols);
        const focused = t === this.tab;
        const last = ci === row.length - 1;
        const sep = last ? "" : c.gray("│");

        // title row
        const color = this.agentColor(t.agent.kind);
        const title = ` ${this.statusIcon(t)} ${focused ? c.bold(t.title) : t.title}  ${color(t.agent.displayName)}${t.worktree ? c.cyan(" ⎇") : ""} `;
        const rule = (n: number) => (focused ? c.accent("━".repeat(n)) : c.gray("─".repeat(n)));
        const label = rule(2) + title;
        const lw = Math.min(width(label), pw);
        out[top] += fit(label, lw) + rule(pw - lw) + (last ? "" : c.gray("┬"));
        this.hit(1 + top, x, x + pw, () => this.focusSession(t));

        // input box or pending question, completions above it (focused pane only)
        const box = t.asks.length ? this.renderAsk(t, pw) : { ...this.renderInput(t, pw, !focused), options: [] as { line: number; index: number }[] };
        const room = Math.max(3, rh - 3); // keep at least two lines of conversation
        const boxLines = box.lines.length > room ? [...box.lines.slice(0, room - 1), box.lines[box.lines.length - 1]] : box.lines;
        const pop = focused ? popupFor(pw).slice(0, Math.max(0, rh - 3 - boxLines.length)) : [];
        const bodyH = Math.max(1, rh - 1 - pop.length - boxLines.length);
        const body = this.chatPane(t, x, 1 + top + 1, pw, bodyH, focused);
        [...body, ...pop, ...boxLines].forEach((l, i) => (out[top + 1 + i] += fit(l, pw) + sep));

        const popRow = 1 + top + 1 + bodyH; // screen row of the first completion
        const boxRow = popRow + pop.length; // screen row of the box's top border
        pop.forEach((_, i) =>
          this.hit(popRow + i, x, x + pw, () => {
            this.compSel = i;
            this.acceptCompletion(comp);
          }),
        );
        for (let i = 0; i < boxLines.length; i++) if (!focused) this.hit(boxRow + i, x, x + pw, () => this.focusSession(t));
        for (const o of box.options) if (o.line < boxLines.length - 1) this.hit(boxRow + o.line, x, x + pw, () => this.askChoose(t.asks[0], o.index));
        if (focused && box.cursor && box.cursor.row < boxLines.length - 1) cursor = { row: boxRow + box.cursor.row, col: x + box.cursor.col };
        x += pw + 1;
      });
      if (r < nRows - 1) out[top + ph] = c.gray("─".repeat(w));
    }
    return { lines: out, cursor };
  }

  private switchSession(i: number) {
    const r = this.repo;
    if (!r.sessions.length) return;
    r.active = (i + r.sessions.length) % r.sessions.length;
    this.viewed(this.tab);
    this.schedule();
  }

  private jumpTo(t: Tab) {
    const ri = this.repos.findIndex((r) => r.sessions.includes(t));
    if (ri < 0) return;
    this.activeRepo = ri;
    this.repo.active = this.repo.sessions.indexOf(t);
    this.viewed(t);
  }

  /** Remove a session (and its repo tab if it was the last one). */
  private dropSession(t: Tab) {
    t.agent.close();
    const ri = this.repos.findIndex((r) => r.sessions.includes(t));
    if (ri < 0) return;
    const r = this.repos[ri];
    r.sessions.splice(r.sessions.indexOf(t), 1);
    if (!r.sessions.length) {
      this.repos.splice(ri, 1);
      if (!this.repos.length) return this.quit();
      this.activeRepo = Math.min(this.activeRepo, this.repos.length - 1);
    } else r.active = Math.min(r.active, r.sessions.length - 1);
    this.saveState();
  }

  private closeSession(t = this.tab) {
    if (!t.worktree) {
      this.dropSession(t);
      return this.flash(`closed ${t.title}`);
    }
    const w = t.worktree;
    let stat = "";
    try {
      stat = worktreeStat(w);
    } catch {}
    this.picker({
      title: `Close "${t.title}" · worktree ${w.branch}`,
      items: [
        { label: "Merge into the main checkout, then close", hint: stat || "no changes", value: "merge" },
        { label: "Keep the branch and worktree, just close", hint: short(w.path), value: "keep" },
        { label: c.red("Discard all its changes and close"), hint: "deletes the worktree and branch", value: "discard" },
        { label: "Cancel", value: "cancel" },
      ],
      onPick: (it) => {
        if (!it || it.value === "cancel") return;
        if (it.value === "merge") return this.mergeSession(t);
        if (it.value === "discard") removeWorktree(w, true);
        this.dropSession(t);
        this.flash(it.value === "keep" ? `kept ${w.branch} at ${short(w.path)}` : `discarded ${w.branch}`);
      },
    });
  }

  private mergeSession(t: Tab) {
    const w = t.worktree;
    if (!w) return this.flash("this session is not in a worktree");
    if (t.busy) return this.flash("wait for the session to finish first");
    try {
      const target = mergeWorktree(w, t.title);
      this.dropSession(t);
      this.flash(`✓ merged ${w.branch} into ${target}`);
      const main = this.repos.find((r) => r.root === w.root)?.sessions.find((s) => !s.worktree);
      main?.notice(`merged "${t.title}" (${w.branch}) into ${target}`, "ok");
      main?.refreshGit();
    } catch (e) {
      t.notice((e as Error).message, "error");
    }
  }

  private sessionEvent(t: Tab, ev: "done" | "waiting" | "error") {
    const visible = t === this.tab;
    const where = `${this.repoOf(t)?.title ?? ""} › ${t.title}`;
    if (ev === "waiting") {
      if (!visible) {
        if (this.config.notifications) notify("mycode", `${where}: ${t.agent.displayName} needs your answer`);
        this.flash(`? ${where} needs you · ctrl+o`);
      }
    } else {
      const elapsed = Date.now() - t.turnStart;
      if (!visible) {
        t.status = "unread";
        this.flash(`${ev === "done" ? "✓" : "✗"} ${where} ${ev === "done" ? "finished" : "failed"} · ctrl+o`);
      }
      if (t.background && t.worktree && ev === "done") {
        let stat = "";
        try {
          stat = worktreeStat(t.worktree);
        } catch {}
        t.notice(`background task done${stat ? " · " + stat : ""} · /diff to review · /merge to apply · /discard to drop`, "ok");
      }
      const n = this.config.notifyAfterSeconds;
      if (this.config.notifications && (!visible || (n > 0 && elapsed > n * 1000))) notify("mycode", `${where}: ${ev === "done" ? "done" : "failed"} in ${fmtSecs(elapsed)}`);
      this.followTitle(t);
    }
    this.saveState();
  }

  /** After a turn, take the agent's title for the conversation; it may come a few seconds late, so look again. */
  private followTitle(t: Tab) {
    const look = () => t.refreshTitle().then((changed) => changed && this.saveState());
    look();
    setTimeout(look, 8000).unref();
  }

  saveState() {
    writeJson(TABS_FILE, {
      activeRepo: this.activeRepo,
      repos: this.repos.map((r) => ({
        root: r.root,
        active: r.active,
        sessions: r.sessions.map(
          (t): SavedSession => ({
            cwd: t.cwd,
            agent: t.agent.kind,
            sessionId: t.agent.sessionId,
            title: t.title,
            named: t.named,
            userTitle: t.named,
            model: t.agent.model,
            mode: t.agent.mode,
            worktree: t.worktree,
          }),
        ),
      })),
    });
  }

  /** Reopen the repos and sessions saved last time (agents start lazily). */
  restore() {
    const st = loadState();
    for (const r of st.repos) {
      for (const s of r.sessions) {
        // userTitle is saved since titles follow Claude Code's; before that, named also meant "titled from the first prompt"
        const named = s.userTitle ?? !!s.named;
        this.openSession(r.root, s.agent, { resume: s.sessionId, model: s.model, mode: s.mode, title: s.title, named, legacyNamed: s.userTitle === undefined && named, worktree: s.worktree, activate: false });
      }
      const repo = this.repos.find((x) => x.root === r.root);
      if (repo) repo.active = Math.min(r.active ?? 0, repo.sessions.length - 1);
    }
    this.activeRepo = Math.min(st.activeRepo, Math.max(0, this.repos.length - 1));
  }

  // ─── Wizards ──────────────────────────────────────────────────────────────

  /** ctrl+t: open a folder as a tab (or add a session to it if it is already open). */
  private newTabWizard() {
    const recent = recentDirs();
    this.repoCache ??= findRepos(this.config.repoRoots ?? []);
    const seen = new Set<string>();
    const items: Item[] = [];
    for (const d of [...recent, ...this.repoCache]) {
      if (!d || seen.has(d) || d.includes("/.mycode/worktrees/")) continue;
      seen.add(d);
      const open = this.repos.some((r) => r.root === d);
      const isRepo = existsSync(join(d, ".git"));
      items.push({
        label: (isRepo ? c.cyan("⎇ ") : c.gray("▸ ")) + basename(d) + (open ? c.green("  ● open") : ""),
        hint: short(d) + (recent.includes(d) ? "  · recent" : ""),
        value: d,
      });
    }
    this.picker({
      title: "Open a repo · new tab",
      placeholder: "type to search repos, or a path like ~/code/app",
      items,
      custom: "Open this path",
      onPick: (item, text) => {
        const raw = item?.value ?? text.trim();
        if (!raw) return;
        const dir = resolve(this.tab?.cwd ?? process.cwd(), raw.replace(/^~(?=$|\/)/, home));
        if (!existsSync(dir) || !statSync(dir).isDirectory()) return this.flash(`not a folder: ${raw}`);
        const ri = this.repos.findIndex((r) => r.root === dir);
        if (ri >= 0) {
          this.switchRepo(ri);
          return this.newSessionWizard();
        }
        this.chooseAgent(`Agent for ${basename(dir)}`, (kind) => void this.openSession(dir, kind));
      },
    });
  }

  private chooseAgent(title: string, done: (kind: AgentKind) => void) {
    const items: Item[] = [{ label: c.accent("◆ ") + "Claude", hint: "approvals, plan mode, /undo", value: "claude" }];
    if (this.codexAvailable) items.push({ label: c.teal("◇ ") + "Codex", hint: "OpenAI Codex CLI · sandboxed", value: "codex" });
    if (items.length === 1) return done("claude");
    this.picker({ title, items, onPick: (it) => it && done(it.value) });
  }

  /** ctrl+n: another session in the current repo, in the repo folder by default (or its own worktree). */
  private newSessionWizard(background?: string) {
    const root = this.repo.root;
    this.chooseAgent(`New session in ${this.repo.title}`, (kind) => {
      if (!isGitRepo(root)) return this.startSession(root, kind, false, background);
      this.picker({
        title: "Where should it work?",
        items: [
          { label: "The repo folder (default)", hint: "approved edits go straight into the repo · nothing is committed", value: false },
          { label: "Its own git worktree", hint: "new branch · no clashes with other sessions · /merge when done", value: true },
        ],
        onPick: (it) => it && this.startSession(root, kind, it.value, background),
      });
    });
  }

  private startSession(root: string, kind: AgentKind, worktree: boolean, background?: string): Tab | undefined {
    let w: Worktree | undefined;
    if (worktree) {
      try {
        w = createWorktree(root, kind);
      } catch (e) {
        this.flash(`worktree failed: ${(e as any).stderr?.toString().trim() || (e as Error).message}`);
        return;
      }
    }
    const t = this.openSession(root, kind, { worktree: w, activate: !background, background: !!background });
    if (w) t.notice(`working in worktree ${short(w.path)} on branch ${w.branch}`, "ok");
    if (background) {
      t.submit(background);
      this.flash(`▶ background: ${t.title} · ctrl+o to watch`);
    }
    return t;
  }

  // ─── Overlays ─────────────────────────────────────────────────────────────

  private picker(p: Omit<Picker, "type" | "query" | "selected">) {
    this.overlay = { type: "picker", query: new Editor(), selected: 0, ...p };
    this.schedule();
  }

  private info(title: string, lines: string[]) {
    this.overlay = { type: "info", title, lines, scroll: 0 };
    this.schedule();
  }

  private filtered(p: Picker): Item[] {
    const q = p.query.value.trim();
    if (!q) return p.items;
    return p.items
      .map((it) => ({ it, s: Math.max(fuzzy(q, stripAnsi(it.label)), fuzzy(q, stripAnsi(it.hint ?? "")) - 50) }))
      .filter((x) => x.s >= 0)
      .sort((a, b) => b.s - a.s)
      .map((x) => x.it);
  }

  private overlayKey(k: Key) {
    const o = this.overlay!;
    if (k.name === "escape" || (k.ctrl && k.name === "c")) {
      this.overlay = null;
      return;
    }
    if (o.type === "info") {
      if (k.name === "up" || k.name === "wheelup") o.scroll = Math.max(0, o.scroll - (k.name === "up" ? 1 : 3));
      else if (k.name === "down" || k.name === "wheeldown") o.scroll += k.name === "down" ? 1 : 3;
      else if (k.name === "pageup") o.scroll = Math.max(0, o.scroll - 10);
      else if (k.name === "pagedown") o.scroll += 10;
      else if (k.name === "enter" || k.name === "q") this.overlay = null;
      return;
    }
    const items = this.filtered(o);
    const total = items.length + (o.custom && o.query.value.trim() ? 1 : 0);
    if (k.name === "up" || k.name === "wheelup" || (k.ctrl && k.name === "p")) o.selected = (o.selected - 1 + total) % Math.max(1, total);
    else if (k.name === "down" || k.name === "wheeldown" || (k.ctrl && k.name === "n") || k.name === "tab") o.selected = (o.selected + 1) % Math.max(1, total);
    else if (k.name === "enter") {
      const it = items[o.selected];
      this.overlay = null;
      o.onPick(it ?? null, o.query.value);
    } else if (k.ctrl && k.name === "o" && o.title.startsWith("Overview")) this.overlay = null;
    else if (o.query.handle(k)) o.selected = 0;
  }

  /** ctrl+o: every session of every repo, most urgent first. */
  private overview() {
    const rows = this.repos.flatMap((r) => r.sessions.map((t) => ({ r, t })));
    rows.sort((a, b) => STATUS_ORDER[a.t.status] - STATUS_ORDER[b.t.status]);
    const items: Item[] = rows.map(({ r, t }) => {
      const color = this.agentColor(t.agent.kind);
      const elapsed = t.busy ? ` · ${fmtSecs(Date.now() - t.turnStart)}` : "";
      const last = this.preview(t);
      return {
        label: `${this.statusIcon(t)} ${c.bold(r.title)} ${c.gray("›")} ${t.title}  ${color(t.agent.kind)}${t.worktree ? c.cyan(" ⎇") : ""}${t.background ? c.gray(" bg") : ""}`,
        hint: `${STATUS_TEXT[t.status]}${elapsed}${t.totalCost ? ` · $${t.totalCost.toFixed(2)}` : ""}${last ? " · " + last : ""}`,
        value: t,
      };
    });
    const counts = (s: keyof typeof STATUS_ORDER) => rows.filter((x) => x.t.status === s).length;
    this.picker({
      title: `Overview · ${counts("waiting")} need you · ${counts("busy")} working · ${counts("unread")} done · ${rows.length} sessions in ${this.repos.length} repos`,
      items,
      placeholder: "type to filter · enter to open",
      onPick: (it) => it && this.jumpTo(it.value),
    });
  }

  private preview(t: Tab): string {
    for (let i = t.blocks.length - 1; i >= 0; i--) {
      const b = t.blocks[i] as any;
      if (b.kind === "assistant" || b.kind === "user") return b.text.replace(/\s+/g, " ").trim().slice(0, 70);
    }
    return "";
  }

  // ─── Keys ─────────────────────────────────────────────────────────────────

  private key(k: Key) {
    if (k.name === "mousedown" || k.name === "mousedrag" || k.name === "mouseup") return this.mouseSelect(k.name, k.x ?? 0, k.y ?? 0);
    if (k.name === "rightclick") return;
    const wheel = k.name === "wheelup" || k.name === "wheeldown";
    if (wheel && this.press?.moved && this.sel?.box.content) {
      // scrolling while dragging: scroll the pane being selected in, the selection grows with it
      const t = this.sel.box.content.key as Tab;
      t.scroll = Math.max(0, t.scroll + (k.name === "wheelup" ? 3 : -3));
      return;
    }
    // ctrl+c copies a selection (as in most terminals) instead of interrupting
    if (this.sel && k.ctrl && k.name === "c") {
      const text = selectedText(this.sel, this.screen.raw);
      this.sel = null;
      if (text.trim()) this.copy(text, describeText(text));
      return;
    }
    // A selection in a chat pane follows its text when it scrolls; any other key (or scrolling a dialog) ends it.
    if (this.sel && !(wheel && this.sel.box.content)) {
      this.sel = null;
      if (k.name === "escape") return;
    }
    if (this.overlay) return this.overlayKey(k);
    const tab = this.tab;

    // ctrl+x s: send now (what is typed joins the queue; a running turn is stopped)
    if (this.chordX) {
      this.chordX = false;
      this.noticeUntil = 0;
      if (k.name === "s" || (k.name === "text" && k.text?.toLowerCase() === "s")) return this.sendNow(tab);
      if (k.name === "escape" || (k.ctrl && k.name === "x")) return;
    } else if (k.ctrl && k.name === "x") {
      this.chordX = true;
      return this.flash("ctrl+x … s send now · esc cancels");
    }

    if (k.ctrl && k.name === "c") {
      if (tab.asks.length || tab.busy) return tab.interrupt();
      if (tab.editor.value) return tab.editor.clear();
      if (Date.now() - this.quitArmed < 1500) return this.quit();
      this.quitArmed = Date.now();
      return this.flash("press Ctrl+C again to quit");
    }

    // keys that work even while a question is open
    if (k.ctrl && k.name === "o") return this.overview();
    if (k.alt && /^[1-9]$/.test(k.name)) return this.switchRepo(Number(k.name) - 1);
    if ((k.alt && k.name === "right") || (k.ctrl && k.name === "pagedown")) return this.switchRepo((this.activeRepo + 1) % this.repos.length);
    if ((k.alt && k.name === "left") || (k.ctrl && k.name === "pageup")) return this.switchRepo((this.activeRepo - 1 + this.repos.length) % this.repos.length);
    if ((k.ctrl || k.alt) && k.name === "down") return this.switchSession(this.repo.active + 1);
    if ((k.ctrl || k.alt) && k.name === "up") return this.switchSession(this.repo.active - 1);

    if (tab.asks.length) return this.askKey(k);

    // a backslash right before the cursor + enter: new line (shift+enter reaches us as a plain enter in most terminals)
    if (k.name === "enter" && !k.alt && !k.shift && tab.editor.value[tab.editor.cursor - 1] === "\\") {
      const ed = tab.editor;
      ed.value = ed.value.slice(0, ed.cursor - 1) + ed.value.slice(ed.cursor);
      ed.cursor--;
      return ed.insert("\n");
    }
    // images: ctrl+v pastes one from the clipboard; pasting or dropping image files attaches them
    if (k.ctrl && k.name === "v") return this.pasteImage();
    if (k.name === "paste") {
      if (!k.text?.trim()) return this.pasteImage(); // some terminals paste nothing when the clipboard holds only an image
      const imgs = imagesFromPaste(k.text, tab.cwd);
      if (imgs) return this.attachImages(imgs);
    }

    // completion popup
    const comp = this.completions();
    if (comp.items.length) {
      if (k.name === "tab" && !k.shift) return this.acceptCompletion(comp);
      if (k.name === "down") return void (this.compSel = (this.compSel + 1) % comp.items.length);
      if (k.name === "up") return void (this.compSel = (this.compSel - 1 + comp.items.length) % comp.items.length);
      if (k.name === "escape") return void (this.compKey = "__closed__" + tab.editor.value);
      if (k.name === "enter" && !k.alt && !k.shift) {
        const cur = comp.items[this.compSel % comp.items.length];
        if (/@\S*$/.test(tab.editor.value)) return this.acceptCompletion(comp);
        if (cur && tab.editor.value.trim() !== cur.value.trim()) this.acceptCompletion(comp);
        return this.submitInput();
      }
    }

    if (k.ctrl && k.name === "t") return this.newTabWizard();
    if (k.ctrl && k.name === "n") return this.newSessionWizard();
    if (k.ctrl && k.name === "w") return this.closeSession();
    if (k.ctrl && k.name === "p") return this.palette();
    if (k.ctrl && k.name === "b") return void (this.sidebar = !this.sidebar);
    if (k.ctrl && k.name === "r") return this.toggleThinking();
    if (k.ctrl && k.name === "l") return this.screen.invalidate();
    if (k.ctrl && k.name === "g") return this.externalEditor();
    if (k.ctrl && k.name === "d" && !tab.editor.value) return this.quit();
    if (k.name === "tab" && k.shift) return this.cycleMode();
    if (k.name === "f1") return this.help();
    if (k.name === "f2") return this.overview();
    if (k.name === "f3") return this.toggleSplit();
    if (k.name === "pageup" || k.name === "wheelup" || (k.shift && k.name === "up")) return this.scrollBy(k.name === "pageup" ? this.chatHeight() - 2 : 3);
    if (k.name === "pagedown" || k.name === "wheeldown" || (k.shift && k.name === "down")) return this.scrollBy(-(k.name === "pagedown" ? this.chatHeight() - 2 : 3));
    if (k.name === "end" && !tab.editor.value) return void (tab.scroll = 0);
    if (k.name === "escape") {
      if (tab.busy) return tab.interrupt();
      return;
    }
    if (k.name === "enter" && !k.alt && !k.shift) return this.submitInput();
    if (k.name === "text" && k.text === "?" && !tab.editor.value) return this.help();
    tab.editor.handle(k);
  }

  private askKey(k: Key) {
    const tab = this.tab;
    const a = tab.asks[0];
    const n = a.ask.options.length + (a.ask.textLabel ? 1 : 0);
    if (a.typing) {
      if (k.name === "escape") return void (a.typing = null);
      if (k.name === "enter" && !k.alt && !k.shift) return a.resolve({ index: -1, text: a.typing.value.trim() });
      a.typing.handle(k);
      return;
    }
    const choose = (i: number) => this.askChoose(a, i);
    if (k.name === "up") a.selected = (a.selected - 1 + n) % n;
    else if (k.name === "down" || k.name === "tab") a.selected = (a.selected + 1) % n;
    else if (k.name === "enter") choose(a.selected);
    else if (k.name === "escape") a.resolve({ index: -1, text: "" });
    else if (k.name === "text" && k.text === " " && a.ask.multi && a.selected < a.ask.options.length) {
      if (a.picked.has(a.selected)) a.picked.delete(a.selected);
      else a.picked.add(a.selected);
    } else if (k.name === "text" && k.text && /^[1-9]$/.test(k.text) && Number(k.text) <= n) choose(Number(k.text) - 1);
    else if (k.name === "text" && k.text) {
      const idx = a.ask.options.findIndex((o) => o.key === k.text!.toLowerCase());
      if (idx >= 0) choose(idx);
      else if (a.ask.textLabel) {
        a.typing = new Editor();
        a.typing.insert(k.text);
      }
    }
  }

  private askChoose(a: Tab["asks"][number], i: number) {
    if (i === a.ask.options.length && a.ask.textLabel) {
      a.typing ??= new Editor();
      return;
    }
    if (a.ask.multi) {
      const picks = a.picked.size ? [...a.picked].sort() : [i];
      return a.resolve({ index: picks[0], indices: picks, text: "" });
    }
    a.resolve({ index: i, text: "" });
  }

  // ─── Mouse ────────────────────────────────────────────────────────────────

  private box(x: number, y: number, w: number, h: number) {
    if (w > 0 && h > 0) this.boxes.push({ x1: x, x2: x + w, y1: y, y2: y + h });
  }

  /**
   * Left button: a press and release in place is a click; a drag selects text, which ctrl+c copies.
   * In a chat pane the wheel keeps working during the drag, and holding the pointer above or below the pane
   * scrolls it, so a selection can be longer than the screen.
   */
  private mouseSelect(ev: string, x: number, y: number) {
    if (ev === "mousedown") {
      this.press = { x, y, lx: x, ly: y, moved: false };
      this.sel = null;
      this.stopDragScroll();
      return;
    }
    const p = this.press;
    if (!p) return;
    p.lx = x;
    p.ly = y;
    if (ev === "mousedrag") {
      if (!p.moved && x === p.x && y === p.y) return;
      if (!p.moved) {
        p.moved = true;
        const inside = (b: Box) => p.x >= b.x1 && p.x < b.x2 && p.y >= b.y1 && p.y < b.y2;
        // the dialog is drawn last, so it wins over the chat underneath
        const box = [...this.boxes].reverse().find(inside) ?? { x1: 0, x2: this.screen.cols, y1: 0, y2: this.screen.rows };
        this.sel = { box, anchor: posAt(box, p.x, p.y), head: posAt(box, x, y) };
      }
      const box = this.sel!.box;
      if (box.content && (y < box.y1 || y >= box.y2)) this.startDragScroll();
      return;
    }
    this.press = null;
    this.stopDragScroll();
    if (!p.moved) return this.click(p.x, p.y);
    const sel = this.sel;
    if (!sel) return;
    sel.head = posAt(sel.box, x, y);
    const text = selectedText(sel, this.screen.raw);
    if (!text.trim()) {
      this.sel = null;
      return;
    }
    this.flash(`${describeText(text)} selected · ctrl+c copies · esc clears`);
  }

  /** Copy to the clipboard and say so, or say why it could not be copied. */
  private copy(text: string, what: string) {
    const via = copyToClipboard(text);
    const problem = clipboardProblem(via);
    this.flash(problem ? `⚠ not copied · ${problem}` : `⧉ copied ${what} via ${via}`);
  }

  private startDragScroll() {
    if (this.dragScroll) return;
    this.dragScroll = setInterval(() => {
      const p = this.press;
      const box = this.sel?.box;
      const dir = p && box?.content ? (p.ly < box.y1 ? 1 : p.ly >= box.y2 ? -1 : 0) : 0;
      if (!dir) return this.stopDragScroll();
      const t = box!.content!.key as Tab;
      t.scroll = Math.max(0, t.scroll + dir);
      this.schedule();
    }, 50);
  }

  private stopDragScroll() {
    if (this.dragScroll) clearInterval(this.dragScroll);
    this.dragScroll = null;
  }

  /** Where the selection is on screen in this frame (chat panes may have scrolled since the last one). */
  private paintSelection(): { row: number; from: number; to: number }[] {
    const s = this.sel;
    if (!s) return [];
    if (s.box.content) {
      const key = s.box.content.key;
      const box = this.boxes.find((b) => b.content?.key === key);
      if (!box) return []; // that session is not on screen now
      s.box = box;
    }
    if (this.press?.moved) s.head = posAt(s.box, this.press.lx, this.press.ly);
    return paint(s);
  }

  private hit(row: number, x1: number, x2: number, fn: () => void, layer: "base" | "overlay" = "base") {
    this.hits.push({ row, x1, x2, fn, layer });
  }

  private click(x: number, y: number) {
    if (this.overlay) {
      const b = this.overlayBox;
      if (!b || x < b.x || x >= b.x + b.w || y < b.y || y >= b.y + b.h) {
        this.overlay = null;
        return;
      }
    }
    const layer = this.overlay ? "overlay" : "base";
    for (let i = this.hits.length - 1; i >= 0; i--) {
      const h = this.hits[i];
      if (h.layer === layer && h.row === y && x >= h.x1 && x < h.x2) return h.fn();
    }
  }

  /** Copy a code block; its label says "✓ copied" (the footer speaks up only when the copy failed). */
  private copyCode(code: string) {
    const via = copyToClipboard(code);
    const problem = clipboardProblem(via);
    if (problem) return this.flash(`⚠ not copied · ${problem}`);
    this.copied = { code, until: Date.now() + 1500 };
    setTimeout(() => this.schedule(), 1550);
  }

  /** Click on a line of the conversation. */
  private clickBlock(t: Tab, b: any) {
    if (!b) return;
    setRenderWidth(Math.min(this.screen.cols - 4, 110) - 8);
    if (b.kind === "thinking") return this.toggleThinking();
    if (b.kind === "shell") return this.info(`$ ${b.cmd}`, b.output.split("\n"));
    if (b.kind !== "tool") return;
    const inp = b.input ?? {};
    const file = typeof inp.file_path === "string" ? inp.file_path : "";
    const rel = file.startsWith(t.cwd + "/") ? file.slice(t.cwd.length + 1) : file;
    if (b.name === "Edit" && typeof inp.old_string === "string")
      return this.info(`Edit · ${rel}`, [...renderDiff(inp.old_string, String(inp.new_string ?? ""), 5000), "", c.gray("click the file under CHANGES for the whole file's diff")]);
    if (b.name === "MultiEdit" && Array.isArray(inp.edits))
      return this.info(`MultiEdit · ${rel}`, inp.edits.flatMap((e: any, i: number) => [c.gray(`── edit ${i + 1}`), ...renderDiff(String(e.old_string ?? ""), String(e.new_string ?? ""), 5000), ""]));
    if (b.name === "Write" && typeof inp.content === "string") return this.info(`Write · ${rel}`, renderDiff("", inp.content.replace(/\n$/, ""), 5000));
    const text = (v: unknown): string =>
      typeof v === "string" ? v : Array.isArray(v) ? v.map((x: any) => (x?.type === "text" ? x.text : x?.type ? `[${x.type}]` : "")).join("\n") : v == null ? "" : JSON.stringify(v, null, 2);
    const input = b.name === "Bash" ? [c.green("$ ") + String(inp.command ?? "")] : JSON.stringify(inp, null, 2).split("\n").map((l: string) => c.gray(l));
    const out = b.result ? text(b.result.content).replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").split("\n").slice(0, 3000) : [c.gray("(still running)")];
    const files = b.files?.length ? [c.gray("── files changed"), ...renderPatch(b.files, 1e6), ""] : [];
    this.info(stripAnsi(describeTool(b.name, inp)), [...input, "", ...files, c.gray("── output " + (b.end ? `(${fmtSecs(b.end - b.start)})` : "")), ...out.map((l) => (b.result?.isError ? c.red(l) : l))]);
  }

  /** Whole-file diff for a changed file (vs HEAD, or vs where a worktree started). */
  private showFileDiff(t: Tab, file: string) {
    const show = (out: string) => this.info(`diff · ${file}`, out.trim() ? out.replace(/\n$/, "").split("\n") : [c.gray("no changes")]);
    if (!t.git) {
      const abs = resolve(t.cwd, file);
      const before = t.agent.originalOf?.(abs) ?? "";
      const now = existsSync(abs) ? readFileSync(abs, "utf8") : "";
      setRenderWidth(Math.min(this.screen.cols - 4, 110) - 8);
      return this.info(`diff · ${file}`, renderDiff(before, now, 5000));
    }
    const base = t.worktree ? t.worktree.base : "HEAD";
    execFile("git", ["diff", "--color=always", base, "--", file], { cwd: t.cwd, maxBuffer: 16 << 20 }, (_e, out) => {
      if (out?.trim()) return show(out);
      execFile("git", ["diff", "--color=always", "--no-index", "/dev/null", file], { cwd: t.cwd, maxBuffer: 16 << 20 }, (_e2, out2) => show(out2 ?? ""));
    });
  }

  private scrollBy(n: number) {
    this.tab.scroll = Math.max(0, this.tab.scroll + n);
  }

  private chatHeight() {
    return Math.max(5, this.screen.rows - 8);
  }

  private toggleThinking() {
    this.showThinking = !this.showThinking;
    for (const t of this.sessions) {
      t.showThinking = this.showThinking;
      for (const b of t.blocks as any[]) if (b.kind === "thinking") b.v = (b.v ?? 0) + 1;
    }
    this.flash(`thinking ${this.showThinking ? "shown" : "collapsed"}`);
  }

  private async cycleMode() {
    const a = this.tab.agent;
    const next = a.cycle[(a.cycle.indexOf(a.mode) + 1) % a.cycle.length];
    try {
      await a.setMode(next);
    } catch (e) {
      this.flash(`mode change failed: ${(e as Error).message}`);
    }
    this.saveState();
    this.schedule();
  }

  private externalEditor() {
    const tab = this.tab;
    const file = join(tmpdir(), `mycode-${process.pid}.md`);
    writeFileSync(file, tab.editor.value);
    this.screen.leave();
    process.stdin.setRawMode(false);
    spawnSync(process.env.VISUAL || process.env.EDITOR || "nano", [file], { stdio: "inherit" });
    process.stdin.setRawMode(true);
    this.screen.enter();
    this.screen.invalidate();
    try {
      tab.editor.set(readFileSync(file, "utf8").replace(/\n$/, ""));
    } catch {}
  }

  /**
   * /claude: hand this session to the interactive `claude` (it has tools an SDK session never gets,
   * such as Artifacts and mods); when it exits, the tab resumes the conversation with what was added there.
   */
  private openInClaude(tab: Tab) {
    if (tab.agent.kind !== "claude") return this.flash("/claude needs a Claude session (this one is Codex)");
    if (!hasClaudeCli()) return this.flash("the claude CLI is not on PATH");
    if (tab.busy) return this.flash("wait for the current turn to finish (or Esc)");
    const { model, mode } = tab.agent;
    // a session with no turn yet has no id: give claude one, so the tab can pick the conversation up afterwards
    const fresh = !tab.agent.sessionId;
    const id = tab.agent.sessionId ?? randomUUID();
    tab.agent.close(); // one process per conversation: two would write the same session file
    this.sel = null;
    this.screen.leave();
    process.stdin.setRawMode(false);
    const ignore = () => {};
    process.on("SIGINT", ignore);
    process.stdout.write(`mycode → claude · session ${id} · exit claude (ctrl+d or /exit) to come back\n`);
    const r = spawnSync("claude", fresh ? ["--session-id", id] : ["--resume", id], { cwd: tab.cwd, stdio: "inherit" });
    process.off("SIGINT", ignore);
    process.stdin.setRawMode(true);
    this.screen.enter();
    this.screen.invalidate();
    // pick the conversation up again with whatever was said in claude
    const back = !fresh || listSessionFile(tab.cwd, id);
    tab.clearView();
    this.attachAgent(tab, "claude", { resume: back ? id : undefined, model, mode });
    if (back) void tab.refreshTitle().then(() => this.schedule());
    this.saveState();
    this.flash(r.error ? `could not start claude: ${r.error.message}` : back ? "back from claude · the conversation goes on here" : "back from claude");
  }

  // ─── MCP ──────────────────────────────────────────────────────────────────

  /** /mcp: the session's MCP servers (failed first, connectors waiting for sign-in last); pick one to reconnect, enable or disable it. */
  private async mcpMenu(tab: Tab) {
    const a = tab.agent;
    if (!a.mcpServers) return this.flash(`${a.displayName} sessions: manage MCP servers with \`codex mcp\``);
    this.flash("checking MCP servers…");
    this.schedule();
    let list;
    try {
      list = await a.mcpServers();
    } catch (e) {
      return this.flash(`could not read MCP status: ${(e as Error).message}`);
    }
    if (!list.length) return this.flash("this session has no MCP servers");
    const rank = { failed: 0, pending: 1, connected: 2, disabled: 3, "needs-auth": 4 } as const;
    const icon = { failed: c.red("✗"), "needs-auth": c.yellow("!"), pending: c.gray("…"), connected: c.green("●"), disabled: c.gray("○") } as const;
    const count = (s: string) => list.filter((x) => x.status === s).length;
    list.sort((x, y) => rank[x.status] - rank[y.status] || x.name.localeCompare(y.name));
    this.picker({
      title: `MCP servers · ${count("connected")} connected · ${count("failed")} failed · ${count("needs-auth")} need sign-in`,
      placeholder: "type to filter · enter for actions",
      items: list.map((s) => ({
        label: `${icon[s.status]} ${s.name}`,
        hint: [s.status, s.tools ? `${s.tools} tools` : "", s.scope ?? "", s.error ? s.error.replace(/\s+/g, " ").slice(0, 60) : ""].filter(Boolean).join(" · "),
        value: s,
      })),
      onPick: (it) => it && this.mcpActions(tab, it.value),
    });
  }

  private mcpActions(tab: Tab, s: McpServer) {
    const a = tab.agent;
    const run = async (what: string, fn: () => Promise<void>) => {
      this.flash(`${what} ${s.name}…`);
      this.schedule();
      try {
        await fn();
        const now = (await a.mcpServers!()).find((x) => x.name === s.name);
        this.flash(`${s.name}: ${now?.status ?? "gone"}${now?.error ? " · " + now.error : ""}`);
      } catch (e) {
        this.flash(`${what} ${s.name} failed: ${(e as Error).message}`);
      }
      this.schedule();
    };
    const items: Item[] = [];
    if (s.status !== "disabled") items.push({ label: "Reconnect", hint: "connect to it again", value: () => run("reconnecting", () => a.mcpReconnect!(s.name)) });
    items.push(
      s.status === "disabled"
        ? { label: "Enable", hint: "turn it on for this session", value: () => run("enabling", () => a.mcpSetEnabled!(s.name, true)) }
        : { label: "Disable", hint: "turn it off for this session", value: () => run("disabling", () => a.mcpSetEnabled!(s.name, false)) },
    );
    if (s.status === "needs-auth")
      items.push({
        label: "How to sign in",
        hint: s.scope === "claudeai" ? "connect it on claude.ai, then Reconnect" : "run claude, then /mcp",
        value: () =>
          this.info(`${s.name} needs sign-in`, [
            s.scope === "claudeai"
              ? "This is a claude.ai connector. Connect it at claude.ai → Settings → Connectors (same account), then come back and choose Reconnect."
              : "Sign in once from Claude Code: run `claude`, type /mcp, pick this server and authenticate. Then choose Reconnect here.",
          ]),
      });
    if (s.error) items.push({ label: "Show error", value: () => this.info(`${s.name} · error`, s.error!.split("\n")) });
    this.picker({ title: `${s.name} · ${s.status}`, items, onPick: (it) => it?.value?.() });
  }

  // ─── Accounts ─────────────────────────────────────────────────────────────

  private loginMenu() {
    if (!hasClaudeCli()) return this.flash("the claude CLI is not on PATH (it does the sign-in): npm i -g @anthropic-ai/claude-code");
    const env = envOverride();
    this.picker({
      title: "Sign in" + (env ? c.yellow(`  ⚠ ${env} is set and overrides this login`) : ""),
      items: [
        ...authActions(this.codexAvailable).map((a) => ({ label: a.label, hint: a.hint, value: () => this.runAuthAction(a) })),
        { label: "Show current account", hint: "claude auth status", value: () => this.info("Account", this.accountLines()) },
      ],
      onPick: (it) => it?.value?.(),
    });
  }

  private accountLines(): string[] {
    const env = envOverride();
    return [
      ...claudeStatus(),
      ...(env ? ["", c.yellow(`⚠ ${env} is set in the environment: Claude uses it instead of the /login account.`), c.gray(`  unset ${env} before starting mycode to use the account above.`)] : []),
    ];
  }

  /** Hand the terminal to `claude auth …` / `codex login`, then come back and reconnect. */
  private runAuthAction(a: AuthAction) {
    this.screen.leave();
    process.stdin.setRawMode(false);
    const ok = runAuth(a);
    process.stdin.setRawMode(true);
    this.screen.enter();
    this.screen.setMouse(this.mouse);
    this.screen.invalidate();
    if (!ok) return this.flash(`${a.cmd} ${a.args.join(" ")} did not finish`);
    if (!a.claude) return this.flash(`${a.label} · done (new Codex turns use it)`);
    const skipped = this.reconnectClaude();
    const status = claudeStatus();
    const who = status.find((l) => /^Email:/i.test(l)) ?? status.find((l) => /^Organization:/i.test(l));
    this.flash(`${a.label} · done${who ? " · " + who : ""}${skipped ? ` · ${skipped} busy session(s) keep the old account until /clear` : ""}`);
    this.schedule();
  }

  /** Restart idle Claude sessions so they pick up the new credentials; the conversation resumes. */
  private reconnectClaude(): number {
    let skipped = 0;
    for (const t of this.sessions) {
      if (t.agent.kind !== "claude") continue;
      if (t.busy) {
        skipped++;
        continue;
      }
      const { sessionId, model, mode } = t.agent;
      t.agent.close();
      t.agent = new ClaudeAgent(t, this.config, { resume: sessionId, model, mode });
    }
    return skipped;
  }

  private toggleMouse() {
    this.mouse = !this.mouse;
    this.screen.setMouse(this.mouse);
    this.flash(`mouse ${this.mouse ? "on (drag selects and copies; Shift+drag uses the terminal's own selection)" : "off (the terminal selects text; PgUp/PgDn scroll)"}`);
  }

  // ─── Images ───────────────────────────────────────────────────────────────

  private pasteImage() {
    const img = readClipboardImage();
    this.attachImages([img]);
  }

  /** Put an [Image #n] token in the prompt for each image; the message takes the images whose tokens it still has. */
  private attachImages(imgs: (PromptImage | { error: string })[]) {
    const tab = this.tab;
    const tokens: string[] = [];
    for (const img of imgs) {
      if ("error" in img) {
        this.flash(img.error);
        continue;
      }
      tokens.push(tab.addImage(img));
    }
    if (!tokens.length) return;
    const ed = tab.editor;
    const before = ed.value[ed.cursor - 1];
    ed.insert((before && !/\s/.test(before) ? " " : "") + tokens.join(" ") + " ");
    this.flash(`📎 ${tokens.map((t) => tab.imageLabel(t)).join(" · ")} · delete the token to drop it`);
  }

  // ─── Settings ─────────────────────────────────────────────────────────────

  /** /settings: the list · /settings <name>: its choices · /settings <name> <value>: set it. */
  private settingsCommand(arg: string) {
    if (!arg) return this.settingsMenu();
    const [name, ...rest] = arg.split(/\s+/);
    const d = findSetting(name);
    if (!d) return this.flash(`unknown setting "${name}" · ${SETTINGS.map((x) => x.key).join(", ")}`);
    if (!rest.length) return this.settingChoices(d);
    const r = parseSetting(d, rest.join(" "));
    if ("error" in r) return this.flash(r.error);
    this.applySetting(d, r.value);
  }

  private settingsMenu(selected = 0) {
    const w = Math.max(...SETTINGS.map((d) => d.label.length)) + 2;
    this.picker({
      title: "Settings · enter changes · saved to ~/.mycode/config.json",
      items: SETTINGS.map((d) => ({
        label: `${d.label.padEnd(w)}${c.accent(settingText(this.config, d).padEnd(10))}`,
        hint: d.hint + (d.live ? "" : " · new sessions"),
        value: d,
      })),
      placeholder: "type to filter",
      onPick: (it) => {
        if (!it) return;
        const d: SettingDef = it.value;
        const back = SETTINGS.indexOf(d);
        // on/off flips right away; anything else picks from its choices
        if (d.options.length === 2 && d.options.every((o) => typeof o.value === "boolean")) {
          this.applySetting(d, !this.config[d.key]);
          return this.settingsMenu(back);
        }
        this.settingChoices(d, back);
      },
    });
    (this.overlay as Picker).selected = selected;
  }

  private settingChoices(d: SettingDef, back?: number) {
    const now = settingText(this.config, d);
    this.picker({
      title: `${d.label} · ${d.hint}`,
      items: d.options.map((o) => ({ label: o.label + (o.label === now ? c.accent("  ●") : ""), hint: o.hint, value: o })),
      custom: d.custom ? (d.custom === "number" ? "Use this number" : "Use this model ID") : undefined,
      placeholder: d.custom ? `pick, or type a ${d.custom === "number" ? "number" : "model ID"}` : "pick one",
      onPick: (it, text) => {
        if (it) this.applySetting(d, it.value.value);
        else if (text.trim()) {
          const r = parseSetting(d, text);
          if ("error" in r) return this.flash(r.error);
          this.applySetting(d, r.value);
        }
        if (back !== undefined) this.settingsMenu(back);
      },
    });
    const i = d.options.findIndex((o) => o.label === now);
    if (i > 0) (this.overlay as Picker).selected = i;
  }

  private applySetting(d: SettingDef, value: unknown) {
    let saved: { path: string; note?: string };
    try {
      saved = saveSetting(this.config, d.key, value);
    } catch (e) {
      return this.flash(`could not save: ${(e as Error).message}`);
    }
    if (d.key === "showThinking" && !!value !== this.showThinking) this.toggleThinking();
    const when = d.live ? "" : " · applies to new sessions and /clear";
    this.flash(`${d.label} → ${settingText(this.config, d)}${when}${saved.note ? " · " + saved.note : ""}`);
  }

  // ─── Completion ───────────────────────────────────────────────────────────

  private allCommands(): Item[] {
    const own: [string, string][] = [
      ["help", "keys and commands"], ["overview", "all sessions of all repos (ctrl+o)"], ["new", "new session in this repo (ctrl+n)"],
      ["bg", "run a task in the background in its own worktree"], ["open", "open another repo as a tab (ctrl+t)"],
      ["close", "close this session (ctrl+w)"], ["merge", "merge this worktree session into the main checkout"],
      ["discard", "drop this worktree session and its changes"], ["agent", "switch this session to claude or codex"],
      ["split", "show this repo's sessions side by side (F3)"], ["rename", "name this session · no name: follow Claude's title"], ["model", "pick model"], ["mode", "pick permission/sandbox mode"], ["plan", "plan mode"],
      ["resume", "resume an earlier conversation in this folder"], ["undo", "revert the last turn's file edits"],
      ["changes", "changed files"], ["diff", "diff of this session's work"], ["context", "context window usage"], ["mcp", "MCP servers: status, reconnect, enable/disable"], ["claude", "continue this session in Claude Code itself (Artifacts, mods); exit it to come back"],
      ["copy", "copy last answer · /copy code [n]: its last (or nth) code block"], ["save", "save conversation as Markdown"], ["clear", "new conversation in this session"],
      ["thinking", "show/hide thinking (ctrl+r)"], ["settings", "change mycode settings (saved to ~/.mycode/config.json)"], ["cost", "spend so far"],
      ["login", "sign in / switch account (Claude, Codex)"], ["logout", "sign out of Claude"], ["account", "which account is in use"], ["exit", "quit"],
    ];
    const items: Item[] = own.map(([n, h]) => ({ label: "/" + n, hint: h, value: "/" + n }));
    for (const [n, p] of Object.entries(this.config.shortcuts)) items.push({ label: "/" + n, hint: "shortcut · " + p.replace("$ARGS", "…").slice(0, 50), value: "/" + n });
    for (const x of this.tab.agent.commands())
      if (!items.some((i) => i.value === "/" + x.name))
        items.push({ label: "/" + x.name, hint: `${this.tab.agent.displayName}${x.description ? " · " + x.description.replace(/\s+/g, " ").slice(0, 60) : ""}`, value: "/" + x.name });
    return items;
  }

  private completions(): { items: Item[]; token: string } {
    const v = this.tab.editor.value;
    if (this.compKey === "__closed__" + v) return { items: [], token: "" };
    if (this.compKey !== v) {
      this.compKey = v;
      this.compSel = 0;
    }
    if (/^\/\S*$/.test(v)) {
      const q = v.slice(1);
      const items = this.allCommands().filter((i) => i.value.slice(1).startsWith(q) || (q.length > 1 && fuzzy(q, i.value) >= 0));
      if (items.length === 1 && items[0].value === v) return { items: [], token: "" };
      return { items: items.slice(0, 8), token: v };
    }
    if (/@([^\s]*)$/.test(v) && this.tab.editor.cursor === v.length) {
      const [hits, token] = makeCompleter(this.tab.cwd, () => [])(v);
      return { items: hits.slice(0, 8).map((h) => ({ label: h, value: h })), token };
    }
    return { items: [], token: "" };
  }

  private acceptCompletion(comp: { items: Item[]; token: string }) {
    const it = comp.items[this.compSel % comp.items.length];
    if (!it) return;
    const ed = this.tab.editor;
    const v = ed.value;
    ed.set(v.slice(0, v.length - comp.token.length) + it.value + (it.value.endsWith("/") ? "" : " "));
  }

  // ─── Input & commands ─────────────────────────────────────────────────────

  private sendNow(tab: Tab) {
    if (tab.editor.value.trim()) {
      if (!tab.busy && !tab.queue.length) return this.submitInput(); // nothing to jump ahead of
      const text = tab.editor.value.trim();
      if (/^[!/]/.test(text)) return this.flash("send now takes a message, not a command: press enter for that");
      tab.editor.remember(text);
      saveHistory(text);
      tab.editor.clear();
      tab.queue.push(text);
    }
    if (!tab.sendNow()) return this.flash("nothing queued · type a message, then ctrl+x s sends it now");
    tab.scroll = 0;
  }

  private submitInput() {
    const tab = this.tab;
    const text = tab.editor.value.trim();
    if (!text) return;
    tab.editor.remember(text);
    saveHistory(text);
    tab.editor.clear();
    tab.scroll = 0;

    if (text.startsWith("!")) {
      const cmd = text.slice(1).trim();
      if (!cmd) return;
      tab.notice(`running $ ${cmd}`, "info");
      execFile(process.env.SHELL || "/bin/bash", ["-c", cmd], { cwd: tab.cwd, timeout: 120_000, maxBuffer: 8 << 20 }, (err, stdout, stderr) => {
        const code = err ? ((err as any).code ?? 1) : 0;
        tab.addShell(cmd, (stdout + stderr).replace(/\x1b\[[0-9;]*[A-Za-z]/g, ""), typeof code === "number" ? code : 1);
        tab.refreshGit();
      });
      return;
    }
    if (text.startsWith("/")) return void this.command(text);
    tab.submit(text);
  }

  private async command(input: string) {
    const tab = this.tab;
    const [cmd, ...rest] = input.slice(1).split(/\s+/);
    const arg = rest.join(" ").trim();
    switch (cmd) {
      case "help":
      case "?":
        return this.help();
      case "exit":
      case "quit":
        return this.quit();
      case "overview":
        return this.overview();
      case "new":
        return this.newSessionWizard();
      case "open":
        if (arg) {
          const dir = resolve(tab.cwd, arg.replace(/^~(?=$|\/)/, home));
          if (!existsSync(dir)) return this.flash(`not a folder: ${arg}`);
          return this.chooseAgent(`Agent for ${basename(dir)}`, (kind) => void this.openSession(dir, kind));
        }
        return this.newTabWizard();
      case "bg":
        if (!arg) return this.flash("usage: /bg <task for a background session>");
        if (!isGitRepo(this.repo.root)) return this.flash("/bg needs a git repo (it runs in its own worktree)");
        return this.chooseAgent(`Background task in ${this.repo.title}`, (kind) => void this.startSession(this.repo.root, kind, true, arg));
      case "close":
        return this.closeSession();
      case "merge":
        return this.mergeSession(tab);
      case "discard":
        if (!tab.worktree) return this.flash("this session is not in a worktree");
        return this.picker({
          title: `Discard "${tab.title}"?`,
          items: [
            { label: c.red("Yes, delete the worktree and branch ") + tab.worktree.branch, value: true },
            { label: "No", value: false },
          ],
          onPick: (it) => {
            if (!it?.value) return;
            tab.agent.close();
            removeWorktree(tab.worktree!, true);
            this.dropSession(tab);
            this.flash(`discarded ${tab.worktree!.branch}`);
          },
        });
      case "split":
        return this.toggleSplit();
      case "claude":
        return this.openInClaude(tab);
      case "rename":
        if (!arg) {
          // no name: go back to the title Claude Code keeps for the conversation
          tab.named = false;
          tab.legacyNamed = false;
          tab.title = NEW_TITLE;
          await tab.refreshTitle();
          this.flash(tab.title === NEW_TITLE ? "the title will follow the conversation" : `title follows the conversation: ${tab.title}`);
        } else {
          tab.title = shortTitle(arg);
          tab.named = true;
        }
        this.saveState();
        return;
      case "agent": {
        const kind = (arg || (tab.agent.kind === "claude" ? "codex" : "claude")) as AgentKind;
        if (kind !== "claude" && kind !== "codex") return this.flash("use /agent claude or /agent codex");
        if (kind === "codex" && !this.codexAvailable) return this.flash("codex CLI not found on PATH");
        if (tab.busy) return this.flash("wait for the current turn to finish (or Esc)");
        tab.agent.close();
        this.attachAgent(tab, kind);
        tab.notice(`switched to ${tab.agent.displayName} · new conversation (the other agent's context is not carried over)`, "ok");
        this.saveState();
        return;
      }
      case "clear":
        if (tab.busy) return this.flash("busy");
        tab.agent.close();
        this.attachAgent(tab, tab.agent.kind, { model: tab.agent.model, mode: tab.agent.mode });
        tab.clearView();
        if (!tab.named) tab.title = NEW_TITLE; // the new conversation gets its own title
        this.saveState();
        return;
      case "model": {
        const set = async (m: string) => {
          await tab.agent.setModel(m);
          tab.notice(`model → ${m || "default"}`, "ok");
          this.saveState();
        };
        if (arg) return set(arg);
        const models = await tab.agent.listModels();
        return this.picker({
          title: `Model · ${tab.agent.displayName}`,
          items: models.map((m) => ({ label: m.label + (m.value === tab.agent.model ? c.accent("  ●") : ""), hint: m.hint, value: m.value })),
          custom: "Use this model ID",
          placeholder: "search, or type a model ID",
          onPick: (it, text) => void set(it ? it.value : text.trim()),
        });
      }
      case "plan":
        await tab.agent.setMode(tab.agent.kind === "claude" ? "plan" : "read-only");
        return this.saveState();
      case "mode":
        return this.picker({
          title: `Mode · ${tab.agent.displayName}`,
          items: tab.agent.modes.map((m) => ({ label: m.label + (m.id === tab.agent.mode ? c.accent("  ●") : ""), hint: m.hint, value: m.id })),
          onPick: async (it) => {
            if (!it) return;
            await tab.agent.setMode(it.value);
            this.saveState();
            this.schedule();
          },
        });
      case "resume":
      case "sessions": {
        if (tab.agent.kind !== "claude") return this.flash("/resume is available for Claude sessions");
        const list = await listSessions({ dir: tab.cwd, limit: 50 }).catch(() => []);
        if (!list.length) return this.flash("no earlier sessions in this folder");
        return this.picker({
          title: `Earlier sessions in ${short(tab.cwd)}`,
          items: list.map((s) => ({
            label: (s.customTitle || s.summary || s.firstPrompt || s.sessionId).replace(/\s+/g, " ").slice(0, 70),
            hint: `${new Date(s.lastModified).toLocaleString()}${s.gitBranch ? " · ⎇ " + s.gitBranch : ""}`,
            value: s,
          })),
          onPick: (it) => {
            if (!it) return;
            const s = it.value;
            const t = this.openSession(this.repo.root, "claude", { resume: s.sessionId, worktree: tab.worktree, named: !!s.customTitle });
            t.title = shortTitle(s.customTitle || s.summary || s.firstPrompt || "resumed");
          },
        });
      }
      case "undo": {
        const r = tab.agent.undo?.();
        if (!r) return tab.notice(tab.agent.undo ? "nothing to undo (only edits made through file tools are tracked)" : `${tab.agent.displayName} sessions have no /undo; use git`, "info");
        tab.notice(`reverted ${r.files.join(", ")}`, "ok");
        tab.pendingContext.push(`(Note: the user undid your file changes from an earlier turn. These files are back to how they were before it: ${r.files.join(", ")}. Re-read them before editing.)`);
        return tab.refreshGit();
      }
      case "changes": {
        const rows = tab.git?.changes ?? [];
        const own = tab.agent.changes?.() ?? [];
        const lines = rows.length
          ? rows.map((r) => `${c.yellow(r.status.padEnd(2))} ${r.file}  ${c.green("+" + r.add)} ${c.red("-" + r.del)}`)
          : own.map((r) => `${c.yellow(r.status.slice(0, 3))} ${r.file}  ${c.green("+" + r.add)} ${c.red("-" + r.del)}`);
        return this.info(rows.length ? `git changes · ${tab.git?.branch}` : "Changed this session", lines.length ? lines : [c.gray("no changes")]);
      }
      case "diff":
        if (tab.worktree && !arg) {
          try {
            const out = worktreeDiff(tab.worktree);
            return this.info(`${tab.title} · ${tab.worktree.branch} vs start`, out ? out.split("\n") : [c.gray("no changes yet")]);
          } catch (e) {
            return this.flash((e as Error).message);
          }
        }
        execFile("git", ["diff", "--color=always", ...(arg ? ["--", arg] : [])], { cwd: tab.cwd, maxBuffer: 16 << 20 }, (err, out) =>
          this.info(`git diff${arg ? " " + arg : ""}`, err ? [c.red(err.message)] : out ? out.split("\n") : [c.gray("no unstaged changes")]),
        );
        return;
      case "mcp":
        return this.mcpMenu(tab);
      case "context":
        try {
          return this.info("Context", await tab.agent.contextDetail());
        } catch {
          return this.flash("context usage is available after the first message");
        }
      case "copy":
        if (!tab.lastAnswer) return this.flash("nothing to copy yet");
        if (arg === "code" || /^code\s+\d+$/.test(arg)) {
          const blocks = codeBlocksOf(tab.lastAnswer);
          if (!blocks.length) return this.flash("the last answer has no code block");
          const n = arg === "code" ? blocks.length : Number(arg.split(/\s+/)[1]);
          if (n < 1 || n > blocks.length) return this.flash(`the last answer has ${blocks.length} code block(s)`);
          return this.copyCode(blocks[n - 1]);
        }
        return this.copy(tab.lastAnswer, `${tab.lastAnswer.length} chars`);
      case "save": {
        const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
        const file = resolve(tab.cwd, arg || `mycode-${stamp}.md`);
        writeFileSync(file, this.transcript(tab));
        return tab.notice(`saved to ${short(file)}`, "ok");
      }
      case "thinking":
        return this.toggleThinking();
      case "settings":
      case "setting":
        return this.settingsCommand(arg);
      case "login":
        return this.loginMenu();
      case "logout": {
        const out = authActions(false).find((a) => a.args[1] === "logout")!;
        return this.picker({
          title: "Log out of Claude?",
          items: [{ label: c.red("Yes, log out"), hint: "claude auth logout", value: true }, { label: "No", value: false }],
          onPick: (it) => it?.value && this.runAuthAction(out),
        });
      }
      case "account":
        return this.info("Account", this.accountLines());
      case "cost":
        return this.flash(`this session $${tab.totalCost.toFixed(4)} · all $${this.sessions.reduce((a, t) => a + t.totalCost, 0).toFixed(4)}`);
      default: {
        const sc = this.config.shortcuts[cmd];
        if (sc) return tab.submit(sc.includes("$ARGS") ? sc.replace("$ARGS", arg).trim() : `${sc} ${arg}`.trim(), input);
        if (tab.agent.kind === "codex") return this.flash(`unknown command /${cmd}`);
        return tab.submit(input); // pass through (e.g. /compact, .claude/commands)
      }
    }
  }

  private transcript(tab: Tab): string {
    const parts = [`# ${this.repo.title} › ${tab.title} · ${tab.agent.displayName}\n\n_${new Date().toLocaleString()} · ${tab.cwd}_\n`];
    for (const b of tab.blocks as any[]) {
      if (b.kind === "user") parts.push(`## 🧑 You\n\n${b.text}\n`);
      else if (b.kind === "assistant") parts.push(`## ✻ ${tab.agent.displayName}\n\n${b.text}\n`);
      else if (b.kind === "tool") parts.push(`> 🔧 ${stripAnsi(describeTool(b.name, b.input))}\n`);
      else if (b.kind === "shell") parts.push("```\n$ " + b.cmd + "\n" + b.output + "\n```\n");
      else if (b.kind === "plan") parts.push(`### Plan\n\n${b.text}\n`);
    }
    return parts.join("\n");
  }

  private palette(prefill = "") {
    const items: Item[] = [
      { label: "Overview of all sessions", hint: "ctrl+o", value: () => this.overview() },
      ...this.repos.flatMap((r) => r.sessions.map((t) => ({ label: `${this.statusIcon(t)} ${r.title} › ${t.title}`, hint: `${t.agent.displayName} · ${STATUS_TEXT[t.status]}`, value: () => this.jumpTo(t) }))),
      { label: "New session in this repo", hint: "ctrl+n", value: () => this.newSessionWizard() },
      { label: "Open another repo", hint: "ctrl+t", value: () => this.newTabWizard() },
      { label: "Close session", hint: "ctrl+w", value: () => this.closeSession() },
      { label: "Toggle sidebar", hint: "ctrl+b", value: () => (this.sidebar = !this.sidebar) },
      { label: "Split view: this repo's sessions side by side", hint: "F3", value: () => this.toggleSplit() },
      { label: "Toggle thinking", hint: "ctrl+r", value: () => this.toggleThinking() },
      { label: "Edit prompt in $EDITOR", hint: "ctrl+g", value: () => this.externalEditor() },
      { label: "Mouse on/off", hint: "off hands clicks and selection back to the terminal", value: () => this.toggleMouse() },
      { label: "Settings", hint: "/settings", value: () => this.settingsMenu() },
      { label: "Help", hint: "? or F1", value: () => this.help() },
      ...this.allCommands().map((it) => ({ label: it.label, hint: it.hint, value: () => this.command(it.value) })),
    ];
    this.picker({ title: "Commands", items, placeholder: "type to search", onPick: (it) => it?.value?.() });
    (this.overlay as Picker).query.set(prefill);
  }

  private help() {
    const k = (a: string, b: string) => `  ${c.accent(a.padEnd(24))} ${c.gray(b)}`;
    this.info("mycode · keys", [
      c.bold("Repos (tabs) and sessions"),
      k("ctrl+o · F2", "overview: every session of every repo, most urgent first"),
      k("ctrl+t", "open a repo as a tab"),
      k("ctrl+n", "new session in this repo (repo folder by default, or its own worktree)"),
      k("/bg <task>", "start a session in the background, in its own worktree"),
      k("ctrl+↑/↓ · alt+↑/↓", "previous / next session in this repo"),
      k("alt+1…9 · alt+←/→", "switch repo tab (also ctrl+pgup/pgdn)"),
      k("ctrl+w", "close session (worktree: merge, keep or discard)"),
      k("/merge · /discard · /diff", "finish a worktree session"),
      k("ctrl+p", "command palette"),
      "",
      c.bold("Input"),
      k("enter", "send (while busy: queue)"),
      k("ctrl+x s", "send now: stop the running turn and send the queue (and what is typed)"),
      k("\\ enter · alt+enter · ctrl+j", "new line"),
      k("ctrl+v", "paste an image from the clipboard (a screenshot); dropping image files or @file.png also attaches"),
      k("ctrl+g", "write the prompt in $EDITOR"),
      k("@path · !command · /command", "attach file · run shell · command (Tab completes)"),
      k("↑ / ↓", "history"),
      "",
      c.bold("Agent"),
      k("shift+tab", "cycle mode (Claude: ask/accept edits/auto/plan · Codex: sandbox)"),
      k("esc · ctrl+c", "interrupt"),
      k("ctrl+r", "show/hide thinking"),
      "",
      c.bold("View"),
      k("pgup/pgdn · wheel", "scroll (End jumps to bottom)"),
      k("ctrl+b", "sidebar"),
      k("F3 · /split", "split view: up to 4 sessions of this repo side by side; click a pane to type there"),
      k("ctrl+l", "redraw"),
      k("mouse", "click repo tabs, sessions, + new, changed files (diff), tool lines (full output/diff), code blocks (copy), dialog options, footer; wheel scrolls; drag selects text, ctrl+c copies it (wheel or past the edge scrolls meanwhile, esc clears); click outside closes a dialog"),
      k("ctrl+c ×2 · ctrl+d", "quit (everything is saved and reopened next time)"),
      "",
      c.bold("Commands"),
      ...this.allCommands().map((i) => k(i.label, i.hint ?? "")),
    ]);
  }

  // ─── Rendering ────────────────────────────────────────────────────────────

  private agentColor(kind: AgentKind) {
    return kind === "codex" ? c.teal : c.accent;
  }

  private statusIcon(t: Tab): string {
    switch (t.status) {
      case "busy":
        return this.agentColor(t.agent.kind)(SPIN[(this.frame + t.id) % SPIN.length]);
      case "waiting":
        return this.frame % 6 < 3 ? c.yellow("?") : c.dim(c.yellow("?"));
      case "unread":
        return c.green("●");
      case "error":
        return c.red("✗");
      default:
        return c.gray("○");
    }
  }

  /** Repo tab label: aggregated session states, e.g. "⠧2 ?1 ●1". */
  private repoBadge(r: Repo): string {
    const n = (s: string) => r.sessions.filter((t) => t.status === s).length;
    const parts: string[] = [];
    if (n("busy")) parts.push(c.accent(SPIN[this.frame % SPIN.length] + n("busy")));
    if (n("waiting")) parts.push(c.yellow("?" + n("waiting")));
    if (n("unread")) parts.push(c.green("●" + n("unread")));
    if (n("error")) parts.push(c.red("✗" + n("error")));
    if (!parts.length) parts.push(c.gray(r.sessions.length > 1 ? `○${r.sessions.length}` : "○"));
    return parts.join(" ");
  }

  private renderTabBar(W: number): string {
    let s = c.bold(c.accent(" ✻ mycode ")) + c.gray("│");
    this.hit(0, 0, width(s), () => this.overview());
    this.repos.forEach((r, i) => {
      const label = ` ${i + 1} ${r.title} ${this.repoBadge(r)} `;
      const x = width(s);
      s += i === this.activeRepo ? c.select(c.bold(c.accent("▎") + label)) : c.gray(" ") + label;
      this.hit(0, x, width(s), () => this.switchRepo(i));
      s += c.gray("│");
    });
    const x = width(s);
    s += c.gray(" + ctrl+t");
    this.hit(0, x, x + 9, () => this.newTabWizard());
    return fit(s, W);
  }

  private renderSidebar(t: Tab, w: number, h: number): { lines: string[]; acts: ((() => void) | undefined)[] } {
    const L: string[] = [];
    const acts: ((() => void) | undefined)[] = [];
    const act = (fn: () => void) => (acts[L.length - 1] = fn);
    const color = this.agentColor(t.agent.kind);
    const head = (s: string, extra = "") => {
      L.push("");
      L.push(c.gray(c.bold(s.toUpperCase())) + extra);
    };
    const r = this.repo;
    L.push(c.accent("◆ ") + c.bold(r.title) + (t.git && !t.worktree ? c.cyan("  ⎇ " + t.git.branch) : ""));
    L.push(c.gray(short(r.root)));

    head(`Sessions ${r.sessions.length}`, c.gray("  ") + c.accent("+ new") + c.gray(" ctrl+n"));
    act(() => this.newSessionWizard());
    r.sessions.forEach((s, i) => {
      const sel = i === r.active;
      const tag = `${this.agentColor(s.agent.kind)(s.agent.kind === "codex" ? "cx" : "cl")}${s.worktree ? c.cyan("⎇") : " "}`;
      const line = `${sel ? c.accent("▸") : " "}${this.statusIcon(s)} ${fit(sel ? c.bold(s.title) : s.title, w - 9)}${tag}`;
      L.push(sel ? c.select(line) : line);
      act(() => this.switchSession(i));
    });
    L.push(c.gray("  ctrl+↑/↓ switch · ") + c.accent("overview"));
    act(() => this.overview());

    head("This session");
    L.push(`${color(t.agent.displayName)} ${c.gray(t.agent.model ?? "default")}`);
    const mode = t.agent.modes.find((m) => m.id === t.agent.mode);
    L.push(c.gray(mode ? stripAnsi(mode.label) : t.agent.mode));
    if (t.worktree) L.push(c.cyan("⎇ " + t.worktree.branch) + c.gray(" (worktree)"));
    if (t.ctxPercent != null) L.push(`${bar(t.ctxPercent, Math.max(8, w - 8))} ${Math.round(t.ctxPercent)}%`);
    L.push(c.gray(`${t.agent.kind === "claude" ? `$${t.totalCost.toFixed(3)} · ` : ""}↑${fmtTokens(t.tokensIn)} ↓${fmtTokens(t.tokensOut)} tokens`));

    if (t.todos.length) {
      const done = t.todos.filter((x) => x.status === "completed").length;
      head(`Todos ${done}/${t.todos.length}`);
      L.push(...renderTodos(t.todos).slice(0, 8));
    }
    const changes =
      t.git?.changes ??
      (t.agent.changes?.() ?? []).map((x) => ({ file: x.file, status: x.status === "new" ? "??" : x.status === "deleted" ? "D" : "M", add: x.add, del: x.del }));
    if (changes.length) {
      head(`Changes ${changes.length}`, c.gray("  click = diff"));
      for (const ch of changes.slice(0, 10)) {
        const stat = ch.status === "??" ? c.green("new") : c.green(`+${ch.add}`) + " " + c.red(`-${ch.del}`);
        const name = ch.file.length > w - 14 ? "…" + ch.file.slice(-(w - 15)) : ch.file;
        L.push(`${c.yellow(ch.status === "??" ? "A " : ch.status.padEnd(2))} ${name} ${stat}`);
        act(() => this.showFileDiff(t, ch.file));
      }
      if (changes.length > 10) {
        L.push(c.gray(`… ${changes.length - 10} more · /changes`));
        act(() => void this.command("/changes"));
      }
    }
    return { lines: L.slice(0, h).map((l) => fit(" " + l, w)), acts: acts.slice(0, h) };
  }

  private welcome(t: Tab, w: number, h: number): string[] {
    const logo = ["█▀▄▀█ █▄█ █▀▀ █▀█ █▀▄ █▀▀", "█ ▀ █  █  █▄▄ █▄█ █▄▀ ██▄"];
    const grad = [209, 210, 211, 212, 213, 177, 141, 105, 75, 81];
    const paint = (s: string) =>
      [...s].map((ch, i) => (ch === " " ? ch : `\x1b[38;5;${grad[Math.floor((i / s.length) * grad.length)]}m${ch}\x1b[39m`)).join("");
    const color = this.agentColor(t.agent.kind);
    const lines = [
      ...logo.map(paint),
      "",
      `${color("◆ " + t.agent.displayName)} ${c.gray("in")} ${short(t.cwd)}${t.worktree ? c.cyan("  ⎇ " + t.worktree.branch) : t.git ? c.cyan("  ⎇ " + t.git.branch) : ""}`,
      "",
      c.gray("Try ") + c.code('"explain this repo"') + c.gray(" · ") + c.code("/review") + c.gray(" · ") + c.code("@src/") + c.gray(" · ") + c.code("!git status") + c.gray(" · ") + c.code("/bg write tests"),
      "",
      c.gray("ctrl+n new session · ctrl+t open repo · ctrl+o overview · ctrl+p commands · ? help"),
    ];
    const top = Math.max(1, Math.floor((h - lines.length) / 2) - 1);
    const out = Array(top).fill("");
    for (const l of lines) out.push(" ".repeat(Math.max(0, Math.floor((w - width(l)) / 2))) + l);
    while (out.length < h) out.push("");
    return out;
  }

  private renderAsk(t: Tab, W: number): { lines: string[]; cursor: { row: number; col: number } | null; options: { line: number; index: number }[] } {
    const options: { line: number; index: number }[] = [];
    const a = t.asks[0];
    const inner = W - 4;
    const L: string[] = [];
    L.push(c.yellow("◆ ") + c.bold(a.ask.title));
    for (const b of (a.ask.body ?? []).slice(0, 12)) L.push(...wrap("  " + b, inner));
    L.push("");
    a.ask.options.forEach((o, i) => {
      const sel = i === a.selected;
      const box = a.ask.multi ? (a.picked.has(i) ? c.green("[x] ") : "[ ] ") : "";
      options.push({ line: L.length + 1, index: i });
      L.push(`${sel ? c.accent("❯ ") : "  "}${c.gray(String(i + 1) + ".")} ${box}${sel ? c.bold(o.label) : o.label}${o.key ? c.gray(` (${o.key})`) : ""}${o.hint ? c.gray("  " + o.hint) : ""}`);
    });
    let cursor: { row: number; col: number } | null = null;
    if (a.ask.textLabel) {
      const i = a.ask.options.length;
      const sel = a.selected === i;
      if (a.typing) {
        const lay = a.typing.layout(inner - 6);
        L.push(`${c.accent("❯ ")}${c.gray(String(i + 1) + ".")} ${c.bold(a.ask.textLabel)}`);
        lay.lines.forEach((l) => L.push("    › " + l));
        cursor = { row: L.length - lay.lines.length + lay.row + 1, col: 2 + 6 + lay.col };
      } else {
        options.push({ line: L.length + 1, index: i });
        L.push(`${sel ? c.accent("❯ ") : "  "}${c.gray(String(i + 1) + ".")} ${sel ? c.bold(a.ask.textLabel) : a.ask.textLabel}${c.gray("…")}`);
      }
    }
    L.push(c.gray(a.ask.multi ? "space toggle · enter confirm · esc cancel" : "↑↓ select · enter confirm · number or key · esc deny"));
    const border = c.yellow;
    const out = [border("╭" + "─".repeat(W - 2) + "╮"), ...L.map((l) => border("│") + " " + fit(l, W - 4) + " " + border("│")), border("╰" + "─".repeat(W - 2) + "╯")];
    return { lines: out, cursor, options };
  }

  private renderInput(t: Tab, W: number, dim = false): { lines: string[]; cursor: { row: number; col: number } } {
    const color = this.agentColor(t.agent.kind);
    const border = t.busy || dim ? c.gray : color;
    const lay = t.editor.layout(W - 6);
    const offset = Math.max(0, lay.row - 7);
    const shown = lay.lines.slice(offset, offset + 8);
    const title = ` ${t.agent.displayName} · ${this.repo.title} › ${t.title}${t.worktree ? " ⎇" : ""} `;
    const tw = Math.min(width(title), W - 6);
    const top = border("╭─") + c.gray(fit(title, tw)) + border("─".repeat(Math.max(0, W - 3 - tw)) + "╮");
    const rows = shown.map((l, i) => {
      const prompt = i === 0 && offset === 0 ? color("› ") : "  ";
      const text = !t.editor.value && i === 0 ? c.gray(t.busy ? "type to queue a message…" : `Ask ${t.agent.displayName}…  @ files · ctrl+v image · ! shell · / commands · \\⏎ new line`) : l;
      return border("│") + " " + fit(prompt + text, W - 4) + " " + border("│");
    });
    return { lines: [top, ...rows, border("╰" + "─".repeat(W - 2) + "╯")], cursor: { row: 1 + lay.row - offset, col: 4 + lay.col } };
  }

  private renderFooter(t: Tab, W: number): string {
    const mode = t.agent.modes.find((m) => m.id === t.agent.mode);
    const modeColor = /bypass|danger/.test(t.agent.mode) ? c.red : /plan|read-only/.test(t.agent.mode) ? c.blue : /accept|workspace|auto/.test(t.agent.mode) ? c.magenta : c.gray;
    const left = ` ${modeColor(mode ? mode.label : t.agent.mode)} ${c.gray("(shift+tab)")}`;
    const waiting = this.sessions.filter((s) => s.status === "waiting" && s !== t).length;
    let mid = "";
    if (this.noticeUntil) mid = c.yellow(this.notice);
    else if (waiting) mid = c.yellow(`? ${waiting} other session${waiting > 1 ? "s" : ""} need you · ctrl+o`);
    else if (t.queue.length) mid = c.gray(`${t.queue.length} queued · ctrl+x s send now`);
    const right = c.gray("ctrl+o overview · ctrl+p commands · ? help ");
    const gap = W - width(left) - width(mid) - width(right);
    const row = this.screen.rows - 1;
    this.hit(row, 0, width(left), () => void this.cycleMode());
    if (gap < 2) return fit(left + "  " + mid, W);
    let x = W - width(right);
    for (const [label, fn] of [["ctrl+o overview", () => this.overview()], ["ctrl+p commands", () => this.palette()], ["? help", () => this.help()]] as const) {
      this.hit(row, x, x + label.length, fn);
      x += label.length + 3;
    }
    const l = Math.floor(gap / 2);
    return left + " ".repeat(l) + mid + " ".repeat(gap - l) + right;
  }

  private render() {
    const W = this.screen.cols;
    const H = this.screen.rows;
    if (!this.repos.length) return;
    const t = this.tab;
    this.hits = [];
    this.boxes = [];
    const lines: string[] = [this.renderTabBar(W)];

    const splitOn = this.split && this.repo.sessions.length > 1;
    const comp = t.asks.length ? { items: [] as Item[], token: "" } : this.completions();
    const popupFor = (w: number) =>
      comp.items.map((it, i) => {
        const sel = i === this.compSel % comp.items.length;
        const s = ` ${sel ? c.accent("❯") : " "} ${sel ? c.bold(it.label) : it.label}  ${c.gray(it.hint ?? "")}`;
        return sel ? c.select(fit(s, w)) : fit(s, w);
      });
    // In split view every pane has its own input box (and its own questions); nothing is shared at the bottom.
    const bottom = splitOn
      ? { lines: [] as string[], cursor: null, options: [] }
      : t.asks.length
        ? this.renderAsk(t, W)
        : { ...this.renderInput(t, W), options: [] };
    const popup: string[] = splitOn ? [] : popupFor(W);
    const footer = this.renderFooter(t, W);
    const chatH = Math.max(3, H - 1 - bottom.lines.length - 1 - popup.length);

    const sideW = this.sidebar && W >= 100 ? 36 : 0;
    const chatW = W - (sideW ? sideW + 1 : 0);
    const panes = splitOn ? this.splitPanes(chatW, chatH, comp, popupFor) : null;
    const chat = panes ? panes.lines : this.chatPane(t, 0, 1, chatW, chatH, true);
    const side = sideW ? this.renderSidebar(t, sideW, chatH) : { lines: [], acts: [] };
    if (sideW) this.box(chatW + 1, 1, sideW, chatH);
    for (let i = 0; i < chatH; i++) {
      const left = fit(chat[i] ?? "", chatW);
      lines.push(sideW ? left + c.gray("│") + (side.lines[i] ?? " ".repeat(sideW)) : left);
      const act = side.acts[i];
      if (act) this.hit(1 + i, chatW + 1, W, act);
    }
    comp.items.forEach((it, i) =>
      this.hit(1 + chatH + i, 0, W, () => {
        this.compSel = i;
        this.acceptCompletion(comp);
      }),
    );
    const bottomRow = 1 + chatH + popup.length;
    for (const o of bottom.options) this.hit(bottomRow + o.line, 0, W, () => this.askChoose(t.asks[0], o.index));

    let cursor: { row: number; col: number } | null = null;
    if (this.overlay) {
      const box = this.renderOverlay(this.overlay, Math.min(W - 4, 110), chatH);
      const x = Math.floor((W - box.width) / 2);
      const y = 1 + Math.max(0, Math.floor((chatH - box.lines.length) / 3));
      box.lines.forEach((l, i) => (lines[y + i] = " ".repeat(x) + l + " ".repeat(Math.max(0, W - x - box.width))));
      if (box.cursor) cursor = { row: y + box.cursor.row, col: x + box.cursor.col };
      this.overlayBox = { x, y, w: box.width, h: box.lines.length };
      this.box(x + 1, y + 1, box.width - 2, box.lines.length - 2); // inside the border
      for (const r of box.rows) this.hit(y + r.line, x, x + box.width, r.fn, "overlay");
    } else this.overlayBox = null;

    const bottomTop = lines.length + popup.length;
    lines.push(...popup, ...bottom.lines, footer);
    if (!cursor && panes?.cursor) cursor = panes.cursor;
    if (!cursor && bottom.cursor) cursor = { row: bottomTop + bottom.cursor.row, col: bottom.cursor.col };
    this.screen.highlights = this.paintSelection();
    this.screen.draw(lines.slice(0, H), cursor);
  }

  private renderOverlay(
    o: Overlay,
    w: number,
    maxH: number,
  ): { lines: string[]; width: number; cursor: { row: number; col: number } | null; rows: { line: number; fn: () => void }[] } {
    const inner = w - 4;
    const L: string[] = [];
    const rows: { line: number; fn: () => void }[] = [];
    let cursor: { row: number; col: number } | null = null;
    if (o.type === "info") {
      const body = o.lines.flatMap((l) => wrap(l, inner));
      const h = Math.max(3, maxH - 4);
      o.scroll = Math.min(o.scroll, Math.max(0, body.length - h));
      L.push(...body.slice(o.scroll, o.scroll + h));
      L.push(c.gray(body.length > h ? `↑↓ scroll · ${o.scroll + 1}-${Math.min(body.length, o.scroll + h)} of ${body.length} · esc or click outside to close` : "esc or click outside to close"));
    } else {
      const q = o.query.value;
      L.push(c.accent("› ") + (q || c.gray(o.placeholder ?? "type to filter")));
      cursor = { row: 1, col: 2 + 2 + width(q.slice(0, o.query.cursor)) };
      L.push(c.gray("─".repeat(inner)));
      const items = this.filtered(o);
      const all: Item[] = [...items];
      if (o.custom && q.trim()) all.push({ label: c.accent("↵ ") + `${o.custom}: ${q.trim()}` });
      const h = Math.max(3, maxH - 6);
      o.selected = Math.min(o.selected, Math.max(0, all.length - 1));
      const first = Math.max(0, Math.min(o.selected - Math.floor(h / 2), all.length - h));
      all.slice(first, first + h).forEach((it, j) => {
        const sel = first + j === o.selected;
        rows.push({
          line: L.length + 1,
          fn: () => {
            this.overlay = null;
            o.onPick(items[first + j] ?? null, o.query.value);
          },
        });
        const s = `${sel ? c.accent("❯ ") : "  "}${sel ? c.bold(it.label) : it.label}  ${c.gray(it.hint ?? "")}`;
        L.push(sel ? c.select(fit(s, inner)) : s);
      });
      if (!all.length) L.push(c.gray("  no matches"));
      L.push(c.gray(`↑↓ select · enter open · esc cancel${all.length > h ? ` · ${all.length} items` : ""}`));
    }
    const title = ` ${o.title} `;
    const tw = Math.min(width(title), w - 4);
    const lines = [
      c.accent("╭─") + c.bold(fit(title, tw)) + c.accent("─".repeat(Math.max(0, w - 3 - tw)) + "╮"),
      ...L.map((l) => c.accent("│") + " " + fit(l, inner) + " " + c.accent("│")),
      c.accent("╰" + "─".repeat(w - 2) + "╯"),
    ];
    return { lines, width: w, cursor, rows };
  }
}
