import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { moveConversation } from "../operations.js";
import type { ToolContext } from "./context.js";
import { PERMISSION_NOTE, run } from "./util.js";

export function registerMoveConversation(server: McpServer, { client, reply }: ToolContext): void {
  server.registerTool(
    "move_conversation",
    {
      title: "Move a conversation to another mailbox",
      description:
        "Move one conversation to another mailbox (FreeScout's Move action). The target must be one of the mailboxes " +
        "FreeScout's Move dialog offers this account (mailboxes it can view; see list_mailboxes for ids); otherwise the " +
        "call is refused and the offered mailboxes are listed. It never emails the customer and never changes the status " +
        "(teammates subscribed to notifications may get an internal email). FreeScout itself unassigns the conversation " +
        "(or assigns it to you) when the current assignee has no access to the target mailbox; assignee_changed reports it. " +
        "If the conversation is already in that mailbox nothing is posted and already_in_mailbox is true. Refuses unsent " +
        "draft conversations. When FREESCOUT_REPLY_MAILBOXES limits customer replies, a conversation from another mailbox " +
        "cannot be moved into one of those mailboxes. Refuses (without posting) if someone moved the conversation during " +
        "the call. An error starting with 'POSSIBLY MOVED:' means the move may have happened: re-read before retrying. " +
        "Afterwards the conversation is re-read to confirm the new mailbox and that only status " +
        "lines were added. " +
        PERMISSION_NOTE,
      inputSchema: {
        conversation_id: z.number().int().positive().describe("Conversation id."),
        mailbox_id: z.number().int().positive().describe("Target mailbox id (from list_mailboxes)."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    run(async ({ conversation_id, mailbox_id }) => ({ ...(await moveConversation(client, conversation_id, mailbox_id, reply)) })),
  );
}
