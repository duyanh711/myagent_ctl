// Raw terminal I/O: alternate screen, key/mouse/paste decoding, and a line-diffing renderer.

import { highlightCols, sliceCols } from "./text.js";

export interface Key {
  name: string; // "a", "enter", "up", "pageup", "f1", "text", "paste", "wheelup"…
  ctrl?: boolean;
  alt?: boolean;
  shift?: boolean;
  text?: string; // for "text" and "paste"
  x?: number; // for mouse events, 0-based
  y?: number;
}

const CSI_NAMES: Record<string, string> = {
  A: "up", B: "down", C: "right", D: "left", H: "home", F: "end", Z: "tab", P: "f1", Q: "f2", R: "f3", S: "f4",
};
const TILDE_NAMES: Record<string, string> = {
  "1": "home", "2": "insert", "3": "delete", "4": "end", "5": "pageup", "6": "pagedown", "7": "home", "8": "end",
  "15": "f5", "17": "f6", "18": "f7", "19": "f8", "20": "f9", "21": "f10", "23": "f11", "24": "f12",
};

function mods(n: number): Pick<Key, "ctrl" | "alt" | "shift"> {
  const m = Math.max(0, n - 1);
  return { shift: !!(m & 1), alt: !!(m & 2), ctrl: !!(m & 4) };
}

/** Turn a chunk of raw stdin into key events. Keeps state for bracketed paste split across chunks. */
export class InputParser {
  private pasting: string | null = null;

  parse(data: string): Key[] {
    const keys: Key[] = [];
    let i = 0;
    let text = "";
    const flushText = () => {
      if (text) keys.push({ name: "text", text });
      text = "";
    };

    while (i < data.length) {
      if (this.pasting !== null) {
        const end = data.indexOf("\x1b[201~", i);
        if (end < 0) {
          this.pasting += data.slice(i);
          return keys;
        }
        this.pasting += data.slice(i, end);
        keys.push({ name: "paste", text: this.pasting.replace(/\r\n?/g, "\n") });
        this.pasting = null;
        i = end + 6;
        continue;
      }
      const ch = data[i];

      if (ch === "\x1b") {
        flushText();
        const rest = data.slice(i);
        let m: RegExpMatchArray | null;
        if (rest.startsWith("\x1b[200~")) {
          this.pasting = "";
          i += 6;
          continue;
        }
        if ((m = rest.match(/^\x1b\[<(\d+);(\d+);(\d+)([Mm])/))) {
          const b = Number(m[1]);
          const pos = { x: Number(m[2]) - 1, y: Number(m[3]) - 1 };
          const btn = b & ~28; // drop shift/alt/ctrl bits
          if (btn === 64) keys.push({ name: "wheelup", ...pos });
          else if (btn === 65) keys.push({ name: "wheeldown", ...pos });
          else if (btn === 32) keys.push({ name: "mousedrag", ...pos }); // motion with the left button held
          else if (m[4] === "M" && btn === 0) keys.push({ name: "mousedown", ...pos });
          else if (m[4] === "m" && btn === 0) keys.push({ name: "mouseup", ...pos });
          else if (m[4] === "M" && btn === 2) keys.push({ name: "rightclick", ...pos });
          i += m[0].length;
          continue;
        }
        if ((m = rest.match(/^\x1b\[(\d+);(\d+)u/))) {
          // kitty / CSI-u: code;mods
          const code = Number(m[1]);
          const md = mods(Number(m[2]));
          const name = code === 13 ? "enter" : code === 9 ? "tab" : code === 27 ? "escape" : code === 127 ? "backspace" : String.fromCharCode(code);
          keys.push({ name, ...md });
          i += m[0].length;
          continue;
        }
        if ((m = rest.match(/^\x1b\[27;(\d+);(\d+)~/))) {
          // xterm modifyOtherKeys
          const md = mods(Number(m[1]));
          const code = Number(m[2]);
          keys.push({ name: code === 13 ? "enter" : code === 9 ? "tab" : String.fromCharCode(code), ...md });
          i += m[0].length;
          continue;
        }
        if ((m = rest.match(/^\x1b\[(\d*)(?:;(\d+))?([~A-Z])/))) {
          const md = m[2] ? mods(Number(m[2])) : {};
          const name = m[3] === "~" ? TILDE_NAMES[m[1]] ?? "unknown" : CSI_NAMES[m[3]] ?? "unknown";
          keys.push({ name, ...md, ...(m[3] === "Z" ? { shift: true } : {}) });
          i += m[0].length;
          continue;
        }
        if ((m = rest.match(/^\x1bO([A-DHFPQRS])/))) {
          keys.push({ name: CSI_NAMES[m[1]] });
          i += 3;
          continue;
        }
        if (rest.length >= 2 && rest[1] !== "\x1b") {
          // Alt + key
          const k = rest[1];
          if (k === "\r") keys.push({ name: "enter", alt: true });
          else if (k === "\x7f") keys.push({ name: "backspace", alt: true });
          else if (k === "[") keys.push({ name: "[", alt: true });
          else keys.push({ name: k.toLowerCase(), alt: true, shift: k !== k.toLowerCase() });
          i += 2;
          continue;
        }
        keys.push({ name: "escape" });
        i += 1;
        continue;
      }

      const code = ch.charCodeAt(0);
      if (ch === "\r") (flushText(), keys.push({ name: "enter" }));
      else if (ch === "\n") (flushText(), keys.push({ name: "j", ctrl: true }));
      else if (ch === "\t") (flushText(), keys.push({ name: "tab" }));
      else if (ch === "\x7f" || ch === "\b") (flushText(), keys.push({ name: "backspace" }));
      else if (code === 0) (flushText(), keys.push({ name: "space", ctrl: true }));
      else if (code < 27) (flushText(), keys.push({ name: String.fromCharCode(code + 96), ctrl: true }));
      else if (code < 32) flushText();
      else text += ch;
      i++;
    }
    flushText();
    return keys;
  }
}

const MOUSE_ON = "\x1b[?1000h\x1b[?1002h\x1b[?1006h";
const MOUSE_OFF = "\x1b[?1002l\x1b[?1000l\x1b[?1006l";

/** A mouse selection in screen cells: from the anchor to the head, inside a box. */
export interface Selection {
  ax: number;
  ay: number;
  hx: number;
  hy: number;
  box: { x1: number; x2: number; y1: number; y2: number }; // x2 and y2 exclusive
}

/** Per row, the columns [from, to) a selection covers (stream order, like a terminal). */
function selRows(s: Selection): { row: number; from: number; to: number }[] {
  const { box } = s;
  const clampY = (y: number) => Math.min(box.y2 - 1, Math.max(box.y1, y));
  const clampX = (x: number) => Math.min(box.x2 - 1, Math.max(box.x1, x));
  let a = { x: clampX(s.ax), y: clampY(s.ay) };
  let b = { x: clampX(s.hx), y: clampY(s.hy) };
  if (b.y < a.y || (b.y === a.y && b.x < a.x)) [a, b] = [b, a];
  const rows: { row: number; from: number; to: number }[] = [];
  for (let y = a.y; y <= b.y; y++) rows.push({ row: y, from: y === a.y ? a.x : box.x1, to: y === b.y ? b.x + 1 : box.x2 });
  return rows;
}

/** Full-screen output. Redraws only the rows that changed since the last frame. */
export class Screen {
  private prev: string[] = [];
  /** The last frame as the app drew it, before the selection was painted on. */
  private raw: string[] = [];
  private active = false;
  selection: Selection | null = null;

  get cols() {
    return process.stdout.columns || 100;
  }
  get rows() {
    return process.stdout.rows || 30;
  }

  enter() {
    this.active = true;
    process.stdout.write(
      "\x1b[?1049h" + // alternate screen
        "\x1b[?25l" + // hide cursor while drawing
        "\x1b[?2004h" + // bracketed paste
        MOUSE_ON + // clicks, drags and the wheel (SGR)
        "\x1b[2J",
    );
  }

  leave() {
    if (!this.active) return;
    this.active = false;
    process.stdout.write(MOUSE_OFF + "\x1b[?2004l\x1b[?25h\x1b[0m\x1b[?1049l");
  }

  setMouse(on: boolean) {
    process.stdout.write(on ? MOUSE_ON : MOUSE_OFF);
  }

  invalidate() {
    this.prev = [];
    process.stdout.write("\x1b[2J");
  }

  /** The text under the selection, one line per row, trailing spaces dropped. */
  selectedText(): string {
    if (!this.selection) return "";
    return selRows(this.selection)
      .map((r) => sliceCols(this.raw[r.row] ?? "", r.from, r.to).replace(/\s+$/, ""))
      .join("\n")
      .replace(/^\n+|\n+$/g, "");
  }

  draw(lines: string[], cursor: { row: number; col: number } | null) {
    this.raw = lines.slice();
    if (this.selection) {
      lines = lines.slice();
      for (const r of selRows(this.selection)) if (r.row < lines.length) lines[r.row] = highlightCols(lines[r.row], r.from, r.to);
    }
    let out = "\x1b[?2026h\x1b[?25l";
    for (let r = 0; r < lines.length; r++) {
      if (this.prev[r] === lines[r]) continue;
      out += `\x1b[${r + 1};1H\x1b[0m${lines[r]}\x1b[0m\x1b[K`;
    }
    for (let r = lines.length; r < this.prev.length; r++) out += `\x1b[${r + 1};1H\x1b[K`;
    this.prev = lines.slice();
    if (cursor) out += `\x1b[${cursor.row + 1};${cursor.col + 1}H\x1b[?25h`;
    out += "\x1b[?2026l";
    process.stdout.write(out);
  }
}
