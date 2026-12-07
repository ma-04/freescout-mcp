import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { SET_STATUSES, setConversationStatus, type SetStatus } from "../operations.js";
import type { ToolContext } from "./context.js";
import { PERMISSION_NOTE, run } from "./util.js";

export function registerSetStatus(server: McpServer, { client }: ToolContext): void {
  const statuses = Object.keys(SET_STATUSES) as [SetStatus, ...SetStatus[]];
  server.registerTool(
    "set_status",
    {
      title: "Set a conversation's status",
      description:
        "Set one conversation's status to active, pending or closed (FreeScout's status dropdown); this also reopens a " +
        "closed conversation. It never sets Spam, refuses Spam conversations (changing their status would un-spam them) " +
        "and unsent draft conversations, and never changes the assignee. It never emails the customer (teammates " +
        "subscribed to notifications may get an internal email). The current status is read first: if it already has " +
        "that status nothing is posted and already_set is true. Afterwards the conversation is re-read to confirm the " +
        "new status, the unchanged assignee and that only a status line was added. Returns previous_status. " +
        "concurrent_change_detected means a teammate changed status/assignee during the call; tell the human to re-check. " +
        PERMISSION_NOTE,
      inputSchema: {
        conversation_id: z.number().int().positive().describe("Conversation id."),
        status: z.enum(statuses).describe("New status: active, pending or closed."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    run(async ({ conversation_id, status }) => ({ ...(await setConversationStatus(client, conversation_id, status)) })),
  );
}
