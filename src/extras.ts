// Small helpers around the session: git info, @file mentions, !shell commands,
// clipboard, desktop notifications, input history, tab completion, transcripts.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { out } from "./ui.js";
import { isImagePath, readImageFile, type PromptImage } from "./images.js";

// ─── Git ────────────────────────────────────────────────────────────────────

function git(cwd: string, args: string[]): string {
  try {
    return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"], timeout: 2000 }).toString().trim();
  } catch {
    return "";
  }
}

export function gitInfo(cwd: string): { branch: string; dirty: number } | null {
  const branch = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (!branch) return null;
  const status = git(cwd, ["status", "--porcelain"]);
  return { branch, dirty: status ? status.split("\n").length : 0 };
}

// ─── @file mentions ─────────────────────────────────────────────────────────

const MAX_FILE = 100_000;

/** Attach the contents of every @path in the prompt that names a file (or lists a folder). */
export function expandMentions(text: string, cwd: string): { text: string; attached: string[]; images: PromptImage[]; errors: string[] } {
  const attached: string[] = [];
  const blocks: string[] = [];
  const images: PromptImage[] = [];
  const errors: string[] = [];
  for (const m of text.matchAll(/(?:^|\s)@([^\s]+)/g)) {
    const p = resolve(cwd, m[1].replace(/[,.;:!?)]+$/, ""));
    if (!existsSync(p)) continue;
    const rel = relative(cwd, p) || ".";
    try {
      const st = statSync(p);
      if (st.isFile() && isImagePath(p)) {
        const img = readImageFile(p, rel);
        if ("error" in img) errors.push(img.error);
        else images.push(img);
        if ("error" in img) continue;
      } else if (st.isDirectory()) {
        const entries = readdirSync(p, { withFileTypes: true })
          .filter((e) => !e.name.startsWith(".") && e.name !== "node_modules")
          .map((e) => e.name + (e.isDirectory() ? "/" : ""));
        blocks.push(`<directory path="${rel}">\n${entries.join("\n")}\n</directory>`);
      } else if (st.size <= MAX_FILE) {
        const content = readFileSync(p, "utf8");
        if (content.includes("\0")) continue; // binary
        blocks.push(`<file path="${rel}">\n${content}\n</file>`);
      } else {
        blocks.push(`<file path="${rel}">(${Math.round(st.size / 1024)} KB, too large to attach: read it with tools)</file>`);
      }
      attached.push(rel);
    } catch {}
  }
  return { text: blocks.length ? `${text}\n\n${blocks.join("\n\n")}` : text, attached, images, errors };
}

// ─── !shell ─────────────────────────────────────────────────────────────────

export let shellChild: ReturnType<typeof spawn> | null = null;

/** Run a shell command, streaming its output to the terminal; resolves with output and exit code. */
export function runShell(cmd: string, cwd: string): Promise<{ output: string; code: number | null }> {
  return new Promise((done) => {
    const shell = process.env.SHELL || "/bin/bash";
    const child = spawn(shell, ["-c", cmd], { cwd, env: { ...process.env, FORCE_COLOR: "1" } });
    shellChild = child;
    let output = "";
    const onData = (d: Buffer) => {
      const s = d.toString();
      output += s;
      out(s);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", (e) => {
      output += e.message;
      out(e.message + "\n");
    });
    child.on("close", (code) => {
      shellChild = null;
      if (output && !output.endsWith("\n")) out("\n");
      done({ output: output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, ""), code });
    });
  });
}

// ─── Clipboard & notifications ──────────────────────────────────────────────

/**
 * GNOME's compositor lets only the focused window set the Wayland clipboard, so wl-copy there maps a window for a
 * moment to take focus: the whole screen flickers on every copy. Through XWayland a client sets the clipboard
 * without a window, and GNOME passes it on to Wayland apps.
 */
const gnomeWayland = () => !!process.env.WAYLAND_DISPLAY && !!process.env.DISPLAY && /gnome/i.test(process.env.XDG_CURRENT_DESKTOP ?? "");

/**
 * Owns the X11 clipboard with GTK (the system Python has it on GNOME desktops) and serves the text until another
 * app takes the clipboard. Exits 0 once the text is set, from a forked child that keeps serving it.
 */
const GTK_COPY = `
import os, sys
text = sys.stdin.read()
import gi
gi.require_version("Gtk", "3.0"); gi.require_version("Gdk", "3.0")
if os.fork():
    os._exit(0)
os.setsid()
from gi.repository import Gtk, Gdk, GLib
cb = Gtk.Clipboard.get(Gdk.SELECTION_CLIPBOARD)
cb.set_text(text, -1)
def check():
    if cb.wait_for_text() != text:
        Gtk.main_quit()
    return False
cb.connect("owner-change", lambda *a: GLib.timeout_add(300, check) and None)
GLib.timeout_add_seconds(12 * 3600, Gtk.main_quit)
Gtk.main()
`;

/** Copy text to the system clipboard; falls back to the OSC 52 terminal escape. */
export function copyToClipboard(text: string): string {
  const x11: [string, string[]][] = [
    ["xclip", ["-selection", "clipboard"]],
    ["xsel", ["--clipboard", "--input"]],
  ];
  const gtk: [string, string[]][] = [["/usr/bin/python3", ["-c", GTK_COPY]]];
  const tools: [string, string[]][] = gnomeWayland()
    ? [...x11, ...gtk, ["wl-copy", []]]
    : [["wl-copy", []], ...x11, ["pbcopy", []]];
  for (const [bin, args] of tools) {
    const env = bin.endsWith("python3") ? { ...process.env, GDK_BACKEND: "x11" } : process.env;
    const r = spawnSync(bin, args, { input: text, stdio: ["pipe", "ignore", "ignore"], timeout: 3000, env });
    if (r.status === 0) return bin.endsWith("python3") ? "gtk" : bin;
  }
  out(`\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`);
  return "terminal (OSC 52)";
}

/**
 * Why a copy that went out as OSC 52 did not reach the clipboard, if we can tell. VTE terminals (GNOME Terminal,
 * Tilix, Terminator…) ignore OSC 52, so without a clipboard tool nothing is copied there.
 */
export function clipboardProblem(via: string): string | undefined {
  if (!via.includes("OSC 52") || !process.env.VTE_VERSION) return;
  const tool = process.env.WAYLAND_DISPLAY ? "wl-clipboard" : "xclip";
  return `run sudo apt install ${tool} (this terminal ignores OSC 52)`;
}

export function notify(title: string, body: string) {
  if (process.stdout.isTTY) out("\x07");
  try {
    const child = spawn("notify-send", ["-a", title, title, body], { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {}
}

// ─── History ────────────────────────────────────────────────────────────────

const HISTORY = join(process.env.MYCODE_HOME || join(homedir(), ".mycode"), "history");

export function loadHistory(): string[] {
  try {
    return readFileSync(HISTORY, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as string)
      .reverse()
      .slice(0, 500);
  } catch {
    return [];
  }
}

export function saveHistory(entry: string) {
  try {
    mkdirSync(dirname(HISTORY), { recursive: true });
    appendFileSync(HISTORY, JSON.stringify(entry) + "\n");
  } catch {}
}

// ─── Tab completion ─────────────────────────────────────────────────────────

export function makeCompleter(cwd: string, commands: () => string[]) {
  return (lineText: string): [string[], string] => {
    if (/^\/\S*$/.test(lineText)) {
      const hits = commands()
        .map((n) => "/" + n)
        .filter((n) => n.startsWith(lineText));
      return [[...new Set(hits)].sort(), lineText];
    }
    const m = lineText.match(/@([^\s]*)$/);
    if (m) {
      const typed = m[1];
      const dirPart = typed.includes("/") ? typed.slice(0, typed.lastIndexOf("/") + 1) : "";
      const base = typed.slice(dirPart.length);
      try {
        const hits = readdirSync(resolve(cwd, dirPart || "."), { withFileTypes: true })
          .filter((e) => e.name.startsWith(base) && e.name !== "node_modules" && (base.startsWith(".") || !e.name.startsWith(".")))
          .map((e) => "@" + dirPart + e.name + (e.isDirectory() ? "/" : ""))
          .sort();
        return [hits, "@" + typed];
      } catch {
        return [[], lineText];
      }
    }
    return [[], lineText];
  };
}

// ─── Transcript ─────────────────────────────────────────────────────────────

export class Transcript {
  private parts: string[] = [];
  /** Text of Claude's most recent reply. */
  lastAnswer = "";
  private answer: string[] = [];

  user(text: string) {
    this.parts.push(`## 🧑 You\n\n${text}\n`);
    this.answer = [];
  }
  assistant(text: string) {
    this.parts.push(`## ✻ Claude\n\n${text}\n`);
    this.answer.push(text);
    this.lastAnswer = this.answer.join("\n\n");
  }
  tool(summary: string) {
    this.parts.push(`> 🔧 ${summary}\n`);
  }
  clear() {
    this.parts = [];
    this.answer = [];
    this.lastAnswer = "";
  }
  toMarkdown(title: string) {
    return `# ${title}\n\n_${new Date().toLocaleString()}_\n\n${this.parts.join("\n")}`;
  }
}
