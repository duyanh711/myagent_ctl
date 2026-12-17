// Codex backend: each turn runs `codex exec --json` (resuming the same thread) and
// maps its JSONL events onto the tab. Codex has no per-tool approvals in exec mode,
// so its "modes" are sandbox levels.

import { spawn, type ChildProcess } from "node:child_process";
import type { Agent, AgentHost, ModeInfo, AgentCommand } from "./types.js";
import { imageFiles, type PromptImage } from "../images.js";

const MODES: ModeInfo[] = [
  { id: "read-only", label: "⏸ read-only", hint: "Codex can read and plan, not change files" },
  { id: "workspace-write", label: "⏵⏵ workspace write", hint: "edit files and run commands inside this folder" },
  { id: "danger-full-access", label: "⚠ full access", hint: "no sandbox (careful)" },
];

export class CodexAgent implements Agent {
  readonly kind = "codex" as const;
  readonly displayName = "Codex";
  readonly modes = MODES;
  readonly cycle = ["workspace-write", "read-only"];
  mode = "workspace-write";
  model?: string;
  sessionId?: string; // Codex thread id

  private child: ChildProcess | null = null;
  private interrupted = false;

  constructor(
    private host: AgentHost,
    opts: { resume?: string; model?: string; mode?: string } = {},
  ) {
    this.sessionId = opts.resume;
    this.model = opts.model;
    if (opts.mode && MODES.some((m) => m.id === opts.mode)) this.mode = opts.mode;
  }

  send(text: string, images: PromptImage[] = []) {
    const args = ["exec"];
    if (this.sessionId) args.push("resume", this.sessionId);
    args.push("--json", "--skip-git-repo-check", "-c", `sandbox_mode="${this.mode}"`);
    if (this.model) args.push("-m", this.model);
    for (const file of imageFiles(images)) args.push("-i", file);
    args.push("--", text);

    this.interrupted = false;
    const child = spawn("codex", args, { cwd: this.host.cwd, stdio: ["ignore", "pipe", "pipe"], env: process.env });
    this.child = child;
    let buf = "";
    let stderr = "";
    let ended = false;
    let usage: any = null;
    let failed: string | undefined;

    const end = () => {
      if (ended) return;
      ended = true;
      this.child = null;
      const err = this.interrupted ? "interrupted" : failed;
      this.host.turnEnd({
        ok: !err,
        error: err,
        inputTokens: usage?.input_tokens,
        outputTokens: usage?.output_tokens,
      });
    };

    child.stdout!.on("data", (d: Buffer) => {
      buf += d.toString();
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const lineText = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!lineText.startsWith("{")) continue;
        try {
          const ev = JSON.parse(lineText);
          if (ev.type === "turn.completed") usage = ev.usage;
          else if (ev.type === "turn.failed") failed = ev.error?.message ?? "turn failed";
          else if (ev.type === "error") failed = ev.message ?? "error";
          this.event(ev);
        } catch {}
      }
    });
    child.stderr!.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", (e) => {
      failed = e.message.includes("ENOENT") ? "codex CLI not found on PATH (npm i -g @openai/codex)" : e.message;
      end();
    });
    child.on("close", (code) => {
      if (code && !failed && !this.interrupted) {
        const tail = stderr.split("\n").filter((l) => l.trim() && !l.startsWith("Reading additional input")).slice(-3).join(" ");
        failed = `codex exited with ${code}${tail ? ": " + tail : ""}`;
      }
      end();
    });
  }

  private event(ev: any) {
    const h = this.host;
    if (ev.type === "thread.started") {
      this.sessionId = ev.thread_id;
      h.setInfo({ sessionId: ev.thread_id });
      return;
    }
    if (ev.type === "turn.completed" && ev.usage) {
      h.setLiveTokens(ev.usage.output_tokens ?? 0);
      return;
    }
    const item = ev.item;
    if (!item) return;
    const done = ev.type === "item.completed";
    switch (item.type) {
      case "agent_message":
        if (done && item.text) h.assistantText(item.text);
        break;
      case "reasoning":
        if (done && item.text) {
          h.thinkingDelta(item.text);
          h.thinkingEnd();
        }
        break;
      case "command_execution": {
        const cmd = String(item.command ?? "").replace(/^\S*sh -lc '(.*)'$/s, "$1");
        if (!done) h.toolStart(item.id, "Bash", { command: cmd }, false);
        else {
          if (ev.type === "item.completed" && !this.seen.has(item.id)) h.toolStart(item.id, "Bash", { command: cmd }, false);
          h.toolResult(item.id, item.aggregated_output ?? "", item.exit_code !== 0 && item.exit_code != null);
        }
        this.seen.add(item.id);
        break;
      }
      case "file_change": {
        const files = (item.changes ?? []).map((c: any) => `${c.kind === "add" ? "+" : c.kind === "delete" ? "-" : "~"} ${c.path}`);
        if (!this.seen.has(item.id)) h.toolStart(item.id, "Patch", { files: files.join(", ") }, false);
        this.seen.add(item.id);
        if (done) h.toolResult(item.id, files.join("\n") || "applied", item.status === "failed");
        break;
      }
      case "mcp_tool_call": {
        const name = `mcp__${item.server}__${item.tool}`;
        if (!this.seen.has(item.id)) h.toolStart(item.id, name, item.arguments ?? {}, false);
        this.seen.add(item.id);
        if (done) h.toolResult(item.id, JSON.stringify(item.result ?? item.error ?? ""), item.status === "failed");
        break;
      }
      case "web_search":
        if (!this.seen.has(item.id)) h.toolStart(item.id, "WebSearch", { query: item.query ?? "" }, false);
        this.seen.add(item.id);
        if (done) h.toolResult(item.id, "done", false);
        break;
      case "todo_list":
        h.setTodos((item.items ?? []).map((t: any) => ({ content: t.text, status: t.completed ? "completed" : "pending" })));
        break;
      case "error":
        h.notice(item.message ?? "error", "error");
        break;
    }
  }

  private seen = new Set<string>();

  interrupt() {
    if (!this.child) return;
    this.interrupted = true;
    this.child.kill("SIGINT");
    setTimeout(() => this.child?.kill("SIGKILL"), 3000);
  }

  close() {
    this.interrupt();
  }

  async setMode(mode: string) {
    this.mode = mode;
  }

  async setModel(model: string) {
    this.model = model;
  }

  async listModels() {
    // codex exec cannot list models; type any model name in the picker to use it.
    return [{ value: "", label: "Default", hint: "the model set in ~/.codex/config.toml" }];
  }

  async contextPercent() {
    return null;
  }

  async contextDetail() {
    return ["Context usage is not reported by codex exec."];
  }

  commands(): AgentCommand[] {
    return [];
  }
}
