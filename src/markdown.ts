// Streaming Markdown → ANSI renderer. Text arrives in chunks; each finished line
// is rendered as soon as its newline arrives. Tables are held until they end so
// their columns can be aligned.

import { c, clip, padEnd, termWidth, visibleWidth } from "./ui.js";
import { wrap } from "./tui/text.js";

const KEYWORDS =
  "const|let|var|function|return|if|else|elif|for|while|do|import|from|export|class|extends|new|async|await|def|lambda|" +
  "try|catch|except|finally|throw|raise|in|of|is|not|and|or|type|interface|implements|public|private|protected|static|" +
  "readonly|true|false|null|undefined|None|True|False|self|this|switch|case|break|continue|default|yield|with|as|fn|pub|" +
  "struct|enum|impl|match|mut|use|mod|package|func|go|defer|select|where|SELECT|FROM|WHERE|JOIN|INSERT|UPDATE|DELETE|" +
  "echo|then|fi|esac|done|local";
const HASH_COMMENT = new Set(["py", "python", "sh", "bash", "zsh", "shell", "yaml", "yml", "toml", "rb", "ruby", "r", "dockerfile", "makefile", "conf", "ini"]);

export function highlight(code: string, lang: string): string {
  const comment = HASH_COMMENT.has(lang.toLowerCase()) ? "#.*$" : lang === "sql" ? "--.*$" : "\\/\\/.*$";
  const re = new RegExp(
    `(${comment})|("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|\`(?:[^\`\\\\]|\\\\.)*\`)|(\\b\\d+(?:\\.\\d+)?\\b)|(\\b(?:${KEYWORDS})\\b)`,
    "g",
  );
  return code.replace(re, (m, com, str, num, kw) =>
    com ? c.gray(c.italic(com)) : str ? c.green(str) : num ? c.yellow(num) : kw ? c.magenta(kw) : m,
  );
}

/** Bold, italic, links and `code` inside one line. */
export function inline(s: string): string {
  return s
    .split(/(`[^`]+`)/)
    .map((part) => {
      if (part.length > 2 && part.startsWith("`") && part.endsWith("`")) return c.code(part.slice(1, -1));
      return part
        .replace(/\*\*([^*]+)\*\*/g, (_, t) => c.bold(t))
        .replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\*)/g, (_, pre, t) => pre + c.italic(t))
        .replace(/~~([^~]+)~~/g, (_, t) => c.dim(t))
        .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, (_, t, u) => c.underline(c.blue(t)) + c.gray(` ${u}`));
    })
    .join("");
}

export interface MarkdownOptions {
  /** Label at the right of each code block's top border, e.g. "click to copy". */
  copyHint?: string;
}

/** The raw text of every fenced code block in `text`, in order. */
export function codeBlocksOf(text: string): string[] {
  const s = new MarkdownStream(() => {});
  s.push(text);
  s.flush();
  return s.codeBlocks;
}

/** Wrap a table cell at spaces; only a word longer than the column is split. */
function wrapCell(s: string, w: number): string[] {
  const lines: string[] = [];
  let cur = "";
  for (const word of s.split(/ +/)) {
    if (!word) continue;
    const joined = cur ? `${cur} ${word}` : word;
    if (visibleWidth(joined) <= w) {
      cur = joined;
      continue;
    }
    if (cur) lines.push(cur);
    if (visibleWidth(word) <= w) cur = word;
    else {
      const parts = wrap(word, w);
      cur = parts.pop() ?? "";
      lines.push(...parts);
    }
  }
  if (cur || !lines.length) lines.push(cur);
  // a style opened on one line does not run on into the padding and borders
  return lines.map((l) => (l.includes("\x1b[") ? l + "\x1b[0m" : l));
}

export class MarkdownStream {
  private buf = "";
  private fence: { lang: string; marker: string; idx: number; width: number } | null = null;
  private table: string[] = [];
  /** Raw text of each fenced code block, in order; `emit` gets the index for the lines of a block. */
  readonly codeBlocks: string[] = [];

  /** @param emit called once per rendered output line; `code` is the index into codeBlocks for code-block lines */
  constructor(
    private emit: (line: string, code?: number) => void,
    private opts: MarkdownOptions = {},
  ) {}

  push(text: string) {
    this.buf += text;
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const raw = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      this.renderLine(raw);
    }
  }

  /** Render whatever is left (call at the end of a message). */
  flush() {
    if (this.buf) this.renderLine(this.buf);
    this.buf = "";
    this.flushTable();
    if (this.fence) this.closeFence();
  }

  private openFence(lang: string, marker: string) {
    const width = Math.max(24, termWidth() - 4);
    this.fence = { lang, marker, idx: this.codeBlocks.length, width };
    this.codeBlocks.push("");
    const left = `╭─ ${lang || "code"} `;
    const hint = this.opts.copyHint ? ` ⧉ ${this.opts.copyHint} ` : "";
    const fill = Math.max(1, width - visibleWidth(left) - visibleWidth(hint) - 2);
    this.emit(c.gray(left + "─".repeat(fill)) + (hint ? c.accent(hint) : "") + c.gray("─╮"), this.fence.idx);
  }

  private codeLine(raw: string) {
    const f = this.fence!;
    this.codeBlocks[f.idx] += (this.codeBlocks[f.idx] ? "\n" : "") + raw;
    const inner = f.width - 4;
    const text = clip(raw.replace(/\t/g, "    "), inner);
    this.emit(c.gray("│ ") + padEnd(highlight(text, f.lang), inner) + c.gray(" │"), f.idx);
  }

  private closeFence() {
    const f = this.fence!;
    this.emit(c.gray("╰" + "─".repeat(f.width - 2) + "╯"), f.idx);
    this.fence = null;
  }

  private renderLine(raw: string) {
    // Code fences
    const fm = raw.match(/^\s*(```+|~~~+)\s*([\w+#.-]*)/);
    if (this.fence) {
      if (fm && fm[1].startsWith(this.fence.marker[0]) && fm[1].length >= this.fence.marker.length && !fm[2]) this.closeFence();
      else this.codeLine(raw);
      return;
    }
    if (fm) {
      this.flushTable();
      this.openFence(fm[2] || "", fm[1]);
      return;
    }

    // Tables: buffer consecutive |-rows
    if (/^\s*\|.*\|\s*$/.test(raw)) {
      this.table.push(raw.trim());
      return;
    }
    this.flushTable();

    let m: RegExpMatchArray | null;
    if ((m = raw.match(/^(#{1,6})\s+(.*)$/))) {
      const t = inline(m[2]);
      this.emit(m[1].length === 1 ? c.bold(c.underline(c.accent(t))) : m[1].length === 2 ? c.bold(c.accent(t)) : c.bold(t));
    } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(raw)) {
      this.emit(c.gray("─".repeat(Math.min(60, termWidth() - 6))));
    } else if ((m = raw.match(/^(\s*)>\s?(.*)$/))) {
      this.emit(m[1] + c.gray("▎ ") + c.italic(inline(m[2])));
    } else if ((m = raw.match(/^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/))) {
      const done = m[2] !== " ";
      this.emit(m[1] + (done ? c.green("☒ ") + c.dim(inline(m[3])) : c.gray("☐ ") + inline(m[3])));
    } else if ((m = raw.match(/^(\s*)[-*+]\s+(.*)$/))) {
      const bullet = m[1].length >= 2 ? "◦" : "•";
      this.emit(m[1] + c.accent(bullet) + " " + inline(m[2]));
    } else if ((m = raw.match(/^(\s*)(\d+[.)])\s+(.*)$/))) {
      this.emit(m[1] + c.accent(m[2]) + " " + inline(m[3]));
    } else {
      this.emit(inline(raw));
    }
  }

  private flushTable() {
    if (!this.table.length) return;
    const rows = this.table.map((r) =>
      r.replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((cell) => inline(cell.trim())),
    );
    this.table = [];
    const isSep = (r: string[]) => r.every((cell) => /^:?-{2,}:?$/.test(cell.replace(/\x1b\[[0-9;]*m/g, "")));
    const body = rows.filter((r) => !isSep(r));
    const cols = Math.max(...body.map((r) => r.length));
    const widths = Array.from({ length: cols }, (_, i) => Math.max(3, ...body.map((r) => visibleWidth(r[i] ?? ""))));
    // Narrow the widest column until the table fits the terminal; long cells wrap inside their column.
    const max = termWidth() - 6 - cols * 3;
    const total = () => widths.reduce((a, b) => a + b, 0);
    const word = (s: string) => Math.max(0, ...s.replace(/\x1b\[[0-9;]*m/g, "").split(/\s+/).map((x) => visibleWidth(x)));
    // 1. a header longer than everything under it wraps first
    const headerOnly = widths.map((_, i) => Math.max(3, word(body[0][i] ?? ""), ...body.slice(1).map((r) => visibleWidth(r[i] ?? ""))));
    // 2. then the widest column, while its words still fit; 3. then the widest, down to 4
    const floor = widths.map((_, i) => Math.min(12, Math.max(4, ...body.map((r) => word(r[i] ?? "")))));
    for (const low of [headerOnly, floor, widths.map(() => 4)]) {
      while (total() > max) {
        let j = -1;
        widths.forEach((w, i) => w > low[i] && (j < 0 || w > widths[j]) && (j = i));
        if (j < 0) break;
        widths[j]--;
      }
    }

    const sep = (l: string, mid: string, r: string) => c.gray(l + widths.map((w) => "─".repeat(w + 2)).join(mid) + r);
    const wrapped = body.map((r, i) => widths.map((w, j) => wrapCell(i === 0 ? c.bold(r[j] ?? "") : (r[j] ?? ""), w)));
    // once a cell spans several lines, a rule between rows shows where each row ends
    const ruled = wrapped.slice(1).some((cells) => cells.some((l) => l.length > 1));
    this.emit(sep("┌", "┬", "┐"));
    wrapped.forEach((cells, i) => {
      const height = Math.max(1, ...cells.map((l) => l.length));
      for (let k = 0; k < height; k++) {
        this.emit(c.gray("│") + cells.map((l, j) => " " + padEnd(l[k] ?? "", widths[j]) + " ").join(c.gray("│")) + c.gray("│"));
      }
      if (i < wrapped.length - 1 && (i === 0 || ruled)) this.emit(sep("├", "┼", "┤"));
    });
    this.emit(sep("└", "┴", "┘"));
  }
}
