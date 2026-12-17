// Claude backend: one long-lived Agent SDK query per tab, fed by an input queue.

import {
  getSessionInfo,
  getSessionMessages,
  query,
  type Options,
  type PermissionMode,
  type PermissionResult,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { claudeCodeChromeDefault, type Config } from "../config.js";
import { customTools } from "../tools.js";
import { Checkpoints } from "../checkpoints.js";
import { describeTool, fmtTokens, renderDiff, stripAnsi } from "../ui.js";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Agent, AgentCommand, AgentHost, AgentTitles, McpServer, ModeInfo, Todo } from "./types.js";
import { userContent, type PromptImage } from "../images.js";

// Pre-approving read-only tools in allowedTools is intentional; hide the SDK's note about it.
process.removeAllListeners("warning");
process.on("warning", (w: Error & { code?: string }) => {
  if (w.code !== "CLAUDE_SDK_CAN_USE_TOOL_SHADOWED") console.error(`${w.name}: ${w.message}`);
});

/** Rule appended to every system prompt: edits go to the working tree with file tools, commits only on request. */
const COMMIT_RULE =
  "Edit files in place in the working tree. Never run `git commit` or `git push` (or anything that creates commits, " +
  "such as `git merge` or `git rebase`) unless the user's latest message explicitly asks you to commit or push. " +
  "Change files with the Edit and Write tools rather than shell commands (sed, heredocs, inline scripts), so the user " +
  "sees each change as a diff; use the shell for edits only when a tool can't do it, e.g. a mechanical change across many files.";

/** Last known slash commands per folder, so completion offers them before a session has started. */
const COMMANDS_FILE = join(process.env.MYCODE_HOME || join(homedir(), ".mycode"), "commands.json");
let commandCache: Record<string, AgentCommand[]> | undefined;

function loadCommandCache(): Record<string, AgentCommand[]> {
  if (!commandCache) {
    try {
      commandCache = JSON.parse(readFileSync(COMMANDS_FILE, "utf8"));
    } catch {
      commandCache = {};
    }
  }
  return commandCache!;
}

/** Commands seen in `cwd`, or else the most recently saved list from any folder (the built-in ones match). */
function cachedCommands(cwd: string): AgentCommand[] {
  const all = loadCommandCache();
  return all[cwd] ?? Object.values(all).at(-1) ?? [];
}

function saveCommands(cwd: string, cmds: AgentCommand[]) {
  const all = loadCommandCache();
  delete all[cwd]; // re-insert so this folder becomes the most recent
  all[cwd] = cmds;
  try {
    mkdirSync(join(COMMANDS_FILE, ".."), { recursive: true });
    writeFileSync(COMMANDS_FILE, JSON.stringify(all));
  } catch {}
}

/** Shell commands that create commits or push them. */
const COMMIT_CMD = /\bgit\b[^\n;&|]*?\s(commit|push|merge|rebase|cherry-pick|am|revert)\b/;

const MODES: ModeInfo[] = [
  { id: "default", label: "ask before edits", hint: "ask before edits and commands" },
  { id: "acceptEdits", label: "⏵⏵ accept edits", hint: "auto-approve file edits" },
  { id: "auto", label: "⏵⏵ auto mode", hint: "a classifier approves safe actions and asks you about the rest" },
  { id: "plan", label: "⏸ plan mode", hint: "read-only: plan first, then ask" },
  { id: "bypassPermissions", label: "⚠ bypass permissions", hint: "approve everything (careful)" },
];

export class ClaudeAgent implements Agent {
  readonly kind = "claude" as const;
  readonly displayName = "Claude";
  readonly modes = MODES;
  readonly cycle = ["default", "acceptEdits", "auto", "plan"];
  mode: string;
  model?: string;
  sessionId?: string;

  private q: Query | null = null;
  private queue: SDKUserMessage[] = [];
  private wake: (() => void) | null = null;
  private closed = false;
  private abort = new AbortController();
  private allowAlways = new Set<string>();
  private streamedText = false;
  private blockTypes = new Map<number, string>();
  private outDone = 0;
  private msgOut = 0;
  private lastCost = 0;
  /** Size of the context window, learned from getContextUsage (for live updates mid-turn). */
  private ctxMax = 0;
  private sdkCommands: AgentCommand[];
  private startedAt = 0;
  private checkpoints: Checkpoints;
  /** Whether the user's latest message asked to commit or push. */
  private commitAsked = false;

  constructor(
    private host: AgentHost,
    private config: Config,
    opts: { resume?: string; model?: string; mode?: string } = {},
  ) {
    this.mode = opts.mode ?? config.permissionMode;
    this.model = opts.model ?? config.model;
    this.sessionId = opts.resume;
    this.checkpoints = new Checkpoints(host.cwd);
    this.checkpoints.onBashChanges = (id, files) => this.host.toolFiles?.(id, files);
    this.sdkCommands = cachedCommands(host.cwd);
  }

  /** Load the visible history of a resumed session into the tab. */
  async loadHistory() {
    if (!this.sessionId) return;
    try {
      const msgs = await getSessionMessages(this.sessionId, { dir: this.host.cwd, limit: 400 });
      for (const m of msgs) {
        if (m.parent_tool_use_id) continue;
        const content = (m.message as any)?.content;
        if (m.type === "user") {
          const text = typeof content === "string" ? content : Array.isArray(content) ? content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n") : "";
          if (text && !text.startsWith("<")) this.host.userEcho(text);
        } else if (m.type === "assistant" && Array.isArray(content)) {
          for (const b of content) {
            if (b.type === "text" && b.text) this.host.assistantText(b.text);
            else if (b.type === "tool_use") {
              this.host.toolStart(b.id, b.name, b.input ?? {}, false);
              this.host.toolResult(b.id, undefined, false);
            }
          }
        }
      }
      this.host.notice(`resumed session ${this.sessionId}`, "info");
    } catch {
      this.host.notice(`resuming session ${this.sessionId} (history not shown)`, "info");
    }
  }

  private options(): Options {
    const c = this.config;
    // Claude Code turns Chrome on by itself only in its own interactive UI; an SDK session needs the flag
    const chrome = c.chrome ?? claudeCodeChromeDefault();
    return {
      ...(chrome ? { extraArgs: { chrome: null } } : {}),
      cwd: this.host.cwd,
      abortController: this.abort,
      model: this.model,
      permissionMode: this.mode as PermissionMode,
      allowDangerouslySkipPermissions: true,
      systemPrompt: c.systemPrompt
        ? `${c.systemPrompt}\n\n${COMMIT_RULE}`
        : { type: "preset", preset: "claude_code", append: [c.appendSystemPrompt, COMMIT_RULE].filter(Boolean).join("\n\n") },
      settingSources: c.loadProjectSettings ? ["user", "project", "local"] : [],
      allowedTools: c.allowedTools,
      disallowedTools: c.disallowedTools,
      mcpServers: { mycode: customTools(this.host.cwd) },
      canUseTool: (name, input, o) => this.canUseTool(name, input, o),
      hooks: this.hooks(),
      includePartialMessages: true,
      maxTurns: c.maxTurns,
      maxBudgetUsd: c.maxBudgetUsd,
      resume: this.sessionId,
    };
  }

  /** Checkpoint hooks, plus a guard that refuses commits the user did not ask for. */
  private hooks(): Options["hooks"] {
    const h = this.checkpoints.hooks();
    const guard = {
      matcher: "Bash",
      hooks: [
        async (input: any) => {
          const cmd = String(input?.tool_input?.command ?? "");
          if (this.commitAsked || !COMMIT_CMD.test(cmd)) return {};
          return {
            hookSpecificOutput: {
              hookEventName: "PreToolUse" as const,
              permissionDecision: "deny" as const,
              permissionDecisionReason:
                "The user has not asked to commit. Leave the changes uncommitted in the working tree; the user commits when they say so.",
            },
          };
        },
      ],
    };
    return { ...h, PreToolUse: [guard, ...(h.PreToolUse ?? [])] };
  }

  private start() {
    this.startedAt = Date.now();
    this.q = query({ prompt: this.input(), options: this.options() });
    this.q.supportedCommands().then((cmds) => this.setCommands(cmds)).catch(() => {});
    this.pump();
  }

  private async *input(): AsyncGenerator<SDKUserMessage> {
    while (!this.closed) {
      const next = this.queue.shift();
      if (next) yield next;
      else await new Promise<void>((r) => (this.wake = r));
    }
  }

  private async pump() {
    try {
      for await (const msg of this.q!) this.handle(msg);
    } catch (e) {
      if (!this.abort.signal.aborted) this.host.turnEnd({ ok: false, error: (e as Error).message });
    }
  }

  send(text: string, images: PromptImage[] = []) {
    // Only the user's own words count, not attached files or shell output (e.g. `git log`).
    const own = text.replace(/<(shell|file|directory)\b[^>]*>[\s\S]*?<\/\1>/g, "").replace(/\(Note: [\s\S]*?\)/g, "");
    this.commitAsked = /\b(commit|push)\b/i.test(own);
    this.outDone = 0;
    this.msgOut = 0;
    this.checkpoints.beginTurn(text.replace(/\s+/g, " ").slice(0, 50));
    if (!this.q) this.start();
    this.queue.push({ type: "user", message: { role: "user", content: userContent(text, images) }, parent_tool_use_id: null } as SDKUserMessage);
    this.wake?.();
    this.wake = null;
  }

  interrupt() {
    this.q?.interrupt().catch(() => {});
  }

  close() {
    this.closed = true;
    this.wake?.();
    this.abort.abort();
    try {
      this.q?.close();
    } catch {}
  }

  async setMode(mode: string) {
    if (this.q) await this.q.setPermissionMode(mode as PermissionMode);
    this.mode = mode;
  }

  async setModel(model: string) {
    if (this.q) await this.q.setModel(model);
    this.model = model;
  }

  private ensure() {
    if (!this.q) this.start();
    return this.q!;
  }

  /** MCP servers as Claude Code sees them. Starts the session if needed (no message is sent) and waits for servers still connecting. */
  async mcpServers(): Promise<McpServer[]> {
    const q = this.ensure();
    // claude.ai connectors are listed a couple of seconds after the session starts
    const settle = this.startedAt + 3000 - Date.now();
    if (settle > 0) await new Promise((r) => setTimeout(r, settle));
    let st = await q.mcpServerStatus();
    for (let i = 0; i < 8 && st.some((s) => s.status === "pending"); i++) {
      await new Promise((r) => setTimeout(r, 1000));
      st = await q.mcpServerStatus();
    }
    return st.map((s) => ({ name: s.name, status: s.status, error: s.error, scope: s.scope ?? s.source, tools: s.tools?.length }));
  }

  mcpReconnect(name: string) {
    return this.ensure().reconnectMcpServer(name);
  }

  mcpSetEnabled(name: string, enabled: boolean) {
    return this.ensure().toggleMcpServer(name, enabled);
  }

  async listModels() {
    const models = await this.ensure().supportedModels().catch(() => []);
    return models.map((m) => ({ value: m.value, label: m.displayName, hint: m.description }));
  }

  async contextPercent() {
    if (!this.q) return null;
    try {
      const u: any = await Promise.race([this.q.getContextUsage({ detail: "summary" }), new Promise((_, r) => setTimeout(r, 5000))]);
      if (u?.maxTokens) this.ctxMax = u.maxTokens;
      return u?.percentage ?? null;
    } catch {
      return null;
    }
  }

  async contextDetail() {
    const u: any = await this.ensure().getContextUsage();
    const rows = [`${Math.round(u.percentage)}% used · ${fmtTokens(u.totalTokens)} / ${fmtTokens(u.maxTokens)} · ${u.model}`, ""];
    for (const cat of u.categories ?? []) {
      if (!cat.tokens || cat.kind === "free") continue;
      rows.push(`${cat.name.padEnd(26)} ${fmtTokens(cat.tokens).padStart(7)}  ${((cat.tokens / u.maxTokens) * 100).toFixed(1)}%`);
    }
    return rows;
  }

  commands() {
    return this.sdkCommands;
  }

  /** Take a new command list, keeping descriptions already known for names that come without one. */
  private setCommands(cmds: { name: string; description?: string }[]) {
    const known = new Map(this.sdkCommands.map((x) => [x.name, x.description]));
    this.sdkCommands = cmds.map((x) => ({ name: x.name, description: x.description || known.get(x.name) }));
    saveCommands(this.host.cwd, this.sdkCommands);
  }

  undo() {
    return this.checkpoints.undo();
  }

  /**
   * Claude Code titles every session itself and keeps the title current as the conversation goes on. The SDK reports
   * it as customTitle (a rename made in Claude Code wins over it), and summary falls back to the first prompt.
   */
  async titles(): Promise<AgentTitles | undefined> {
    if (!this.sessionId) return;
    const info = await getSessionInfo(this.sessionId, { dir: this.host.cwd }).catch(() => undefined);
    if (!info) return;
    const norm = (s?: string) => (s ?? "").replace(/\s+/g, " ").trim();
    return { title: norm(info.customTitle) || undefined, firstPrompt: norm(info.firstPrompt) || undefined };
  }

  changes() {
    return this.checkpoints.changes();
  }

  originalOf(absPath: string) {
    return this.checkpoints.originalOf(absPath);
  }

  // ─── Permissions ──────────────────────────────────────────────────────────

  private async canUseTool(name: string, input: Record<string, unknown>, opts: { suggestions?: any[] }): Promise<PermissionResult> {
    if (name === "AskUserQuestion" && Array.isArray(input.questions)) {
      const answers: Record<string, string> = {};
      for (const q of input.questions as any[]) {
        const opts: any[] = q.options ?? [];
        const a = await this.host.ask({
          title: q.question,
          options: opts.map((o) => ({ label: o.label, hint: o.description })),
          multi: !!q.multiSelect,
          textLabel: "Other (type your answer)",
        });
        answers[q.question] =
          a.index === -1 ? a.text : a.indices?.length ? a.indices.map((i) => opts[i].label).join(", ") : opts[a.index].label;
      }
      return { behavior: "allow", updatedInput: { ...input, answers } };
    }

    if (name === "ExitPlanMode") {
      this.host.plan(String(input.plan ?? ""));
      const a = await this.host.ask({
        title: "Ready to start on this plan?",
        options: [
          { label: "Yes, and auto-accept edits", key: "y" },
          { label: "Yes, but ask before each edit", key: "e" },
          { label: "No, keep planning", key: "n" },
        ],
        textLabel: "Tell Claude what to change",
      });
      if (a.index === 0 || a.index === 1) {
        const mode = a.index === 0 ? "acceptEdits" : "default";
        this.mode = mode;
        this.host.setInfo({ mode });
        return { behavior: "allow", updatedInput: input, updatedPermissions: [{ type: "setMode", mode, destination: "session" }] };
      }
      return { behavior: "deny", message: a.text ? `The user wants changes to the plan: ${a.text}` : "The user wants to keep planning. Ask what to change." };
    }

    if (this.allowAlways.has(name)) return { behavior: "allow", updatedInput: input };

    const body: string[] = [];
    if (name === "Bash" && typeof input.command === "string") {
      body.push(...input.command.split("\n").slice(0, 10).map((l) => "$ " + l));
      if (typeof input.description === "string") body.push(input.description);
    } else if (name === "Edit" && typeof input.old_string === "string") {
      body.push(...renderDiff(input.old_string, String(input.new_string ?? ""), 10));
    } else if (name === "Write" && typeof input.content === "string") {
      body.push(...renderDiff("", input.content.replace(/\n$/, "").split("\n").slice(0, 8).join("\n"), 8));
    }
    const a = await this.host.ask({
      title: `Allow ${stripAnsi(describeTool(name, input))}?`,
      body,
      options: [
        { label: "Yes", key: "y" },
        { label: `Yes, and don't ask again for ${name.replace(/^mcp__\w+__/, "")} this session`, key: "a" },
        { label: "No", key: "n" },
      ],
      textLabel: "No, and tell Claude what to do instead",
    });
    if (a.index === 1) {
      this.allowAlways.add(name);
      return { behavior: "allow", updatedInput: input, updatedPermissions: opts.suggestions };
    }
    if (a.index === 0) return { behavior: "allow", updatedInput: input };
    return { behavior: "deny", message: a.text ? `The user declined and said: ${a.text}` : "The user declined this tool call." };
  }

  // ─── SDK messages → host ──────────────────────────────────────────────────

  private handle(msg: SDKMessage) {
    const h = this.host;
    switch (msg.type) {
      case "system":
        if (msg.subtype === "init") {
          this.sessionId = msg.session_id;
          this.model = msg.model;
          this.mode = msg.permissionMode;
          this.setCommands(((msg.slash_commands ?? []) as string[]).map((name) => ({ name })));
          h.setInfo({ model: msg.model, mode: msg.permissionMode, sessionId: msg.session_id });
          // Learn the window size now so the bar can move during the first turn.
          this.contextPercent().then((p) => p != null && h.setInfo({ ctxPercent: p }));
        } else if (msg.subtype === "commands_changed") {
          this.setCommands(msg.commands);
        } else if (msg.subtype === "compact_boundary") {
          h.notice("conversation compacted", "info");
        }
        return;

      case "stream_event": {
        if (msg.parent_tool_use_id) return;
        const ev: any = msg.event;
        if (ev.type === "message_start") {
          this.streamedText = false;
          this.blockTypes.clear();
          this.outDone += this.msgOut;
          this.msgOut = 0;
        } else if (ev.type === "message_delta" && ev.usage?.output_tokens) {
          this.msgOut = ev.usage.output_tokens;
          h.setLiveTokens(this.outDone + this.msgOut);
        } else if (ev.type === "content_block_start") {
          this.blockTypes.set(ev.index, ev.content_block?.type);
        } else if (ev.type === "content_block_delta") {
          if (ev.delta?.type === "text_delta") {
            this.streamedText = true;
            h.assistantDelta(ev.delta.text);
          } else if (ev.delta?.type === "thinking_delta") h.thinkingDelta(ev.delta.thinking);
        } else if (ev.type === "content_block_stop") {
          const t = this.blockTypes.get(ev.index);
          if (t === "text") h.assistantEnd();
          else if (t === "thinking") h.thinkingEnd();
        }
        return;
      }

      case "assistant": {
        const sub = !!msg.parent_tool_use_id;
        // Each API call reports how much context it used: move the bar during the turn too.
        const u: any = (msg.message as any).usage;
        if (!sub && u && this.ctxMax) {
          const used = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0);
          if (used) h.setInfo({ ctxPercent: Math.min(100, (used / this.ctxMax) * 100) });
        }
        for (const block of msg.message.content as any[]) {
          if (block.type === "text" && !sub && !this.streamedText) h.assistantText(block.text);
          else if (block.type === "tool_use") {
            if (block.name === "TodoWrite" && Array.isArray(block.input?.todos)) h.setTodos(block.input.todos as Todo[]);
            h.toolStart(block.id, block.name, block.input ?? {}, sub);
          }
        }
        return;
      }

      case "user": {
        const content = msg.message.content;
        if (!Array.isArray(content)) return;
        for (const block of content as any[]) if (block.type === "tool_result") h.toolResult(block.tool_use_id, block.content, !!block.is_error);
        return;
      }

      case "result": {
        this.sessionId = msg.session_id;
        this.checkpoints.endTurn();
        const total = msg.total_cost_usd ?? this.lastCost;
        const u: any = msg.usage ?? {};
        const errs = "errors" in msg && Array.isArray((msg as any).errors) ? (msg as any).errors.join("; ") : "";
        h.turnEnd({
          ok: msg.subtype === "success",
          error: msg.subtype === "success" ? undefined : `${msg.subtype}${errs ? ": " + errs : ""}`,
          costUsd: total - this.lastCost,
          totalCostUsd: total,
          inputTokens: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
          outputTokens: u.output_tokens ?? 0,
        });
        this.lastCost = total;
        return;
      }
    }
  }
}
