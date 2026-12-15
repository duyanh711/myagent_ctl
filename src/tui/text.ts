// ANSI-aware text measuring, wrapping and fitting for the full-screen UI.

const ANSI_RE = /\x1b\[[0-9;]*m/y;
const WIDE = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦\u{1F300}-\u{1FAFF}]/u;
const MARK = /\p{M}/u;

export function charWidth(ch: string): number {
  if (MARK.test(ch)) return 0;
  if (ch === "‍" || ch === "️") return 0;
  return WIDE.test(ch) ? 2 : 1;
}

type Tok = { ansi: string } | { ch: string; w: number };

function tokenize(s: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  while (i < s.length) {
    if (s[i] === "\x1b") {
      ANSI_RE.lastIndex = i;
      const m = ANSI_RE.exec(s);
      if (m) {
        toks.push({ ansi: m[0] });
        i += m[0].length;
        continue;
      }
    }
    const cp = s.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    i += ch.length;
    if (ch === "\t") {
      toks.push({ ch: "  ", w: 2 });
      continue;
    }
    if (cp < 32) continue; // drop other control chars
    toks.push({ ch, w: charWidth(ch) });
  }
  return toks;
}

export function width(s: string): number {
  let w = 0;
  for (const t of tokenize(s)) if ("ch" in t) w += t.w;
  return w;
}

const RESET = "\x1b[0m";

/** Wrap one line (no \n) to `w` columns, preferring spaces; colors carry over to continuation lines. */
export function wrap(s: string, w: number, indent = ""): string[] {
  if (w <= 0) return [""];
  const toks = tokenize(s);
  const lines: string[] = [];
  let cur: Tok[] = [];
  let curW = 0;
  let active = ""; // SGR codes in effect at the start of the next line
  let lineStartActive = "";
  const indentW = width(indent);

  const emit = (part: Tok[], isFirst: boolean) => {
    let out = isFirst ? lineStartActive : indent + lineStartActive;
    for (const t of part) out += "ansi" in t ? t.ansi : t.ch;
    lines.push(out + (out.includes("\x1b[") ? RESET : ""));
  };

  for (const t of toks) {
    if ("ansi" in t) {
      cur.push(t);
      active = t.ansi === RESET || t.ansi === "\x1b[m" ? "" : active + t.ansi;
      continue;
    }
    const limit = lines.length === 0 ? w : w - indentW;
    if (curW + t.w > limit && curW > 0) {
      // break at the last space if there is one in the second half of the line
      let cut = -1;
      for (let j = cur.length - 1; j >= 0; j--) {
        const x = cur[j];
        if ("ch" in x && x.ch === " ") {
          cut = j;
          break;
        }
      }
      let head = cur;
      let tail: Tok[] = [];
      if (cut > cur.length / 3) {
        head = cur.slice(0, cut);
        tail = cur.slice(cut + 1);
      }
      // state at the start of the tail = start state + codes inside head
      let stateAfterHead = lineStartActive;
      for (const x of head) if ("ansi" in x) stateAfterHead = x.ansi === RESET ? "" : stateAfterHead + x.ansi;
      emit(head, lines.length === 0);
      lineStartActive = stateAfterHead;
      cur = tail;
      curW = tail.reduce((a, x) => a + ("ch" in x ? x.w : 0), 0);
      if (t.ch === " " && curW === 0) continue;
    }
    cur.push(t);
    curW += t.w;
  }
  emit(cur, lines.length === 0);
  void active;
  return lines;
}

/** Cut to `w` columns (adding … if cut) and pad with spaces to exactly `w`. */
export function fit(s: string, w: number, ellipsis = true): string {
  if (w <= 0) return "";
  const toks = tokenize(s);
  let out = "";
  let used = 0;
  let total = 0;
  for (const t of toks) if ("ch" in t) total += t.w;
  const max = total > w && ellipsis ? w - 1 : w;
  for (const t of toks) {
    if ("ansi" in t) {
      out += t.ansi;
      continue;
    }
    if (used + t.w > max) break;
    out += t.ch;
    used += t.w;
  }
  if (total > w && ellipsis) {
    out += "…";
    used += 1;
  }
  return out + (out.includes("\x1b[") ? RESET : "") + " ".repeat(Math.max(0, w - used));
}

/** Plain text of columns [from, to) of a rendered line; a wide char counts if it starts inside. */
export function sliceCols(s: string, from: number, to: number): string {
  let col = 0;
  let out = "";
  for (const t of tokenize(s)) {
    if (!("ch" in t)) continue;
    if (col >= to) break;
    if (col >= from) out += t.ch;
    col += t.w;
  }
  return out;
}

/** Paint columns [from, to) of a rendered line as a selection: a blue background, keeping the text colors. */
export function highlightCols(s: string, from: number, to: number): string {
  if (to <= from) return s;
  const ON = "\x1b[48;2;38;79;120m";
  const OFF = "\x1b[49m";
  let col = 0;
  let out = "";
  let inside = false;
  let sgr = ""; // the line's colors so far, to restore its own background after the selection
  for (const t of tokenize(s)) {
    if ("ansi" in t) {
      sgr = /^\x1b\[0?m$/.test(t.ansi) ? "" : sgr + t.ansi;
      out += t.ansi + (inside ? ON : "");
      continue;
    }
    if (!inside && col >= from && col < to) (out += ON), (inside = true);
    else if (inside && col >= to) (out += OFF + sgr), (inside = false);
    out += t.ch;
    col += t.w;
  }
  return out + (inside ? OFF : "");
}

/** Simple fuzzy match: all query chars in order. Returns a score (higher is better) or -1. */
export function fuzzy(query: string, text: string): number {
  if (!query) return 0;
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  const idx = t.indexOf(q);
  if (idx >= 0) return 1000 - idx - t.length / 100;
  let qi = 0;
  let score = 0;
  let last = -1;
  for (let i = 0; i < t.length && qi < q.length; i++) {
    if (t[i] === q[qi]) {
      score += last === i - 1 ? 5 : 1;
      last = i;
      qi++;
    }
  }
  return qi === q.length ? score : -1;
}
