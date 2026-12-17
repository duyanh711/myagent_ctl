// The contract between a coding agent backend (Claude, Codex) and the tab that shows it.

import type { PromptImage } from "../images.js";

export type AgentKind = "claude" | "codex";

/** A file a command changed: unified diff hunks (lines starting with @@, +, - or a space). */
export interface FileChange {
  file: string;
  status: "new" | "modified" | "deleted";
  add: number;
  del: number;
  patch: string[];
}
export type Tone = "info" | "ok" | "warn" | "error";

export interface Todo {
  content: string;
  status: "pending" | "in_progress" | "completed";
}

export interface TurnStats {
  ok: boolean;
  error?: string;
  costUsd?: number; // spend of this turn
  totalCostUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
}

/** A choice the user must make: a permission request, a question from the agent, a plan approval. */
export interface Ask {
  title: string;
  body?: string[]; // pre-rendered lines shown above the options
  options: { label: string; hint?: string; key?: string }[];
  multi?: boolean;
  /** Let the user type free text instead of picking (e.g. feedback for a denied tool). */
  textLabel?: string;
}
export interface Answer {
  index: number; // -1 when the user typed text
  indices?: number[]; // for multi
  text: string;
}

/** What a backend calls on its tab. */
export interface AgentHost {
  readonly cwd: string;
  /** Show a user message (when replaying a resumed session). */
  userEcho(text: string): void;
  assistantDelta(text: string): void;
  assistantEnd(): void;
  assistantText(text: string): void;
  thinkingDelta(text: string): void;
  thinkingEnd(): void;
  toolStart(id: string, name: string, input: Record<string, any>, sub: boolean): void;
  toolResult(id: string, content: unknown, isError: boolean): void;
  /** Files a tool call changed without a file tool (e.g. a Bash command), with their diffs. */
  toolFiles?(id: string, files: FileChange[]): void;
  notice(text: string, tone?: Tone): void;
  plan(text: string): void;
  setTodos(todos: Todo[]): void;
  setInfo(info: { model?: string; mode?: string; sessionId?: string; ctxPercent?: number }): void;
  setLiveTokens(outputTokens: number): void;
  turnEnd(stats: TurnStats): void;
  ask(a: Ask): Promise<Answer>;
}

export interface ModeInfo {
  id: string;
  label: string; // shown in the footer
  hint: string;
}

export interface Agent {
  readonly kind: AgentKind;
  readonly displayName: string;
  readonly modes: ModeInfo[];
  /** Modes Shift+Tab cycles through. */
  readonly cycle: string[];
  mode: string;
  model?: string;
  sessionId?: string;
  /** Send a message; images go with it. */
  send(text: string, images?: PromptImage[]): void;
  interrupt(): void;
  close(): void;
  setMode(mode: string): Promise<void>;
  setModel(model: string): Promise<void>;
  listModels(): Promise<{ value: string; label: string; hint?: string }[]>;
  contextPercent(): Promise<number | null>;
  /** Detail lines for /context. */
  contextDetail(): Promise<string[]>;
  /** Slash commands the agent itself understands (passed through as messages). */
  commands(): AgentCommand[];
  /** Revert the last turn's file edits, if the backend tracks them. */
  undo?(): { label: string; files: string[] } | null;
  /** Files changed this session, if tracked by the backend. */
  changes?(): { file: string; add: number; del: number; status: string }[];
  /** Content a file had before the agent first changed it (for diffs outside git). */
  originalOf?(absPath: string): string;
  /** The session's MCP servers and their state (Claude). */
  mcpServers?(): Promise<McpServer[]>;
  mcpReconnect?(name: string): Promise<void>;
  mcpSetEnabled?(name: string, enabled: boolean): Promise<void>;
  /** The title the backend keeps for this conversation, if it keeps one, and the conversation's first prompt. */
  titles?(): Promise<AgentTitles | undefined>;
}

export interface McpServer {
  name: string;
  status: "connected" | "failed" | "needs-auth" | "pending" | "disabled";
  error?: string;
  /** Where it is configured: user, project, local, claudeai (a claude.ai connector), plugin… */
  scope?: string;
  tools?: number;
}

export interface AgentTitles {
  title?: string;
  firstPrompt?: string;
}

/** A slash command the agent backend understands. */
export interface AgentCommand {
  name: string;
  description?: string;
}
