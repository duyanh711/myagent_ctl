// /login: sign in or out by running the agents' own CLIs (`claude auth …`, `codex login`)
// in the terminal, so mycode never stores or hard-codes any credential.

import { spawnSync } from "node:child_process";
import { readSync } from "node:fs";

export interface AuthAction {
  label: string;
  hint: string;
  cmd: string;
  args: string[];
  /** Changes which account Claude uses, so running Claude sessions must reconnect. */
  claude: boolean;
}

export function authActions(codex: boolean): AuthAction[] {
  const list: AuthAction[] = [
    { label: "Claude subscription", hint: "Pro / Max / Team / Enterprise · opens claude.ai", cmd: "claude", args: ["auth", "login", "--claudeai"], claude: true },
    { label: "Anthropic Console", hint: "API usage billing · opens console.anthropic.com", cmd: "claude", args: ["auth", "login", "--console"], claude: true },
    { label: "SSO", hint: "sign in through your organization", cmd: "claude", args: ["auth", "login", "--sso"], claude: true },
    { label: "Log out of Claude", hint: "claude auth logout", cmd: "claude", args: ["auth", "logout"], claude: true },
  ];
  if (codex) {
    list.push(
      { label: "Codex: sign in", hint: "codex login · ChatGPT account or API key", cmd: "codex", args: ["login"], claude: false },
      { label: "Codex: log out", hint: "codex logout", cmd: "codex", args: ["logout"], claude: false },
    );
  }
  return list;
}

export function hasClaudeCli(): boolean {
  return !spawnSync("claude", ["--version"], { stdio: "ignore" }).error;
}

/** `claude auth status` as lines, or an error message. */
export function claudeStatus(): string[] {
  const r = spawnSync("claude", ["auth", "status", "--text"], { encoding: "utf8", timeout: 15_000 });
  if (r.error) return [`claude CLI not found: ${r.error.message}`];
  return (r.stdout + r.stderr).trim().split("\n").filter(Boolean);
}

/** An environment variable that overrides the /login account, if one is set. */
export function envOverride(): string | undefined {
  const vars = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"];
  return vars.find((v) => process.env[v]);
}

/**
 * Run an auth command with the terminal handed over to it (it prints the link,
 * opens the browser and may ask for a code). The caller leaves its own UI first.
 * Returns true on success.
 */
export function runAuth(a: AuthAction): boolean {
  // Ctrl+C here is meant for the child; don't let it kill mycode.
  const ignore = () => {};
  process.on("SIGINT", ignore);
  try {
    process.stdout.write(`\n$ ${a.cmd} ${a.args.join(" ")}\n\n`);
    const r = spawnSync(a.cmd, a.args, { stdio: "inherit" });
    const ok = !r.error && r.status === 0;
    if (!ok) {
      process.stdout.write(`\n${r.error ? r.error.message : `exited with code ${r.status ?? r.signal}`}\nPress Enter to go back to mycode… `);
      waitForEnter();
    }
    return ok;
  } finally {
    setImmediate(() => process.off("SIGINT", ignore));
  }
}

function waitForEnter() {
  const buf = Buffer.alloc(256);
  for (;;) {
    try {
      const n = readSync(0, buf, 0, buf.length, null);
      if (n <= 0 || buf.subarray(0, n).includes(10)) return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EAGAIN") return;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); // stdin is non-blocking: poll gently
    }
  }
}
