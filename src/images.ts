// Images for the prompt: from the clipboard (ctrl+v), pasted or dropped file paths, and @file.png mentions.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";

export interface PromptImage {
  mediaType: string;
  data: Buffer;
  /** Where it came from: a file name, or "clipboard". */
  name: string;
}

const TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};
const SUPPORTED = new Set(Object.values(TYPES));
/** The API takes images up to 5 MB once base64-encoded, and no side over 8000 px. */
const MAX_BYTES = Math.floor((5 * 1024 * 1024 * 3) / 4) - 1024;
const MAX_SIDE = 8000;

export const isImagePath = (p: string) => extname(p).toLowerCase() in TYPES;

/** Width and height from the header (PNG, GIF, JPEG); undefined when unknown. */
export function imageSize(img: PromptImage): { w: number; h: number } | undefined {
  const b = img.data;
  try {
    if (img.mediaType === "image/png" && b.length > 24) return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
    if (img.mediaType === "image/gif" && b.length > 10) return { w: b.readUInt16LE(6), h: b.readUInt16LE(8) };
    if (img.mediaType === "image/jpeg") {
      let i = 2;
      while (i + 9 < b.length && b[i] === 0xff) {
        const marker = b[i + 1];
        const len = b.readUInt16BE(i + 2);
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { w: b.readUInt16BE(i + 7), h: b.readUInt16BE(i + 5) };
        i += 2 + len;
      }
    }
  } catch {}
  return undefined;
}

/** "PNG 812×430 · 96 KB" */
export function describeImage(img: PromptImage): string {
  const s = imageSize(img);
  const kb = img.data.length / 1024;
  const size = kb >= 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(kb))} KB`;
  return `${img.mediaType.split("/")[1].toUpperCase()}${s ? ` ${s.w}×${s.h}` : ""} · ${size}`;
}

/** Shrink an image the API would refuse (too many bytes or pixels) with ImageMagick, if it is installed. */
function fit(img: PromptImage): PromptImage | { error: string } {
  const s = imageSize(img);
  const tooBig = img.data.length > MAX_BYTES || (s && (s.w > MAX_SIDE || s.h > MAX_SIDE));
  if (!tooBig && SUPPORTED.has(img.mediaType)) return img;
  for (const [bin, pre] of [["magick", []], ["convert", []]] as [string, string[]][]) {
    for (const [fmt, type] of [["png", "image/png"], ["jpeg", "image/jpeg"]]) {
      const r = spawnSync(bin, [...pre, "-", "-resize", "2000x2000>", "-quality", "85", `${fmt}:-`], { input: img.data, maxBuffer: 64 << 20, timeout: 20000 });
      if (r.error) break; // not installed
      if (r.status === 0 && r.stdout.length && r.stdout.length <= MAX_BYTES) return { ...img, mediaType: type, data: r.stdout };
    }
  }
  return { error: `${img.name}: image too large (${describeImage(img)}); install ImageMagick to shrink it automatically` };
}

/** Read an image file for the prompt. */
export function readImageFile(path: string, name = path): PromptImage | { error: string } {
  const type = TYPES[extname(path).toLowerCase()];
  if (!type) return { error: `${name}: not a PNG, JPEG, GIF or WebP image` };
  try {
    if (statSync(path).size > 64 << 20) return { error: `${name}: file too large` };
    return fit({ mediaType: type, data: readFileSync(path), name });
  } catch (e) {
    return { error: `${name}: ${(e as Error).message}` };
  }
}

function run(bin: string, args: string[], env?: Record<string, string>): Buffer | null {
  const r = spawnSync(bin, args, { maxBuffer: 64 << 20, timeout: 5000, env: env ? { ...process.env, ...env } : process.env });
  return !r.error && r.status === 0 ? r.stdout : null;
}

/** A file path from a file:// URI, ~/…, or a plain path. */
function toPath(s: string): string {
  if (s.startsWith("file://")) {
    try {
      return decodeURIComponent(new URL(s).pathname);
    } catch {
      return s.slice(7);
    }
  }
  return s.startsWith("~/") ? homedir() + s.slice(1) : s;
}

/** Reads the X11 clipboard with GTK: "targets" lists its types, "get <type>" writes that type's bytes. */
const GTK_READ = `
import sys, gi
gi.require_version("Gtk", "3.0"); gi.require_version("Gdk", "3.0")
from gi.repository import Gtk, Gdk
cb = Gtk.Clipboard.get(Gdk.SELECTION_CLIPBOARD)
if sys.argv[1] == "targets":
    ok, atoms = cb.wait_for_targets()
    print("\\n".join(a.name() for a in atoms) if ok else "")
else:
    d = cb.wait_for_contents(Gdk.Atom.intern(sys.argv[2], False))
    if d is None or d.get_length() < 0:
        sys.exit(1)
    sys.stdout.buffer.write(d.get_data())
`;

interface ClipboardReader {
  types(): string[] | null;
  get(type: string): Buffer | null;
}

const lines = (b: Buffer | null) => (b ? b.toString().split("\n").map((x) => x.trim()).filter(Boolean) : null);

const READERS: Record<string, ClipboardReader> = {
  wl: { types: () => lines(run("wl-paste", ["--list-types"])), get: (t) => run("wl-paste", ["--no-newline", "--type", t]) },
  xclip: {
    types: () => lines(run("xclip", ["-selection", "clipboard", "-t", "TARGETS", "-o"])),
    get: (t) => run("xclip", ["-selection", "clipboard", "-t", t, "-o"]),
  },
  gtk: {
    types: () => lines(run("/usr/bin/python3", ["-c", GTK_READ, "targets"], { GDK_BACKEND: "x11" })),
    get: (t) => run("/usr/bin/python3", ["-c", GTK_READ, "get", t], { GDK_BACKEND: "x11" }),
  },
};

/**
 * The image on the system clipboard: a screenshot or a copied image, or an image file copied in the file manager.
 * Uses wl-paste (Wayland), xclip or GTK (X11) or pngpaste (macOS). On GNOME's Wayland the X11 ways come first:
 * wl-paste there needs focus, which it takes by flashing a window.
 */
export function readClipboardImage(): PromptImage | { error: string } {
  let types: string[] | null = null;
  let get: (type: string) => Buffer | null = () => null;
  const wayland = !!process.env.WAYLAND_DISPLAY;
  const gnome = wayland && !!process.env.DISPLAY && /gnome/i.test(process.env.XDG_CURRENT_DESKTOP ?? "");
  const order = gnome ? ["xclip", "gtk", "wl"] : [...(wayland ? ["wl"] : []), ...(process.env.DISPLAY ? ["xclip"] : [])];
  for (const name of order) {
    const r = READERS[name];
    const t = r.types();
    if (t) {
      types = t;
      get = r.get;
      break;
    }
  }
  if (!types && process.platform === "darwin") {
    const png = run("pngpaste", ["-"]);
    if (png?.length) return fit({ mediaType: "image/png", data: png, name: "clipboard" });
    return { error: "no image in the clipboard (macOS needs pngpaste: brew install pngpaste)" };
  }
  if (!types) {
    const tool = wayland ? "wl-clipboard" : "xclip";
    return { error: `can't read the clipboard: install ${tool} (sudo apt install ${tool})` };
  }

  const imageType = ["image/png", "image/jpeg", "image/webp", "image/gif"].find((t) => types!.includes(t)) ?? types.find((t) => t.startsWith("image/"));
  if (imageType) {
    const data = get(imageType);
    if (data?.length) return fit({ mediaType: imageType, data, name: "clipboard" });
  }
  // an image file copied in the file manager
  if (types.includes("text/uri-list")) {
    const uris = get("text/uri-list")?.toString().split(/\r?\n/).filter((l) => l && !l.startsWith("#")) ?? [];
    const file = uris.map(toPath).find((p) => isImagePath(p) && existsSync(p));
    if (file) return readImageFile(file);
  }
  return { error: "no image in the clipboard · take a screenshot to the clipboard (Shift+PrtSc, then pick an area) or copy an image" };
}

/**
 * Images, when pasted text is nothing but paths of image files: what a terminal pastes when files are dropped on it
 * ('/home/me/shot.png' or /home/me/my\ shot.png), or a copied file:// URI. null when the text is anything else.
 */
export function imagesFromPaste(text: string, cwd: string): (PromptImage | { error: string })[] | null {
  const t = text.trim();
  if (!t || t.length > 4000) return null;
  const tokens: string[] = [];
  for (const m of t.matchAll(/'([^']*)'|"([^"]*)"|((?:\\.|\S)+)/g)) tokens.push(m[1] ?? m[2] ?? m[3].replace(/\\(.)/g, "$1"));
  const paths = tokens.map((x) => resolve(cwd, toPath(x)));
  if (!paths.length || !paths.every((p) => isImagePath(p) && existsSync(p))) return null;
  return paths.map((p) => readImageFile(p, p.startsWith(cwd + "/") ? p.slice(cwd.length + 1) : p));
}

/** Message content for the Claude Agent SDK: the images first, then the text. */
export function userContent(text: string, images: PromptImage[]) {
  if (!images.length) return text;
  return [
    ...images.map((img) => ({ type: "image" as const, source: { type: "base64" as const, media_type: img.mediaType, data: img.data.toString("base64") } })),
    { type: "text" as const, text },
  ];
}

/** Write the images to temporary files (codex takes image files with -i). */
export function imageFiles(images: PromptImage[]): string[] {
  if (!images.length) return [];
  const dir = mkdtempSync(join(tmpdir(), "mycode-img-"));
  return images.map((img, i) => {
    const file = join(dir, `image-${i + 1}.${img.mediaType.split("/")[1].replace("jpeg", "jpg")}`);
    writeFileSync(file, img.data);
    return file;
  });
}
