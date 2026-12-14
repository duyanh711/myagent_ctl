// Multi-line input editor with history, word motions and wrapping.

import { charWidth } from "./text.js";
import type { Key } from "./term.js";

export class Editor {
  value = "";
  cursor = 0; // index into value (UTF-16)
  private history: string[];
  private hIndex = -1;
  private draft = "";

  constructor(history: string[] = []) {
    this.history = history; // newest first
  }

  set(v: string) {
    this.value = v;
    this.cursor = v.length;
  }

  clear() {
    this.set("");
    this.hIndex = -1;
  }

  remember(entry: string) {
    if (entry.trim() && this.history[0] !== entry) this.history.unshift(entry);
    this.hIndex = -1;
  }

  insert(s: string) {
    this.value = this.value.slice(0, this.cursor) + s + this.value.slice(this.cursor);
    this.cursor += s.length;
  }

  private prevIndex(i: number) {
    if (i <= 0) return 0;
    const c = this.value.charCodeAt(i - 1);
    return c >= 0xdc00 && c <= 0xdfff && i >= 2 ? i - 2 : i - 1;
  }
  private nextIndex(i: number) {
    if (i >= this.value.length) return this.value.length;
    const c = this.value.charCodeAt(i);
    return c >= 0xd800 && c <= 0xdbff ? i + 2 : i + 1;
  }
  private lineStart(i = this.cursor) {
    return this.value.lastIndexOf("\n", i - 1) + 1;
  }
  private lineEnd(i = this.cursor) {
    const e = this.value.indexOf("\n", i);
    return e < 0 ? this.value.length : e;
  }
  private wordLeft() {
    let i = this.cursor;
    while (i > 0 && /\s/.test(this.value[i - 1])) i--;
    while (i > 0 && !/\s/.test(this.value[i - 1])) i--;
    return i;
  }
  private wordRight() {
    let i = this.cursor;
    while (i < this.value.length && /\s/.test(this.value[i])) i++;
    while (i < this.value.length && !/\s/.test(this.value[i])) i++;
    return i;
  }

  /** Handle an editing key. Returns false if the key is not an editing key. */
  handle(k: Key): boolean {
    const v = this.value;
    if (k.name === "text" || k.name === "paste") {
      this.insert(k.text ?? "");
      return true;
    }
    if ((k.name === "enter" && (k.alt || k.shift)) || (k.name === "j" && k.ctrl)) {
      this.insert("\n");
      return true;
    }
    if (k.name === "backspace") {
      const from = k.alt || k.ctrl ? this.wordLeft() : this.prevIndex(this.cursor);
      this.value = v.slice(0, from) + v.slice(this.cursor);
      this.cursor = from;
      return true;
    }
    if (k.name === "delete" || (k.ctrl && k.name === "d" && v)) {
      this.value = v.slice(0, this.cursor) + v.slice(this.nextIndex(this.cursor));
      return true;
    }
    if (k.name === "left" || (k.ctrl && k.name === "b")) {
      this.cursor = k.ctrl || k.alt ? this.wordLeft() : this.prevIndex(this.cursor);
      return true;
    }
    if (k.name === "right" || (k.ctrl && k.name === "f")) {
      this.cursor = k.ctrl || k.alt ? this.wordRight() : this.nextIndex(this.cursor);
      return true;
    }
    if (k.alt && k.name === "b") return ((this.cursor = this.wordLeft()), true);
    if (k.alt && k.name === "f") return ((this.cursor = this.wordRight()), true);
    if (k.name === "home" || (k.ctrl && k.name === "a")) return ((this.cursor = this.lineStart()), true);
    if (k.name === "end" || (k.ctrl && k.name === "e")) return ((this.cursor = this.lineEnd()), true);
    if (k.ctrl && k.name === "u") {
      const s = this.lineStart();
      this.value = v.slice(0, s) + v.slice(this.cursor);
      this.cursor = s;
      return true;
    }
    if (k.ctrl && k.name === "k") {
      const e = this.lineEnd();
      this.value = v.slice(0, this.cursor) + v.slice(e === this.cursor ? e + 1 : e);
      return true;
    }
    if (k.ctrl && k.name === "w") {
      const s = this.wordLeft();
      this.value = v.slice(0, s) + v.slice(this.cursor);
      this.cursor = s;
      return true;
    }
    if (k.name === "up" && !k.alt && !k.ctrl) {
      const s = this.lineStart();
      if (s > 0) {
        const col = this.cursor - s;
        const ps = this.lineStart(s - 1);
        this.cursor = Math.min(ps + col, s - 1);
        return true;
      }
      return this.historyMove(1);
    }
    if (k.name === "down" && !k.alt && !k.ctrl) {
      const e = this.lineEnd();
      if (e < v.length) {
        const col = this.cursor - this.lineStart();
        const ne = this.lineEnd(e + 1);
        this.cursor = Math.min(e + 1 + col, ne);
        return true;
      }
      return this.historyMove(-1);
    }
    return false;
  }

  private historyMove(dir: 1 | -1): boolean {
    if (!this.history.length) return true;
    if (this.hIndex === -1 && dir === 1) this.draft = this.value;
    const next = Math.max(-1, Math.min(this.history.length - 1, this.hIndex + dir));
    this.hIndex = next;
    this.set(next === -1 ? this.draft : this.history[next]);
    return true;
  }

  /** Lines to draw (no prompt) wrapped at `w`, plus the cursor's row and column. */
  layout(w: number): { lines: string[]; row: number; col: number } {
    const lines: string[] = [""];
    let lw = 0;
    let row = 0;
    let col = 0;
    let i = 0;
    const place = () => {
      row = lines.length - 1;
      col = lw;
    };
    for (const ch of this.value) {
      if (i === this.cursor) place();
      if (ch === "\n") {
        lines.push("");
        lw = 0;
      } else {
        const cw = charWidth(ch);
        if (lw + cw > w) {
          lines.push("");
          lw = 0;
        }
        lines[lines.length - 1] += ch;
        lw += cw;
      }
      i += ch.length;
    }
    if (this.cursor >= this.value.length) place();
    if (col >= w) {
      row++;
      col = 0;
      if (row >= lines.length) lines.push("");
    }
    return { lines, row, col };
  }
}
