"""Take real PNG screenshots of mycode for README.md, saved to docs/screenshots/.

mycode runs in a pseudo-terminal against a throwaway HOME and demo repo, so it never touches your saved tabs or
account and makes no API calls. Every byte it writes is recorded. For each screenshot the recording so far is played
back into xterm.js (the terminal emulator inside VS Code) in headless Chromium, and that terminal is saved as a PNG.
pyte follows the same stream live, only to find text on the screen to click or drag over.

Needs: pyte, playwright (with its Chromium) and xterm.js. xterm.js is taken from node_modules/@xterm/xterm if it is
installed there, otherwise from a local VS Code install.
"""

import base64
import fcntl
import json
import os
import pty
import re
import select
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import time
from pathlib import Path

try:
    import pyte
    from playwright.sync_api import sync_playwright
except ImportError:
    sys.exit(
        "capture.py needs pyte and playwright:\n"
        "  pip3 install --user --break-system-packages pyte playwright && python3 -m playwright install chromium"
    )

ROOT = Path(__file__).resolve().parent.parent
CLI = ROOT / "dist" / "cli.js"
OUT_DIR = ROOT / "docs" / "screenshots"
COLUMNS, ROWS = 120, 32
XTERM_DIRS = [
    ROOT / "node_modules" / "@xterm" / "xterm",
    Path("/usr/share/code/resources/app/node_modules/@xterm/xterm"),
    Path("/Applications/Visual Studio Code.app/Contents/Resources/app/node_modules/@xterm/xterm"),
]

KEY_ENTER = b"\r"
KEY_ESCAPE = b"\x1b"
KEY_CTRL_N = b"\x0e"
KEY_CTRL_P = b"\x10"
KEY_CTRL_D = b"\x04"
KEY_CTRL_UP = b"\x1b[1;5A"
KEY_CTRL_DOWN = b"\x1b[1;5B"
KEY_CTRL_B = b"\x02"
KEY_SHIFT_TAB = b"\x1b[Z"
KEY_F3 = b"\x1bOR"

DEMO_FILES = {
    "README.md": "# demo-app\n\nA tiny app used for mycode screenshots.\n",
    "src/app.py": "def greet(name):\n    return f\"Hello, {name}!\"\n",
    "tests/test_app.py": "from src.app import greet\n\n\ndef test_greet():\n    assert greet(\"Ada\") == \"Hello, Ada!\"\n",
}

# The demo conversation that the "conversation" screenshot resumes. Edits match the demo repo's files.
DEMO_SESSION_ID = "5f0c2a7e-1b3d-4c8e-9a61-2d7f4e8b9c10"
APP_OLD = "def greet(name):\n    return f\"Hello, {name}!\""
APP_NEW = "def greet(name: str) -> str:\n    return f\"Hello, {name.strip()}!\""
TEST_OLD = "def test_greet():\n    assert greet(\"Ada\") == \"Hello, Ada!\""
TEST_NEW = TEST_OLD + "\n\n\ndef test_greet_strips_spaces():\n    assert greet(\"  Ada \") == \"Hello, Ada!\""

# xterm.js colors: a plain dark theme close to VS Code's.
THEME = {
    "background": "#181a1f", "foreground": "#d4d4d4", "cursor": "#d4d4d4", "selectionBackground": "#264f78",
    "black": "#1e1e1e", "red": "#f14c4c", "green": "#23d18b", "yellow": "#e5e510", "blue": "#3b8eea",
    "magenta": "#d670d6", "cyan": "#29b8db", "white": "#cccccc", "brightBlack": "#666666", "brightRed": "#f14c4c",
    "brightGreen": "#23d18b", "brightYellow": "#f5f543", "brightBlue": "#3b8eea", "brightMagenta": "#d670d6",
    "brightCyan": "#29b8db", "brightWhite": "#e5e5e5",
}
FONT = "'JetBrainsMono Nerd Font Mono', 'JetBrains Mono', 'DejaVu Sans Mono', monospace"


def git(*args, cwd):
    base = ["git", "-c", "user.name=demo", "-c", "user.email=demo@example.com", "-c", "init.defaultBranch=main"]
    subprocess.run([*base, *args], cwd=cwd, check=True)


def make_demo_home():
    """Create a temporary HOME holding a committed demo git repo; return (home, repo)."""
    home = Path(tempfile.mkdtemp(prefix="mycode-capture-"))
    repo = home / "demo-app"
    for name, text in DEMO_FILES.items():
        path = repo / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
    git("init", "-q", cwd=repo)
    git("add", ".", cwd=repo)
    git("commit", "-qm", "init", cwd=repo)
    return home, repo


def write_demo_session(home, repo):
    """Save a short finished conversation where the Claude Agent SDK looks for it, and make its edits in the repo."""
    folder = home / ".claude" / "projects" / re.sub(r"[^A-Za-z0-9]", "-", str(repo))  # how Claude Code names project folders
    folder.mkdir(parents=True, exist_ok=True)
    rows = []

    def add(role, content):
        uid = f"00000000-0000-4000-8000-{len(rows):012d}"
        message = (
            {"role": "user", "content": content}
            if role == "user"
            else {"id": f"msg_{len(rows)}", "type": "message", "role": "assistant", "model": "claude-opus-5-5",
                  "content": content, "stop_reason": "end_turn", "usage": {"input_tokens": 0, "output_tokens": 0}}
        )
        rows.append({"type": role, "uuid": uid, "parentUuid": rows[-1]["uuid"] if rows else None,
                     "sessionId": DEMO_SESSION_ID, "cwd": str(repo), "isSidechain": False, "userType": "external",
                     "gitBranch": "main", "timestamp": "2026-12-15T09:00:00.000Z", "message": message})

    def edit(n, file, old, new):
        return {"type": "tool_use", "id": f"toolu_{n}", "name": "Edit",
                "input": {"file_path": str(repo / file), "old_string": old, "new_string": new}}

    add("user", "greet() keeps the spaces around a name. Fix it and add a test.")
    add("assistant", [{"type": "text", "text": "The name goes into the f-string as it is. I'll strip it first:"},
                      edit(1, "src/app.py", APP_OLD, APP_NEW)])
    add("user", [{"type": "tool_result", "tool_use_id": "toolu_1", "content": "ok"}])
    add("assistant", [edit(2, "tests/test_app.py", TEST_OLD, TEST_NEW)])
    add("user", [{"type": "tool_result", "tool_use_id": "toolu_2", "content": "ok"}])
    add("assistant", [{"type": "text", "text":
        "Done. `greet` now strips the name, so:\n\n```python\n>>> greet(\"  Ada \")\n'Hello, Ada!'\n```\n\n"
        "Run `pytest` to check both tests."}])
    rows.append({"type": "ai-title", "aiTitle": "Strip spaces in greet()", "sessionId": DEMO_SESSION_ID})  # Claude Code's own title
    (folder / f"{DEMO_SESSION_ID}.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows))

    for file, old, new in (("src/app.py", APP_OLD, APP_NEW), ("tests/test_app.py", TEST_OLD, TEST_NEW)):
        path = repo / file
        path.write_text(path.read_text().replace(old, new))


def path_without_codex():
    """PATH minus folders that hold a codex binary, so the agent picker is the same on every machine."""
    dirs = os.environ.get("PATH", "").split(os.pathsep)
    return os.pathsep.join(d for d in dirs if not (Path(d) / "codex").exists())


class Terminal:
    """mycode running in a pseudo-terminal. Records everything it prints; pyte keeps a live copy of the screen."""

    def __init__(self, home, repo, *args):
        self.screen = pyte.Screen(COLUMNS, ROWS)
        self.stream = pyte.ByteStream(self.screen)
        self.recording = bytearray()
        self.pid, self.fd = pty.fork()
        if self.pid == 0:
            os.chdir(repo)
            env = {
                "HOME": str(home),
                "PATH": path_without_codex(),
                "TERM": "xterm-256color",
                "COLORTERM": "truecolor",
                "LANG": "C.UTF-8",
                "MYCODE_HOME": str(home / ".mycode"),
            }
            os.execvpe("node", ["node", str(CLI), "--fresh", *args], env)
        fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLUMNS, 0, 0))
        self.wait(2.5)

    def wait(self, seconds):
        """Record everything mycode prints for the given time."""
        deadline = time.time() + seconds
        while time.time() < deadline:
            ready, _, _ = select.select([self.fd], [], [], 0.05)
            if ready:
                try:
                    data = os.read(self.fd, 65536)
                except OSError:
                    return
                self.recording.extend(data)
                self.stream.feed(data)

    def send(self, keys, seconds=0.6):
        self.wait(0.05)
        os.write(self.fd, keys)
        self.wait(seconds)

    def type(self, text, seconds=0.6):
        self.send(text.encode(), seconds)

    def command(self, text):
        """Type a slash command, close the completion popup, then run it."""
        self.type(text, 0.4)
        self.send(KEY_ESCAPE, 0.4)
        self.send(KEY_ENTER, 0.8)

    def find(self, text):
        """(x, y) of the first place `text` is on the screen."""
        for y, line in enumerate(self.screen.display):
            x = line.find(text)
            if x >= 0:
                return x, y
        raise LookupError(f"{text!r} is not on the screen")

    def drag(self, start, end, seconds=0.8):
        """Left-button drag from one cell to another (SGR mouse reports), then release."""
        (x1, y1), (x2, y2) = start, end
        report = lambda b, x, y, kind="M": f"\x1b[<{b};{x + 1};{y + 1}{kind}".encode()
        self.send(report(0, x1, y1) + report(32, (x1 + x2) // 2, (y1 + y2) // 2) + report(32, x2, y2), 0.3)
        self.send(report(0, x2, y2, "m"), seconds)

    def shot(self):
        """Everything printed so far: played back into a terminal it gives the screen as it is now."""
        return bytes(self.recording)

    def close(self):
        self.send(KEY_CTRL_D, 0.5)
        try:
            os.kill(self.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        os.waitpid(self.pid, 0)


def capture_all():
    """Run every scene and return {name: recording}."""
    home, repo = make_demo_home()
    shots = {}
    try:
        term = Terminal(home, repo)
        try:
            shots["01-start"] = term.shot()

            term.send(KEY_CTRL_N, 0.8)
            shots["02-new-session"] = term.shot()
            term.send(KEY_ENTER, 1.5)
            term.command("/rename write tests")

            term.send(KEY_CTRL_P, 0.8)
            shots["04-palette"] = term.shot()
            term.send(KEY_ESCAPE, 0.5)

            term.type("?", 0.8)
            shots["05-help"] = term.shot()
            term.send(KEY_ESCAPE, 0.5)

            term.send(KEY_SHIFT_TAB, 0.4)
            term.send(KEY_SHIFT_TAB, 0.8)
            shots["06-auto-mode"] = term.shot()
            term.send(KEY_SHIFT_TAB, 0.4)
            term.send(KEY_SHIFT_TAB, 0.6)

            term.send(KEY_CTRL_N, 0.8)
            term.send(KEY_ENTER, 1.5)
            term.command("/rename review api")
            term.send(KEY_CTRL_UP, 0.5)
            term.send(KEY_CTRL_UP, 0.5)
            term.command("/rename fix login bug")
            term.send(KEY_CTRL_B, 0.4)  # without the sidebar the panes fit two across
            term.send(KEY_F3, 1.0)
            term.type("find why login fails for emails with a plus sign", 0.5)
            term.send(KEY_CTRL_DOWN, 0.6)
            term.type("add tests for greet()", 1.0)
            shots["07-split-view"] = term.shot()
        finally:
            term.close()

        write_demo_session(home, repo)
        term = Terminal(home, repo, "-r", DEMO_SESSION_ID)
        try:
            term.wait(1.5)
            shots["03-conversation"] = term.shot()

            start = term.find("The name goes")
            _, y = term.find("to check both tests")
            line = term.screen.display[y]
            term.drag(start, (line.find("tests.") + len("tests.") - 1, y))
            shots["08-select"] = term.shot()
            term.send(KEY_ESCAPE, 4.5)  # let the "copied" notice run out

            term.command("/diff")
            term.wait(0.8)
            shots["09-diff"] = term.shot()
            term.send(KEY_ESCAPE, 0.4)
        finally:
            term.close()
    finally:
        shutil.rmtree(home, ignore_errors=True)
    return dict(sorted(shots.items()))


PAGE = """<!doctype html>
<html><head><meta charset="utf-8"><link rel="stylesheet" href="xterm.css">
<style>
  html, body { margin: 0; background: #0d0e11; }
  #frame { display: inline-block; padding: 14px 16px; background: BG; border-radius: 10px; }
</style></head>
<body><div id="frame"><div id="term"></div></div>
<script src="xterm.js"></script>
<script>
  window.term = new Terminal({ cols: COLS, rows: ROWS, fontFamily: FONT, fontSize: 14, lineHeight: 1.15,
    theme: THEME, cursorBlink: false, allowProposedApi: true, scrollback: 0 });
  term.open(document.getElementById("term"));
  window.play = (b64) => new Promise((done) => {
    const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
    term.reset();
    term.write(bytes, done);
  });
</script></body></html>"""


def find_xterm():
    for d in XTERM_DIRS:
        if (d / "lib" / "xterm.js").exists() and (d / "css" / "xterm.css").exists():
            return d
    sys.exit("xterm.js not found: npm i --no-save @xterm/xterm (or install VS Code)")


def save_pngs(shots):
    """Play each recording into xterm.js in headless Chromium and save the terminal as a PNG."""
    xterm = find_xterm()
    page_dir = Path(tempfile.mkdtemp(prefix="mycode-xterm-"))
    try:
        shutil.copy(xterm / "lib" / "xterm.js", page_dir / "xterm.js")
        shutil.copy(xterm / "css" / "xterm.css", page_dir / "xterm.css")
        html = (PAGE.replace("BG", THEME["background"]).replace("COLS", str(COLUMNS)).replace("ROWS", str(ROWS))
                .replace("FONT", json.dumps(FONT)).replace("THEME", json.dumps(THEME)))
        (page_dir / "index.html").write_text(html)
        with sync_playwright() as p:
            browser = p.chromium.launch()
            page = browser.new_page(device_scale_factor=2, viewport={"width": 1400, "height": 900})
            page.goto((page_dir / "index.html").as_uri())
            page.evaluate("document.fonts.ready")
            for name, recording in shots.items():
                page.evaluate("(b) => play(b)", base64.b64encode(recording).decode())
                page.wait_for_timeout(150)
                path = OUT_DIR / f"{name}.png"
                page.locator("#frame").screenshot(path=str(path))
                print(f"wrote {path.relative_to(ROOT)}")
            browser.close()
    finally:
        shutil.rmtree(page_dir, ignore_errors=True)


def main():
    if not CLI.exists():
        sys.exit("dist/cli.js not found: run `npm run build` first")
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    save_pngs(capture_all())


if __name__ == "__main__":
    main()
