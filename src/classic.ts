// mycode classic mode: the line-based REPL (mycode --classic) and one-shot -p mode.

import { parseArgs } from "node:util";
import * as readline from "node:readline/promises";
import { writeFileSync, readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  query,
  type Options,
  type PermissionMode,
  type PermissionResult,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { SETTINGS, findSetting, loadConfig, parseSetting, saveSetting, settingText, type Config, type SettingDef } from "./config.js";
import { customTools } from "./tools.js";
import { describeImage, userContent, type PromptImage } from "./images.js";
import { Checkpoints } from "./checkpoints.js";
import { MarkdownStream, codeBlocksOf } from "./markdown.js";
import { authActions, claudeStatus, envOverride, hasClaudeCli, runAuth } from "./auth.js";
import {
  c, out, line, box, bar, describeTool, describeResult, renderDiff, renderPatch, renderTodos,
  truncate, stripAnsi, toolDot, fmtTokens, fmtSecs, padEnd, Spinner,
} from "./ui.js";
import {
  gitInfo, expandMentions, runShell, shellChild, copyToClipboard, clipboardProblem, notify,
  loadHistory, saveHistory, makeCompleter, Transcript,
} from "./extras.js";

const VERSION = "0.5.0";

// Pre-approving read-only tools in allowedTools is intentional; hide the SDK's note about it.
process.removeAllListeners("warning");
process.on("warning", (w: Error & { code?: string }) => {
  if (w.code !== "CLAUDE_SDK_CAN_USE_TOOL_SHADOWED") console.error(`${w.name}: ${w.message}`);
});
const MODES: PermissionMode[] = ["default", "acceptEdits", "plan", "bypassPermissions"];
const CYCLE: PermissionMode[] = ["default", "acceptEdits", "plan"];

// ─── Arguments ──────────────────────────────────────────────────────────────

const { values: args, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    print: { type: "string", short: "p" },
    model: { type: "string", short: "m" },
    mode: { type: "string" },
    continue: { type: "boolean", short: "c" },
    resume: { type: "string", short: "r" },
    yes: { type: "boolean", short: "y" },
    help: { type: "boolean", short: "h" },
    version: { type: "boolean", short: "v" },
    classic: { type: "boolean" },
    fresh: { type: "boolean" },
    codex: { type: "boolean" },
  },
});

if (args.help) {
  line(`${c.accent("✻")} ${c.bold("mycode")} — a custom coding agent

${c.bold("Usage")}
  mycode                       start an interactive session
  mycode "fix the tests"       start a session with a first prompt
  mycode -p "explain src/"     run one prompt, print the answer, exit
  cat log | mycode -p "why?"   piped input is added to the prompt

${c.bold("Options")}
  -p, --print <prompt>   non-interactive mode
  -m, --model <model>    model alias or ID (sonnet, opus, claude-opus-5-5…)
      --mode <mode>      ${MODES.join(" | ")}
  -c, --continue         continue the most recent session in this folder
  -r, --resume <id>      resume a session by ID
  -y, --yes              approve every tool call (bypassPermissions)
  -h, --help             show this help
  -v, --version          show version

${c.bold("Config")}  ~/.mycode/config.json, then ./.mycode.json`);
  process.exit(0);
}
if (args.version) {
  line(VERSION);
  process.exit(0);
}

const cwd = process.cwd();
const config: Config = loadConfig(cwd);
if (args.model) config.model = args.model;
if (args.mode) {
  if (!MODES.includes(args.mode as PermissionMode)) {
    console.error(`Unknown mode "${args.mode}". Use one of: ${MODES.join(", ")}`);
    process.exit(1);
  }
  config.permissionMode = args.mode as PermissionMode;
}
if (args.yes) config.permissionMode = "bypassPermissions";

// ─── Shared state ───────────────────────────────────────────────────────────

const interactive = args.print === undefined;
const spinner = new Spinner();
const checkpoints = new Checkpoints(cwd);
checkpoints.onBashChanges = (_id, files) => renderPatch(files, 30).forEach((l) => line("    " + l));
const transcript = new Transcript();
let rl: readline.Interface | null = null;
let session: Session;
let sessionId: string | undefined = args.resume;
let totalCost = 0;
let currentMode: PermissionMode = config.permissionMode;
let currentModel = config.model ?? "default";
let showThinking = config.showThinking;
let atPrompt = false;
let sdkCommands: string[] = [];
const sessionAllow = new Set<string>(); // tools approved with "always" this session
const pendingContext: string[] = []; // shell output etc., sent with the next message
const typeAhead: string[] = []; // lines typed while Claude was busy

const home = homedir();
const shortPath = (p: string) => (p.startsWith(home) ? "~" + p.slice(home.length) : p);

const MODE_LABEL: Record<string, string> = {
  default: "",
  acceptEdits: c.magenta("⏵⏵ accept edits"),
  plan: c.blue("⏸ plan mode"),
  bypassPermissions: c.red("⚠ bypass permissions"),
};

function promptStr(): string {
  const tag = MODE_LABEL[currentMode] ?? c.yellow(currentMode);
  return `${tag ? tag + " " : ""}${c.bold(c.accent("›"))} `;
}

async function ask(prompt: string): Promise<string> {
  if (!rl) return "";
  spinner.stop();
  const a = (await rl.question(prompt)).trim();
  if (session?.busy) spinner.resume();
  return a;
}

/** Numbered choice list; returns the chosen index, or -1 with the typed text. */
async function choose(options: { label: string; hint?: string }[], current = -1): Promise<{ i: number; text: string }> {
  options.forEach((o, i) =>
    line(
      `   ${i === current ? c.accent("❯") : " "} ${c.accent(String(i + 1) + ".")} ${o.label}${o.hint ? c.gray("  " + o.hint) : ""}`,
    ),
  );
  const a = await ask(c.gray("   choose (number), or type an answer › "));
  const n = Number(a);
  return Number.isInteger(n) && n >= 1 && n <= options.length ? { i: n - 1, text: a } : { i: -1, text: a };
}

// ─── Permissions (called by the SDK before a tool runs) ─────────────────────

async function canUseTool(
  toolName: string,
  input: Record<string, unknown>,
  opts: { suggestions?: any[] },
): Promise<PermissionResult> {
  if (!interactive) {
    return { behavior: "deny", message: `${toolName} needs approval; rerun with --yes or allow it in config.` };
  }

  // Claude asking the user multiple-choice questions.
  if (toolName === "AskUserQuestion" && Array.isArray(input.questions)) {
    const answers: Record<string, string> = {};
    for (const q of input.questions as any[]) {
      line(`\n${c.accent("?")} ${c.bold(q.question)}${q.multiSelect ? c.gray("  (several: 1,3)") : ""}`);
      const opts: any[] = q.options ?? [];
      opts.forEach((o, i) =>
        line(`   ${c.accent(String(i + 1) + ".")} ${o.label}${o.description ? c.gray("  " + o.description) : ""}`),
      );
      const a = await ask(c.gray("   answer › "));
      const picks = a.split(/[,\s]+/).map(Number);
      answers[q.question] =
        a && picks.every((n) => Number.isInteger(n) && opts[n - 1])
          ? picks.map((n) => opts[n - 1].label).join(", ")
          : a;
    }
    return { behavior: "allow", updatedInput: { ...input, answers } };
  }

  // Plan mode: Claude presents a plan and asks to start working.
  if (toolName === "ExitPlanMode") {
    line(`\n${c.blue("╭─")} ${c.bold(c.blue("Plan"))}`);
    const md = new MarkdownStream((l) => line(c.blue("│ ") + l));
    md.push(String(input.plan ?? "") + "\n");
    md.flush();
    line(c.blue("╰─"));
    line(c.bold("  Ready to start?"));
    const { i, text } = await choose([
      { label: "Yes, and auto-accept edits" },
      { label: "Yes, but ask before each edit" },
      { label: "No, keep planning", hint: "or type what to change" },
    ]);
    if (i === 0 || i === 1) {
      const mode: PermissionMode = i === 0 ? "acceptEdits" : "default";
      currentMode = mode;
      return {
        behavior: "allow",
        updatedInput: input,
        updatedPermissions: [{ type: "setMode", mode, destination: "session" }],
      };
    }
    return {
      behavior: "deny",
      message: text && i === -1 ? `The user wants changes to the plan: ${text}` : "The user wants to keep planning. Ask what to change.",
    };
  }

  if (sessionAllow.has(toolName)) return { behavior: "allow", updatedInput: input };

  line(`\n  ${c.yellow("◆")} ${c.bold("Allow")} ${describeTool(toolName, input)}${c.bold("?")}`);
  if (toolName === "Bash" && typeof input.command === "string" && input.command.includes("\n")) {
    for (const l of input.command.split("\n").slice(0, 12)) line(c.gray("    │ ") + l);
  }
  if (typeof input.description === "string" && toolName === "Bash") line(c.gray("    " + input.description));
  const a = (
    await ask(`    ${c.green("y")} yes  ${c.cyan("a")} always  ${c.red("n")} no  ${c.gray("· or tell Claude what to do instead ›")} `)
  ).trim();
  const al = a.toLowerCase();

  if (al === "a" || al === "always") {
    sessionAllow.add(toolName);
    return { behavior: "allow", updatedInput: input, updatedPermissions: opts.suggestions };
  }
  if (al === "y" || al === "yes" || al === "") return { behavior: "allow", updatedInput: input };
  const why = al === "n" || al === "no" ? "" : a; // anything else is feedback for Claude
  return {
    behavior: "deny",
    message: why ? `The user declined and said: ${why}` : "The user declined this tool call.",
  };
}

// ─── SDK options ────────────────────────────────────────────────────────────

function buildOptions(abort: AbortController): Options {
  return {
    cwd,
    abortController: abort,
    model: config.model,
    permissionMode: currentMode,
    allowDangerouslySkipPermissions: true, // lets /mode switch to bypassPermissions later
    systemPrompt: config.systemPrompt
      ? config.systemPrompt
      : { type: "preset", preset: "claude_code", append: config.appendSystemPrompt },
    settingSources: config.loadProjectSettings ? ["user", "project", "local"] : [],
    allowedTools: config.allowedTools,
    disallowedTools: config.disallowedTools,
    mcpServers: { mycode: customTools(cwd) },
    // In bypass mode the SDK never consults canUseTool, so leave it out to avoid a warning.
    canUseTool: currentMode === "bypassPermissions" ? undefined : canUseTool,
    hooks: checkpoints.hooks(),
    includePartialMessages: true,
    maxTurns: config.maxTurns,
    maxBudgetUsd: config.maxBudgetUsd,
    resume: sessionId,
    continue: args.continue && !sessionId ? true : undefined,
  };
}

// ─── Rendering SDK messages ─────────────────────────────────────────────────

let md: MarkdownStream | null = null; // the assistant text block being streamed
let thinkBuf = "";
let streamedText = false; // did we already print this message's text via stream events?
const blockTypes = new Map<number, string>();
const tools = new Map<string, { name: string; start: number }>();
let turn = { start: 0, tools: 0, outTokensDone: 0, msgOut: 0 };

function textStream(prefix = c.accent("⏺ ")): MarkdownStream {
  let first = true;
  return new MarkdownStream((l) => {
    spinner.stop();
    if (first) line();
    line((first ? prefix : "  ") + l);
    first = false;
  });
}

function thinkingLine(l: string) {
  spinner.stop();
  line(c.gray(c.italic("  ┊ " + l)));
}

function renderToolUse(block: any, sub: string) {
  const name: string = block.name;
  const input = block.input ?? {};
  tools.set(block.id, { name, start: Date.now() });
  if (!sub) turn.tools++;
  transcript.tool(stripAnsi(describeTool(name, input)));
  if (name === "AskUserQuestion" || name === "ExitPlanMode") return;

  if (name === "TodoWrite" && Array.isArray(input.todos)) {
    line(`\n${sub}${toolDot(name)} ${c.bold("Update Todos")}`);
    renderTodos(input.todos).forEach((t, i) => line(`${sub}  ${i === 0 ? c.gray("⎿") : " "}  ${t}`));
    return;
  }

  line(`${sub ? "" : "\n"}${sub}${toolDot(name)} ${describeTool(name, input)}`);
  if (sub) return;
  if (name === "Edit" && typeof input.old_string === "string") {
    renderDiff(input.old_string, String(input.new_string ?? "")).forEach((l) => line("    " + l));
  } else if (name === "MultiEdit" && Array.isArray(input.edits)) {
    for (const e of input.edits.slice(0, 4)) renderDiff(String(e.old_string ?? ""), String(e.new_string ?? ""), 8).forEach((l) => line("    " + l));
  } else if (name === "Write" && typeof input.content === "string") {
    const rows = input.content.replace(/\n$/, "").split("\n");
    renderDiff("", rows.slice(0, 8).join("\n"), 8).forEach((l) => line("    " + l));
    if (rows.length > 8) line(c.gray(`    … ${rows.length} lines total`));
  }
}

function renderToolResult(block: any, sub: string) {
  const t = tools.get(block.tool_use_id);
  if (t?.name === "TodoWrite" && !block.is_error) return;
  const secs = t ? Date.now() - t.start : 0;
  const time = secs > 1500 ? c.gray(` (${fmtSecs(secs)})`) : "";
  let summary = describeResult(block.content, !!block.is_error);
  if (!block.is_error && t) {
    const text = typeof block.content === "string" ? block.content : Array.isArray(block.content) ? block.content.map((b: any) => b?.text ?? "").join("\n") : "";
    const n = text.split("\n").filter((l: string) => l.trim()).length;
    if (t.name === "Read") summary = c.gray(`Read ${n} lines`);
    else if (t.name === "Glob") summary = c.gray(`Found ${n} files`);
    else if (t.name === "Edit" || t.name === "MultiEdit") summary = c.gray("Updated");
    else if (t.name === "Write") summary = c.gray("Written");
  }
  line(`${sub}  ${c.gray("⎿")}  ${summary}${time}`);
}

function render(msg: SDKMessage) {
  switch (msg.type) {
    case "system":
      if (msg.subtype === "init") {
        sessionId = msg.session_id;
        currentModel = msg.model;
        currentMode = msg.permissionMode;
        sdkCommands = (msg.slash_commands ?? []) as string[];
      } else if (msg.subtype === "compact_boundary") {
        line(c.gray("\n  ✂ conversation compacted"));
      }
      return;

    case "stream_event": {
      if (msg.parent_tool_use_id) return; // subagent internals
      const ev: any = msg.event;
      switch (ev.type) {
        case "message_start":
          streamedText = false;
          blockTypes.clear();
          turn.outTokensDone += turn.msgOut;
          turn.msgOut = 0;
          break;
        case "message_delta":
          if (ev.usage?.output_tokens) {
            turn.msgOut = ev.usage.output_tokens;
            spinner.tokens = turn.outTokensDone + turn.msgOut;
          }
          break;
        case "content_block_start":
          blockTypes.set(ev.index, ev.content_block?.type);
          if (ev.content_block?.type === "thinking") {
            spinner.start("Thinking");
            if (showThinking) {
              spinner.stop();
              line(c.gray(c.italic("\n  ✻ thinking…")));
            }
          }
          break;
        case "content_block_delta":
          if (ev.delta?.type === "text_delta") {
            spinner.stop();
            md ??= textStream();
            streamedText = true;
            md.push(ev.delta.text);
          } else if (ev.delta?.type === "thinking_delta" && showThinking) {
            thinkBuf += ev.delta.thinking;
            let nl: number;
            while ((nl = thinkBuf.indexOf("\n")) >= 0) {
              const l = thinkBuf.slice(0, nl);
              thinkBuf = thinkBuf.slice(nl + 1);
              if (l.trim()) thinkingLine(l);
            }
          }
          break;
        case "content_block_stop": {
          const type = blockTypes.get(ev.index);
          if (type === "text" && md) {
            md.flush();
            md = null;
            spinner.start();
          } else if (type === "thinking" && thinkBuf.trim()) {
            thinkingLine(thinkBuf);
            thinkBuf = "";
            spinner.start();
          }
          break;
        }
      }
      return;
    }

    case "assistant": {
      const sub = msg.parent_tool_use_id ? c.gray("    │ ") : "";
      for (const block of msg.message.content as any[]) {
        if (block.type === "text") {
          if (!sub) transcript.assistant(block.text);
          if (!streamedText && !sub) {
            spinner.stop();
            const s = textStream();
            s.push(block.text);
            s.flush();
          }
        } else if (block.type === "tool_use") {
          spinner.stop();
          renderToolUse(block, sub);
          spinner.start(block.name === "Task" || block.name === "Agent" ? "Agent working" : `Running ${block.name.replace(/^mcp__\w+__/, "")}`);
        }
      }
      return;
    }

    case "user": {
      const content = msg.message.content;
      if (!Array.isArray(content)) return;
      const sub = msg.parent_tool_use_id ? c.gray("    │ ") : "";
      for (const block of content as any[]) {
        if (block.type === "tool_result") {
          spinner.stop();
          renderToolResult(block, sub);
        }
      }
      spinner.start();
      return;
    }

    case "result":
      spinner.stop();
      md?.flush();
      md = null;
      sessionId = msg.session_id;
      if (msg.subtype !== "success") {
        const errs = "errors" in msg && Array.isArray((msg as any).errors) ? (msg as any).errors.join("; ") : "";
        line(c.red(`\n✗ ${msg.subtype}${errs ? ": " + errs : ""}`));
      }
      return;
  }
}

async function statusLine(msg: any) {
  const elapsed = Date.now() - turn.start;
  const prevCost = totalCost;
  totalCost = msg.total_cost_usd ?? totalCost;
  const u = msg.usage ?? {};
  const inTok = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
  const outTok = u.output_tokens ?? 0;

  let ctx = "";
  try {
    const usage: any = await Promise.race([
      session.q.getContextUsage({ detail: "summary" }),
      new Promise((_, rej) => setTimeout(rej, 1500)),
    ]);
    if (usage?.percentage != null) {
      const p = Math.round(usage.percentage);
      ctx = (p > 80 ? c.red : p > 50 ? c.yellow : c.gray)(`ctx ${p}%`);
    }
  } catch {}

  const parts = [
    c.green("✓") + c.gray(" " + fmtSecs(elapsed)),
    turn.tools ? c.gray(`${turn.tools} tool${turn.tools > 1 ? "s" : ""}`) : "",
    c.gray(`↑${fmtTokens(inTok)} ↓${fmtTokens(outTok)}`),
    c.gray(`$${(totalCost - prevCost).toFixed(4)}`),
    ctx,
  ].filter(Boolean);
  line("\n  " + parts.join(c.gray(" · ")));

  if (config.notifications && config.notifyAfterSeconds > 0 && elapsed > config.notifyAfterSeconds * 1000) {
    notify(config.name, `Done in ${fmtSecs(elapsed)}${transcript.lastAnswer ? ": " + truncate(transcript.lastAnswer, 80) : ""}`);
  }
}

// ─── Interactive session: one long-lived query fed by an input queue ────────

class Session {
  private queue: SDKUserMessage[] = [];
  private wake: (() => void) | null = null;
  private closed = false;
  private turnDone: (() => void) | null = null;
  private abort = new AbortController();
  q: Query;
  busy = false;

  constructor() {
    this.q = query({ prompt: this.input(), options: buildOptions(this.abort) });
    this.q
      .supportedCommands()
      .then((cmds) => (sdkCommands = cmds.map((x) => x.name)))
      .catch(() => {});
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
      for await (const msg of this.q) {
        render(msg);
        if (msg.type === "result") {
          spinner.reset();
          checkpoints.endTurn();
          await statusLine(msg);
          this.finishTurn();
        }
      }
    } catch (e) {
      spinner.reset();
      if (!this.abort.signal.aborted) line(c.red(`\n✗ ${(e as Error).message}`));
    }
    this.finishTurn();
  }

  private finishTurn() {
    this.busy = false;
    this.turnDone?.();
    this.turnDone = null;
  }

  send(text: string, images: PromptImage[] = []): Promise<void> {
    this.busy = true;
    turn = { start: Date.now(), tools: 0, outTokensDone: 0, msgOut: 0 };
    checkpoints.beginTurn(truncate(text, 50));
    transcript.user(text);
    spinner.start();
    this.queue.push({
      type: "user",
      message: { role: "user", content: userContent(text, images) },
      parent_tool_use_id: null,
    } as SDKUserMessage);
    this.wake?.();
    this.wake = null;
    return new Promise((r) => (this.turnDone = r));
  }

  close() {
    this.closed = true;
    this.wake?.();
    this.abort.abort();
    try {
      this.q.close();
    } catch {}
  }
}

// ─── Slash commands ─────────────────────────────────────────────────────────

const BUILTIN: [string, string][] = [
  ["help", "show this"],
  ["model [name]", "show, pick or switch model"],
  ["mode [mode]", "pick permission mode (Shift+Tab cycles)"],
  ["plan", "switch to plan mode"],
  ["undo", "revert the file edits of the last turn"],
  ["changes [file]", "files changed this session (or one file's diff)"],
  ["context", "how full the context window is"],
  ["copy", "copy Claude's last answer (/copy code [n]: a code block) to the clipboard"],
  ["save [file]", "save this conversation as Markdown"],
  ["thinking", "toggle showing Claude's thinking"],
  ["settings [name value]", "change settings (saved to ~/.mycode/config.json)"],
  ["clear", "start a fresh conversation"],
  ["cost", "spend so far this session"],
  ["session", "session ID (resume later with -r)"],
  ["login", "sign in / switch Claude account"],
  ["account", "which account is in use"],
  ["exit", "quit"],
];
const ourCommands = () => [
  ...BUILTIN.map(([n]) => n.split(" ")[0]),
  "quit",
  ...Object.keys(config.shortcuts),
  ...sdkCommands,
];

function showHelp() {
  const w = 18;
  line(`\n${c.bold("Commands")}`);
  for (const [n, d] of BUILTIN) line(`  ${c.accent(padEnd("/" + n, w))} ${c.gray(d)}`);
  line(`\n${c.bold("Shortcuts")} ${c.gray("(edit in config → shortcuts)")}`);
  for (const [n, p] of Object.entries(config.shortcuts))
    line(`  ${c.accent(padEnd("/" + n + (p.includes("$ARGS") ? " …" : ""), w))} ${c.gray(truncate(p.replace("$ARGS", "").trim(), 60))}`);
  line(`\n${c.bold("Input")}`);
  const tips: [string, string][] = [
    ["@path", "attach a file or folder (Tab completes paths)"],
    ["!command", "run a shell command; output goes to Claude with your next message"],
    ["\\ at line end", 'continue on the next line (or wrap in """)'],
    ["Tab", "complete /commands and @paths"],
    ["Shift+Tab", "cycle mode: default → accept edits → plan"],
    ["Esc / Ctrl+C", "interrupt Claude · Ctrl+C twice at the prompt quits"],
    ["type while busy", "your message is queued and sent next"],
  ];
  for (const [k, d] of tips) line(`  ${c.cyan(padEnd(k, w))} ${c.gray(d)}`);
  line(c.gray(`\n  Other /commands (like /compact, or your .claude/commands) are passed to Claude Code.`));
}

async function setMode(m: PermissionMode) {
  await session.q.setPermissionMode(m);
  currentMode = m;
}

/** /settings: pick a setting, then a value · /settings <name> [value] goes straight there. */
async function settingsCommand(arg: string) {
  const [name, ...rest] = arg ? arg.split(/\s+/) : [];
  let d: SettingDef | undefined;
  if (name) {
    d = findSetting(name);
    if (!d) return void line(c.red(`  unknown setting "${name}" · ${SETTINGS.map((x) => x.key).join(", ")}`));
  } else {
    line(c.bold("\n  Settings"));
    const w = Math.max(...SETTINGS.map((x) => x.label.length)) + 2;
    const { i } = await choose(SETTINGS.map((x) => ({ label: padEnd(x.label, w) + c.accent(settingText(config, x)), hint: x.hint })));
    d = SETTINGS[i];
    if (!d) return;
  }
  let text = rest.join(" ");
  if (!text) {
    const now = settingText(config, d);
    line(c.bold(`\n  ${d.label}`) + c.gray(`  (now: ${now})`));
    const { i, text: typed } = await choose(d.options.map((o) => ({ label: o.label, hint: o.hint })), d.options.findIndex((o) => o.label === now));
    if (i >= 0) return applySetting(d, d.options[i].value);
    if (!typed.trim()) return;
    text = typed;
  }
  const r = parseSetting(d, text);
  if ("error" in r) return void line(c.red(`  ${r.error}`));
  applySetting(d, r.value);
}

function applySetting(d: SettingDef, value: unknown) {
  let saved: { path: string; note?: string };
  try {
    saved = saveSetting(config, d.key, value);
  } catch (e) {
    return void line(c.red(`  could not save: ${(e as Error).message}`));
  }
  if (d.key === "showThinking") showThinking = !!value;
  line(c.green(`  ✓ ${d.label} → ${settingText(config, d)}`) + c.gray(`  saved to ${saved.path}${d.live ? "" : " · applies to new sessions"}`));
  if (saved.note) line(c.yellow(`  ⚠ ${saved.note}`));
}

async function handleCommand(input: string): Promise<string | undefined> {
  const [cmd, ...rest] = input.slice(1).split(/\s+/);
  const arg = rest.join(" ").trim();
  switch (cmd) {
    case "help":
    case "?":
      showHelp();
      return;
    case "exit":
    case "quit":
      shutdown();
      return;
    case "clear":
      session.close();
      sessionId = undefined;
      args.continue = false;
      sessionAllow.clear();
      transcript.clear();
      session = new Session();
      console.clear();
      banner();
      line(c.gray("  (new conversation)"));
      return;
    case "cost":
      line(c.gray(`  $${totalCost.toFixed(4)} this session`));
      return;
    case "session":
      line(c.gray(`  ${sessionId ?? "(starts with your first message)"}`));
      return;
    case "account": {
      for (const l of claudeStatus()) line(c.gray(`  ${l}`));
      const env = envOverride();
      if (env) line(c.yellow(`  ⚠ ${env} is set: Claude uses it instead of the /login account`));
      return;
    }
    case "login": {
      if (!hasClaudeCli()) return void line(c.red("  the claude CLI is not on PATH (it does the sign-in): npm i -g @anthropic-ai/claude-code"));
      const env = envOverride();
      if (env) line(c.yellow(`  ⚠ ${env} is set and overrides this login`));
      const acts = authActions(false);
      const { i } = await choose(acts);
      const a = acts[i];
      if (!a) return;
      const raw = process.stdin.isTTY && process.stdin.isRaw;
      if (raw) process.stdin.setRawMode(false);
      const ok = runAuth(a);
      if (raw) process.stdin.setRawMode(true);
      if (!ok) return void line(c.red(`  ${a.cmd} ${a.args.join(" ")} did not finish`));
      if (session.busy) line(c.yellow("  Claude is busy: the new account applies after /clear"));
      else {
        session.close();
        session = new Session(); // reconnect with the new credentials, same conversation
      }
      const who = claudeStatus().find((l) => /^Email:/i.test(l));
      line(c.green(`  ✓ ${a.label}${who ? " · " + who : ""}`));
      return;
    }
    case "settings":
    case "setting":
      return void (await settingsCommand(arg));
    case "thinking":
      showThinking = !showThinking;
      line(c.gray(`  thinking display ${showThinking ? "on" : "off"}`));
      return;
    case "model": {
      let pick = arg;
      if (!pick) {
        const models = await session.q.supportedModels().catch(() => []);
        if (!models.length) {
          line(c.gray(`  model: ${currentModel}`));
          return;
        }
        line(c.bold("\n  Select model") + c.gray(`  (now: ${currentModel})`));
        const cur = models.findIndex((m) => m.value === currentModel || m.resolvedModel === currentModel);
        const { i, text } = await choose(models.map((m) => ({ label: m.displayName, hint: m.description })), cur);
        pick = i >= 0 ? models[i].value : text;
        if (!pick) return;
      }
      await session.q.setModel(pick);
      currentModel = config.model = pick;
      line(c.gray(`  model → ${pick}`));
      return;
    }
    case "plan":
    case "mode": {
      let m = (cmd === "plan" ? "plan" : arg) as PermissionMode;
      if (!m) {
        line(c.bold("\n  Permission mode"));
        const hints = ["ask before edits and commands", "auto-approve file edits", "read-only: plan first, then ask", "approve everything (careful)"];
        const { i } = await choose(MODES.map((x, j) => ({ label: x, hint: hints[j] })), MODES.indexOf(currentMode));
        if (i < 0) return;
        m = MODES[i];
      }
      if (!MODES.includes(m)) {
        line(c.red(`  unknown mode: ${m}`));
        return;
      }
      await setMode(m);
      line(c.gray(`  mode → ${m}`));
      return;
    }
    case "undo": {
      const r = checkpoints.undo();
      if (!r) {
        line(c.gray("  nothing to undo (only edits made by Claude's file tools are tracked)"));
        return;
      }
      line(c.green(`  ↶ reverted ${r.files.length} file(s) from "${r.label}"`));
      r.files.forEach((f) => line(c.gray(`    ${f}`)));
      pendingContext.push(
        `(Note: the user undid your file changes from an earlier turn. These files are back to how they were before it: ${r.files.join(", ")}. Re-read them before editing.)`,
      );
      return;
    }
    case "changes": {
      const rows = checkpoints.changes();
      if (!rows.length) {
        line(c.gray("  no file changes this session"));
        return;
      }
      if (arg) {
        const row = rows.find((r) => r.file === arg || r.file.endsWith(arg));
        if (!row) {
          line(c.red(`  ${arg} was not changed this session`));
          return;
        }
        const abs = resolve(cwd, row.file);
        const now = existsSync(abs) ? readFileSync(abs, "utf8") : "";
        const before = checkpoints.originalOf(abs);
        line(c.bold(`\n  ${row.file}`));
        renderDiff(before, now, 60).forEach((l) => line("    " + l));
        return;
      }
      line(c.bold("\n  Changed this session"));
      for (const r of rows) {
        const tag = r.status === "new" ? c.green("new ") : r.status === "deleted" ? c.red("del ") : c.yellow("mod ");
        line(`  ${tag} ${padEnd(r.file, 40)} ${c.green("+" + r.add)} ${c.red("-" + r.del)}`);
      }
      line(c.gray(`  /changes <file> for a diff · /undo reverts the last turn (${checkpoints.undoable} undoable)`));
      return;
    }
    case "context": {
      try {
        const u: any = await session.q.getContextUsage();
        line(`\n  ${c.bold("Context")}  ${bar(u.percentage, 30)}  ${Math.round(u.percentage)}%  ${c.gray(`${fmtTokens(u.totalTokens)} / ${fmtTokens(u.maxTokens)} · ${u.model}`)}`);
        for (const cat of u.categories ?? []) {
          if (!cat.tokens || cat.kind === "free") continue;
          line(`    ${padEnd(cat.name, 26)} ${c.gray(padEnd(fmtTokens(cat.tokens), 8))} ${c.gray(((cat.tokens / u.maxTokens) * 100).toFixed(1) + "%")}`);
        }
        line(c.gray("  /compact to summarize and free space"));
      } catch (e) {
        line(c.gray(`  context usage not available yet (send a message first)`));
      }
      return;
    }
    case "copy": {
      if (!transcript.lastAnswer) {
        line(c.gray("  nothing to copy yet"));
        return;
      }
      if (arg === "code" || /^code\s+\d+$/.test(arg)) {
        const blocks = codeBlocksOf(transcript.lastAnswer);
        const n = arg === "code" ? blocks.length : Number(arg.split(/\s+/)[1]);
        if (!blocks[n - 1]) {
          line(c.gray(`  the last answer has ${blocks.length} code block(s)`));
          return;
        }
        const via = copyToClipboard(blocks[n - 1]);
        const problem = clipboardProblem(via);
        line(problem ? c.yellow(`  ⚠ code block ${n} not copied · ${problem}`) : c.green(`  ⧉ copied code block ${n}`) + c.gray(` via ${via}`));
        return;
      }
      const via = copyToClipboard(transcript.lastAnswer);
      const problem = clipboardProblem(via);
      line(problem ? c.yellow(`  ⚠ not copied · ${problem}`) : c.green(`  ⧉ copied ${transcript.lastAnswer.length} chars`) + c.gray(` via ${via}`));
      return;
    }
    case "save": {
      const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
      const file = resolve(cwd, arg || `mycode-${stamp}.md`);
      writeFileSync(file, transcript.toMarkdown(`${config.name} session ${sessionId ?? ""}`));
      line(c.green(`  ✓ saved to ${shortPath(file)}`));
      return;
    }
    default:
      if (config.shortcuts[cmd]) {
        const p = config.shortcuts[cmd];
        return p.includes("$ARGS") ? p.replace("$ARGS", arg).trim() : `${p} ${arg}`.trim();
      }
      // Anything else (e.g. /compact, or a custom command in .claude/commands) goes to Claude Code.
      return input;
  }
}

// ─── REPL ───────────────────────────────────────────────────────────────────

function banner() {
  const g = gitInfo(cwd);
  const rows = [
    `${c.accent("✻")} ${c.bold("Welcome to " + config.name)} ${c.gray("v" + VERSION)}`,
    "",
    `${c.gray("cwd  ")}  ${shortPath(cwd)}`,
    ...(g ? [`${c.gray("git  ")}  ${c.cyan(g.branch)}${g.dirty ? c.yellow(` (${g.dirty} changed)`) : c.gray(" (clean)")}`] : []),
    `${c.gray("model")}  ${currentModel}${c.gray("   mode ")} ${currentMode}`,
    ...(sessionId ? [`${c.gray("resume")} ${sessionId}`] : []),
  ];
  line("\n" + box(rows));
  line(c.gray(`  @file attach · !cmd shell · Tab complete · Shift+Tab mode · /help\n`));
}

function shutdown() {
  session.close();
  rl?.close();
  spinner.stop();
  const changed = checkpoints.changes().length;
  line("");
  if (totalCost) line(c.gray(`  session cost: $${totalCost.toFixed(4)}`));
  if (changed) line(c.gray(`  files changed: ${changed}`));
  if (sessionId) line(c.gray(`  resume with: ${config.name} -r ${sessionId}`));
  process.exit(0);
}

async function readInput(): Promise<string> {
  atPrompt = true;
  let input = await ask(promptStr());
  atPrompt = false;
  if (input === '"""') {
    const lines: string[] = [];
    for (;;) {
      const l = await ask(c.gray("… "));
      if (l === '"""') break;
      lines.push(l);
    }
    return lines.join("\n");
  }
  while (input.endsWith("\\")) input = input.slice(0, -1) + "\n" + (await ask(c.gray("… ")));
  return input;
}

async function repl(firstPrompt?: string) {
  rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: true,
    history: loadHistory(),
    historySize: 500,
    removeHistoryDuplicates: true,
    completer: makeCompleter(cwd, ourCommands),
  });
  session = new Session();
  let lastSigint = 0;

  const interrupt = () => {
    spinner.stop();
    line(c.yellow("\n  ⏹ interrupted") + c.gray(" · tell Claude what to do instead"));
    session.q.interrupt().catch(() => {});
  };

  rl.on("SIGINT", () => {
    if (shellChild) {
      shellChild.kill("SIGINT");
      return;
    }
    if (session.busy) return interrupt();
    if (Date.now() - lastSigint < 1500) shutdown();
    lastSigint = Date.now();
    line(c.gray("\n  (press Ctrl+C again to exit)"));
    rl?.write("", { ctrl: true, name: "u" });
  });

  // Lines typed while Claude works (no question pending) are queued for later.
  rl.on("line", (l: string) => {
    if (!l.trim()) return;
    typeAhead.push(l);
    spinner.stop();
    line(c.gray(`  ⧗ queued: ${truncate(l, 60)}`));
    spinner.resume();
  });

  process.stdin.on("keypress", (_s: string, key: any) => {
    if (!key) return;
    if (key.name === "escape" && session.busy && !atPrompt) interrupt();
    if (key.name === "tab" && key.shift && atPrompt) {
      const next = CYCLE[(CYCLE.indexOf(currentMode) + 1) % CYCLE.length];
      setMode(next)
        .then(() => {
          rl?.setPrompt(promptStr());
          rl?.prompt(true);
        })
        .catch(() => {});
    }
  });

  banner();

  let pending = firstPrompt;
  while (true) {
    let input = pending ?? typeAhead.shift() ?? (await readInput());
    pending = undefined;
    if (!input.trim()) continue;
    saveHistory(input);

    if (input.startsWith("!")) {
      const cmd = input.slice(1).trim();
      if (!cmd) continue;
      line(c.gray(`  $ ${cmd}`));
      const { output, code } = await runShell(cmd, cwd);
      if (code) line(c.red(`  exit ${code}`));
      pendingContext.push(`<shell command="${cmd}" exit="${code}">\n${output.slice(-8000)}\n</shell>`);
      line(c.gray("  ↳ output will be shared with Claude in your next message"));
      continue;
    }

    if (input.startsWith("/")) {
      const expanded = await handleCommand(input);
      if (!expanded) continue;
      input = expanded;
    }

    const { text, attached, images, errors } = expandMentions(input, cwd);
    if (attached.length) line(c.gray(`  📎 attached ${attached.join(", ")}`));
    for (const img of images) line(c.gray(`  🖼  ${img.name} · ${describeImage(img)}`));
    for (const e of errors) line(c.yellow(`  ⚠ ${e}`));
    const full = pendingContext.length ? `${pendingContext.splice(0).join("\n\n")}\n\n${text}` : text;
    await session.send(full, images);
    line();
  }
}

// ─── One-shot mode ──────────────────────────────────────────────────────────

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const ch of process.stdin) chunks.push(ch as Buffer);
  return Buffer.concat(chunks).toString();
}

async function printMode(prompt: string) {
  const abort = new AbortController();
  process.on("SIGINT", () => abort.abort());
  const piped = await readStdin();
  const full = piped ? `${prompt}\n\n<stdin>\n${piped}\n</stdin>` : prompt;
  const opts = { ...buildOptions(abort), includePartialMessages: false };
  let ok = true;
  for await (const msg of query({ prompt: expandMentions(full, cwd).text, options: opts })) {
    if (msg.type === "assistant") {
      for (const b of msg.message.content as any[])
        if (b.type === "tool_use") process.stderr.write(c.gray(`⏺ ${describeTool(b.name, b.input ?? {})}\n`));
    }
    if (msg.type === "result") {
      if (msg.subtype === "success") {
        if (process.stdout.isTTY) {
          const s = new MarkdownStream((l) => line(l));
          s.push(msg.result);
          s.flush();
        } else line(msg.result);
      } else {
        ok = false;
        console.error(c.red(`✗ ${msg.subtype}`));
      }
    }
  }
  process.exit(ok ? 0 : 1);
}

// ─── Main ───────────────────────────────────────────────────────────────────

if (!interactive) {
  printMode(args.print! || positionals.join(" ")).catch((e) => {
    console.error(c.red(`✗ ${e.message}`));
    process.exit(1);
  });
} else {
  repl(positionals.join(" ") || undefined).catch((e) => {
    console.error(c.red(`✗ ${e.message}`));
    process.exit(1);
  });
}
