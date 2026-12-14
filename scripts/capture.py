"""Drive mycode in a virtual terminal, save text screenshots to docs/captures/ and refresh them in README.md.

Runs against a throwaway HOME and demo repo, so it never touches your saved tabs or account and makes no API calls.
"""

import fcntl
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
except ImportError:
    sys.exit("capture.py needs pyte: pip3 install --user --break-system-packages pyte")

ROOT = Path(__file__).resolve().parent.parent
CLI = ROOT / "dist" / "cli.js"
OUT_DIR = ROOT / "docs" / "captures"
README = ROOT / "README.md"
README_BLOCK = re.compile(r"(<!-- capture:(?P<name>[\w-]+) -->\n).*?(\n<!-- /capture -->)", re.S)
COLUMNS, ROWS = 120, 32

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


def make_demo_home():
    """Create a temporary HOME holding a committed demo git repo; return (home, repo)."""
    home = Path(tempfile.mkdtemp(prefix="mycode-capture-"))
    repo = home / "demo-app"
    for name, text in DEMO_FILES.items():
        path = repo / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
    git = ["git", "-c", "user.name=demo", "-c", "user.email=demo@example.com", "-c", "init.defaultBranch=main"]
    subprocess.run([*git, "init", "-q"], cwd=repo, check=True)
    subprocess.run([*git, "add", "."], cwd=repo, check=True)
    subprocess.run([*git, "commit", "-q", "-m", "init"], cwd=repo, check=True)
    return home, repo


def path_without_codex():
    """PATH minus folders that hold a codex binary, so the agent picker is the same on every machine."""
    dirs = os.environ.get("PATH", "").split(os.pathsep)
    return os.pathsep.join(d for d in dirs if not (Path(d) / "codex").exists())


class Terminal:
    """mycode running in a pseudo-terminal, rendered by pyte."""

    def __init__(self, home, repo):
        self.screen = pyte.Screen(COLUMNS, ROWS)
        self.stream = pyte.ByteStream(self.screen)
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
            os.execvpe("node", ["node", str(CLI), "--fresh"], env)
        fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLUMNS, 0, 0))
        self.wait(2.5)

    def wait(self, seconds):
        """Feed everything mycode prints for the given time into the screen."""
        deadline = time.time() + seconds
        while time.time() < deadline:
            ready, _, _ = select.select([self.fd], [], [], 0.05)
            if ready:
                try:
                    self.stream.feed(os.read(self.fd, 65536))
                except OSError:
                    return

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

    def text(self):
        return "\n".join(line.rstrip() for line in self.screen.display).rstrip() + "\n"

    def close(self):
        self.send(KEY_CTRL_D, 0.5)
        try:
            os.kill(self.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        os.waitpid(self.pid, 0)


def render_answer():
    """An answer with a code block, and an edit diff, as mycode draws them (plain text)."""
    script = """
    const { MarkdownStream } = await import(process.argv[1]);
    const { renderDiff, setRenderWidth } = await import(process.argv[2]);
    setRenderWidth(76);
    const md = new MarkdownStream((l) => console.log("  " + l), { copyHint: "click to copy" });
    md.push("Here is the fix:\\n\\n```python\\ndef greet(name: str) -> str:\\n    return f\\"Hello, {name.strip()}!\\"\\n```\\n");
    md.flush();
    console.log("");
    console.log("⏺ Update(src/app.py)");
    for (const l of renderDiff('def greet(name):\\n    return f"Hello, {name}!"', 'def greet(name: str) -> str:\\n    return f"Hello, {name.strip()}!"')) console.log("    " + l);
    console.log("  ⎿  Updated");
    """
    result = subprocess.run(
        ["node", "--input-type=module", "-e", script, str(ROOT / "dist" / "markdown.js"), str(ROOT / "dist" / "ui.js")],
        capture_output=True, text=True, check=True,
    )
    return result.stdout


def capture_all():
    """Run every scene and return {name: screen text}."""
    home, repo = make_demo_home()
    shots = {}
    term = Terminal(home, repo)
    try:
        shots["01-start"] = term.text()

        term.send(KEY_CTRL_N, 0.8)
        shots["02-new-session"] = term.text()
        term.send(KEY_ENTER, 1.5)
        term.command("/rename write tests")

        term.send(KEY_CTRL_P, 0.8)
        shots["03-palette"] = term.text()
        term.send(KEY_ESCAPE, 0.5)

        term.type("?", 0.8)
        shots["04-help"] = term.text()
        term.send(KEY_ESCAPE, 0.5)

        term.send(KEY_SHIFT_TAB, 0.4)
        term.send(KEY_SHIFT_TAB, 0.8)
        shots["05-auto-mode"] = term.text()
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
        shots["06-split-view"] = term.text()
    finally:
        term.close()
        shutil.rmtree(home, ignore_errors=True)
    shots["07-answer"] = render_answer()
    return shots


def update_readme(shots):
    """Replace each <!-- capture:NAME --> block in README.md with the new screen; return how many changed."""
    original = README.read_text()

    def fill(match):
        text = shots.get(match["name"])
        if text is None:
            return match[0]
        return f"{match[1]}```text\n{text.rstrip()}\n```{match[3]}"

    updated = README_BLOCK.sub(fill, original)
    README.write_text(updated)
    return sum(1 for _ in README_BLOCK.finditer(original)) if updated != original else 0


def main():
    if not CLI.exists():
        sys.exit("dist/cli.js not found: run `npm run build` first")
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    shots = capture_all()
    for name, text in shots.items():
        path = OUT_DIR / f"{name}.txt"
        path.write_text(text)
        print(f"wrote {path.relative_to(ROOT)}")
    if update_readme(shots):
        print("refreshed the captures in README.md")


if __name__ == "__main__":
    main()
