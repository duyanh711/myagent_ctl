// Your own tools, served in-process to the agent as an MCP server named "mycode".
// The model sees them as mcp__mycode__<name>. Add more with tool(...).

import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { appendFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

export function customTools(cwd: string) {
  const notesFile = join(cwd, ".mycode-notes.md");

  return createSdkMcpServer({
    name: "mycode",
    version: "0.1.0",
    tools: [
      tool(
        "now",
        "Get the current local date, time and timezone.",
        {},
        async () => {
          const d = new Date();
          const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
          return text(`${d.toString()} (${tz})`);
        },
      ),

      tool(
        "save_note",
        "Save a short note about this project for future sessions (decisions, gotchas, TODOs).",
        { note: z.string().describe("The note to remember") },
        async ({ note }) => {
          appendFileSync(notesFile, `- ${new Date().toISOString().slice(0, 10)}: ${note}\n`);
          return text("Saved.");
        },
      ),

      tool(
        "read_notes",
        "Read notes saved about this project in earlier sessions.",
        {},
        async () =>
          text(existsSync(notesFile) ? readFileSync(notesFile, "utf8") : "No notes yet."),
        { annotations: { readOnlyHint: true } },
      ),
    ],
  });
}
