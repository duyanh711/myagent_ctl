// Mouse text selection. A selection lives inside one box of the screen (a chat pane, the sidebar, a dialog).
// In a chat pane it is anchored to the conversation's lines, not to screen rows, so it follows the text when the pane
// scrolls and can span more than one screen; elsewhere it is anchored to screen rows.

import { sliceCols } from "./text.js";

/** A selectable area of the last frame. x2 and y2 are exclusive. */
export interface Box {
  x1: number;
  x2: number;
  y1: number;
  y2: number;
  /**
   * For a chat pane: whose conversation, all of its lines as drawn, the line shown at row y1 (< 0 when padded),
   * and which lines belong to a framed code block.
   */
  content?: { key: object; lines: string[]; first: number; code?: boolean[] };
}

/** A point of a selection: a content line in a chat pane, otherwise a screen row; col counts from the box's left edge. */
export interface Pos {
  line: number;
  col: number;
}

export interface Sel {
  box: Box;
  anchor: Pos;
  head: Pos;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** The selection point under screen cell (x, y), clamped into the box. */
export function posAt(box: Box, x: number, y: number): Pos {
  const col = clamp(x - box.x1, 0, box.x2 - box.x1 - 1);
  const row = clamp(y, box.y1, box.y2 - 1);
  if (!box.content) return { line: row, col };
  const { lines, first } = box.content;
  return { line: clamp(first + row - box.y1, 0, Math.max(0, lines.length - 1)), col };
}

/** Per line, the columns [from, to) the selection covers, in reading order like a terminal selection. */
function spans(s: Sel): { line: number; from: number; to: number }[] {
  let [a, b] = [s.anchor, s.head];
  if (b.line < a.line || (b.line === a.line && b.col < a.col)) [a, b] = [b, a];
  const width = s.box.x2 - s.box.x1;
  const out: { line: number; from: number; to: number }[] = [];
  for (let line = a.line; line <= b.line; line++) out.push({ line, from: line === a.line ? a.col : 0, to: line === b.line ? b.col + 1 : width });
  return out;
}

/** Screen cells to paint as selected: only the rows of the selection that are on screen now. */
export function paint(s: Sel): { row: number; from: number; to: number }[] {
  const { box } = s;
  const out: { row: number; from: number; to: number }[] = [];
  for (const sp of spans(s)) {
    const row = box.content ? box.y1 + sp.line - box.content.first : sp.line;
    if (row >= box.y1 && row < box.y2) out.push({ row, from: box.x1 + sp.from, to: box.x1 + sp.to });
  }
  return out;
}

/**
 * The selected text as plain text: the screen's layout is taken off each line (the margin and indents mycode draws,
 * and the frame around code blocks, keeping the code's own indentation). `screen` is the last frame, for boxes
 * without content.
 */
export function selectedText(s: Sel, screen: string[]): string {
  const { box } = s;
  const out: string[] = [];
  for (const sp of spans(s)) {
    if (!box.content) {
      out.push(sliceCols(screen[sp.line] ?? "", box.x1 + sp.from, box.x1 + sp.to).trim());
      continue;
    }
    const text = sliceCols(box.content.lines[sp.line] ?? "", sp.from, sp.to);
    if (!box.content.code?.[sp.line]) {
      out.push(text.trim());
      continue;
    }
    const t = text.trimStart();
    if (/^[╭╰]/.test(t)) continue; // the frame's top and bottom
    out.push(t.replace(/^│ ?/, "").replace(/\s*│\s*$/, "").trimEnd());
  }
  return out.join("\n").replace(/^\n+|\n+$/g, "");
}
