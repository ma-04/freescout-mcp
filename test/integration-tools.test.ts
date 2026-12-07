/**
 * Live tool tests against the demo FreeScout (docs/demo.md), run as the restricted agent:
 *   demo/reset.sh   # known ids/state first
 *   FREESCOUT_URL=https://freescout.example.com FREESCOUT_USER=agent@freescout.example.com \
 *   FREESCOUT_PASSWORD=... [FREESCOUT_DEMO_SSH=user@host] npx vitest run test/integration-tools.test.ts
 *
 * With FREESCOUT_DEMO_SSH set, the note test also checks the database over ssh (threads.type and
 * send_logs). It writes notes/drafts only on Support conversation 1.
 *
 * send_reply EMAILS THE CUSTOMER, so its live tests run only with an extra test-only opt-in, FREESCOUT_REPLY_LIVE_TEST=1,
 * on top of the variables above (demo only, never production). It is deliberately not the server's
 * FREESCOUT_REPLY_ENABLED, so an operator who has replies enabled does not send email by running the note/draft tests. They reply on Support conversation 1; reseed afterwards
 * (demo/reset.sh), because the replies stay in the conversation.
 *
 * create_conversation leaves a conversation behind that this MCP cannot delete, so its live tests need their own
 * test-only opt-ins (demo only): FREESCOUT_CREATE_LIVE_TEST=1 creates a DRAFT conversation in Support (nothing is
 * emailed); FREESCOUT_CREATE_SEND_LIVE_TEST=1 additionally SENDS one new conversation (to FREESCOUT_CREATE_LIVE_TO,
 * default mcp-live-test@example.com, plus a cc and a bcc on example.com). With FREESCOUT_DEMO_SSH the database is checked
 * (state, customers, send_logs). Reseed afterwards (demo/reset.sh).
 */
import { execFileSync } from "node:child_process";
import { beforeAll, describe, expect, it } from "vitest";
import { FreeScoutClient } from "../src/client.js";
import { PermissionError } from "../src/errors.js";
import { silentLogger } from "../src/log.js";
import * as ops from "../src/operations.js";
import { Session } from "../src/session.js";
import * as stats from "../src/stats.js";

const { FREESCOUT_URL: url, FREESCOUT_USER: user, FREESCOUT_PASSWORD: password, FREESCOUT_DEMO_SSH: sshHost } = process.env;
const enabled = Boolean(url && user && password);
const replyLive = enabled && process.env.FREESCOUT_REPLY_LIVE_TEST === "1";
const createLive = enabled && process.env.FREESCOUT_CREATE_LIVE_TEST === "1";
const createSendLive = createLive && process.env.FREESCOUT_CREATE_SEND_LIVE_TEST === "1";
const createTo = process.env.FREESCOUT_CREATE_LIVE_TO || "mcp-live-test@example.com";

/** Run SQL in the demo DB container; the password is read from the server's .env, never sent from here. */
function sql(query: string): string[][] {
  const remote =
    `cd ~/${new URL(url!).host} && set -a && . ./.env && set +a && ` +
    `docker exec -i -e MYSQL_PWD="$DB_PASS" freescout-demo-db mariadb -N -B -u freescout freescout`;
  const out = execFileSync("ssh", [sshHost!, remote], { input: query, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] });
  return out
    .split("\n")
    .filter((l) => l && !l.startsWith("Downloading More Ram"))
    .map((l) => l.split("\t"));
}

describe.skipIf(!enabled)("live tools as the restricted agent", () => {
  let c: FreeScoutClient;
  beforeAll(() => {
    c = new FreeScoutClient(new Session({ baseUrl: url!, user, password, logger: silentLogger, timeoutMs: 20_000 }));
  });

  it("list_mailboxes shows only Support, with its folders", async () => {
    const boxes = await ops.listMailboxes(c);
    expect(boxes.map((b) => [b.id, b.name])).toEqual([[1, "Support"]]);
    const types = boxes[0]!.folders.map((f) => f.type);
    expect(types).toEqual(expect.arrayContaining(["unassigned", "mine", "starred", "assigned", "closed", "spam"]));
    expect(boxes[0]!.folders.find((f) => f.type === "mine")?.id).toBe(17);
  }, 60_000);

  it("list_conversations matches the seeded folders", async () => {
    const ids = async (f: ops.FolderArg) => (await ops.listConversations(c, 1, f)).conversations.map((r) => r.id);
    expect(await ids("unassigned")).toEqual([1, 4, 7]);
    expect(await ids("mine")).toEqual([9, 2, 3]);
    expect(await ids("starred")).toEqual([2]);
    expect(await ids("assigned")).toEqual([6]);
    expect(await ids("closed")).toEqual([5, 8]);
    expect(await ids(17)).toEqual([9, 2, 3]);
    const closed = await ops.listConversations(c, 1, "closed");
    expect(closed.conversations.every((r) => r.status === "closed")).toBe(true);
    const mine = await ops.listConversations(c, 1, "mine");
    expect(mine.conversations.find((r) => r.id === 2)).toMatchObject({ starred: true, thread_count: 3, status: "active" });
    expect(mine.conversations.find((r) => r.id === 3)?.status).toBe("pending");
  }, 60_000);

  it("list_conversations on Billing is a PermissionError", async () => {
    await expect(ops.listConversations(c, 2, "unassigned")).rejects.toBeInstanceOf(PermissionError);
  }, 60_000);

  it("search_conversations finds webhook -> 2 and nothing from Billing", async () => {
    expect((await ops.searchConversations(c, "webhook")).conversations.map((r) => r.id)).toEqual([2]);
    expect((await ops.searchConversations(c, "invoice")).conversations).toEqual([]);
    expect((await ops.searchConversations(c, "#9")).conversations.map((r) => r.id)).toEqual([9]);
  }, 60_000);

  it("search_conversations filters: unassigned -> 1,4,7; a filters-only date search; Billing mailbox is widened", async () => {
    const u = await ops.searchConversations(c, { assigned: "unassigned" });
    expect(u.conversations.map((r) => r.id).sort((a, b) => a - b)).toEqual([1, 4, 7]);
    const day = await ops.searchConversations(c, { after: "2026-10-26", before: "2026-10-26" });
    expect(day.total).toBe(4);
    const billing = await ops.searchConversations(c, { after: "2026-10-01", before: "2026-10-31", mailbox_id: 2 });
    expect(billing.mailbox_filter_ignored).toBe(true);
    const support = await ops.searchConversations(c, { after: "2026-10-01", before: "2026-10-31", mailbox_id: 1 });
    expect(support.mailbox_filter_ignored).toBeUndefined();
    // "#N" with a filter is sent as f[number] (q=#9 plus a filter is HTTP 500 on FreeScout 1.8).
    const num = await ops.searchConversations(c, { q: "#9", status: ["active"] });
    expect(num.conversations.map((r) => r.id)).toEqual([9]);
    expect(num.note).toBe("searched by conversation number");
    expect((await ops.searchConversations(c, { q: "#9", status: ["closed"] })).total).toBe(0);
  }, 60_000);

  it("list_assignees shows only the agent itself", async () => {
    expect((await ops.listAssignees(c)).assignees).toEqual([{ id: 2, name: "Demo Agent" }]);
  }, 60_000);

  it("ticket_volume 2026-10-23..26 by day matches the demo DB (created_at per day)", async () => {
    // §10.4 listing: 3 on 10-23, 7 on 10-24, 2 on 10-25, 1/4/6/9 on 10-26.
    const r = await stats.ticketVolume(c, { from: "2026-10-23", to: "2026-10-26" });
    expect(r.buckets.map((b) => b.total)).toEqual([1, 1, 1, 4]);
    expect(r.requests_made).toBe(4);
    const byAssignee = await stats.ticketVolume(c, { from: "2026-10-26", to: "2026-10-26", breakdown: "assignee" });
    // 9 -> agent 2; 1, 4 unassigned; 6 -> admin (not in the agent's list) = other.
    expect(byAssignee.buckets[0]).toMatchObject({ total: 4, by: { "2": 1, unassigned: 2, other: 1 } });
  }, 90_000);

  it("get_conversation 9 returns customer message, agent note, agent reply in order", async () => {
    const conv = await ops.getConversation(c, 9);
    expect(conv).toMatchObject({ id: 9, number: 9, mailbox_id: 1, status: "active", assignee_id: 2, current_user_id: 2 });
    expect(conv.customer).toMatchObject({ id: 9, email: "carlos.mendes@tidepool.example" });
    expect(conv.threads.map((t) => [t.thread_id, t.type])).toEqual([
      [18, "customer"],
      [19, "note"],
      [20, "message"],
    ]);
    expect(conv.threads[0]!.author).toMatchObject({ kind: "customer", id: 9 });
    expect(conv.threads[1]!.author).toMatchObject({ kind: "user", id: 2 });
  }, 60_000);

  it("get_conversation on Billing conversation 10 is a PermissionError", async () => {
    await expect(ops.getConversation(c, 10)).rejects.toBeInstanceOf(PermissionError);
  }, 60_000);

  it("get_customer by email and id", async () => {
    const byEmail = await ops.getCustomer(c, "carlos.mendes@tidepool.example");
    expect(byEmail).toMatchObject({ id: 9, name: "Carlos Mendes", profile: { company: "Tidepool Media" } });
    expect(byEmail.conversations.map((r) => r.id)).toEqual([9]);
    const billingOnly = await ops.getCustomer(c, 10);
    expect(billingOnly.conversations).toEqual([]);
  }, 60_000);

  it("list_saved_replies reports the module as unavailable", async () => {
    expect(await ops.listSavedReplies(c, 1)).toMatchObject({ available: false });
  }, 60_000);

  it("add_note on conversation 1 creates a note; DB has type 3 and no mail to the customer", async () => {
    const before = await ops.getConversation(c, 1);
    const dbNow = sshHost ? sql("select now();")[0]![0]! : undefined;
    const note = await ops.addNote(c, 1, `Integration test note ${Date.now()}\nsecond line`);
    expect(note.type).toBe("note");
    const after = await ops.getConversation(c, 1);
    expect(after.threads.find((t) => t.thread_id === note.thread_id)?.type).toBe("note");
    expect(after.status_value).toBe(before.status_value);
    expect(after.assignee_id).toBe(before.assignee_id);
    if (!sshHost) return;
    // Give the queue worker a moment to process any notification jobs.
    await new Promise((r) => setTimeout(r, 5000));
    const [row] = sql(`select type, state, ifnull(subtype,'NULL') from threads where id = ${note.thread_id};`);
    expect(row).toEqual(["3", "2", "NULL"]); // Thread::TYPE_NOTE, STATE_PUBLISHED, no subtype
    const customerEmail = before.customer!.email!;
    const logs = sql(`select id, email, mail_type, status from send_logs where created_at >= '${dbNow}';`);
    // A notification to subscribed users (admin) may be attempted and fail (outgoing mail is disabled); fine.
    expect(logs.filter((l) => l[1]?.toLowerCase() === customerEmail.toLowerCase())).toEqual([]);
    console.log(`[db] note ${note.thread_id}: threads.type=${row![0]}; send_logs since ${dbNow}: ${JSON.stringify(logs)}`);
  }, 90_000);

  it("save_draft creates, updates in place, discard_draft removes it", async () => {
    const d1 = await ops.saveDraft(c, 1, `Integration draft v1 ${Date.now()}`);
    expect(d1).toMatchObject({ conversation_id: 1, number: 1, updated: false });
    const d2 = await ops.saveDraft(c, 1, `Integration draft v2 ${Date.now()}`, d1.thread_id);
    expect(d2.thread_id).toBe(d1.thread_id);
    const mid = await ops.getConversation(c, 1);
    const drafts = mid.threads.filter((t) => t.type === "draft");
    expect(drafts.map((t) => t.thread_id)).toEqual([d1.thread_id]);
    expect(drafts[0]!.body).toMatch(/^Integration draft v2/);
    await ops.discardDraft(c, 1, d1.thread_id);
    const end = await ops.getConversation(c, 1);
    expect(end.threads.filter((t) => t.type === "draft")).toEqual([]);
    if (sshHost) expect(sql(`select count(*) from threads where id = ${d1.thread_id};`)).toEqual([["0"]]);
  }, 90_000);

  it("remove_note deletes a note it just added on conversation 1; others' threads are refused; a repeat call fails cleanly", async () => {
    const note = await ops.addNote(c, 1, `Integration note to remove ${Date.now()}`);
    const mid = await ops.getConversation(c, 1);
    expect(mid.threads.find((t) => t.thread_id === note.thread_id)).toMatchObject({ type: "note", can_delete: true, author: { is_current_user: true } });
    const customer = mid.threads.find((t) => t.type === "customer" && t.thread_id !== null)!;
    await expect(ops.removeNote(c, 1, customer.thread_id!)).rejects.toThrow(/customer message; refusing/);
    const res = await ops.removeNote(c, 1, note.thread_id);
    expect(res).toMatchObject({ conversation_id: 1, thread_id: note.thread_id, removed: true });
    const end = await ops.getConversation(c, 1);
    expect(end.threads.some((t) => t.thread_id === note.thread_id)).toBe(false);
    expect(end.status_value).toBe(mid.status_value);
    expect(end.assignee_id).toBe(mid.assignee_id);
    await expect(ops.removeNote(c, 1, note.thread_id)).rejects.toThrow(/not on conversation 1/);
    if (sshHost) expect(sql(`select count(*) from threads where id = ${note.thread_id};`)).toEqual([["0"]]);
  }, 90_000);

  it("writes on Billing conversation 10 are refused", async () => {
    await expect(ops.addNote(c, 10, "should not work")).rejects.toBeInstanceOf(PermissionError);
    await expect(ops.saveDraft(c, 10, "should not work")).rejects.toBeInstanceOf(PermissionError);
    await expect(ops.setConversationStatus(c, 10, "pending")).rejects.toBeInstanceOf(PermissionError);
  }, 60_000);

  it("set_status on conversation 3 (seeded pending, agent's): pending -> active -> closed -> pending, assignee kept, only status lines", async () => {
    const before = await ops.getConversation(c, 3);
    expect(before.status).toBe("pending");
    try {
      expect(await ops.setConversationStatus(c, 3, "pending")).toMatchObject({ already_set: true, changed: false });
      for (const [from, to] of [["pending", "active"], ["active", "closed"], ["closed", "pending"]] as const) {
        const r = await ops.setConversationStatus(c, 3, to);
        expect(r).toMatchObject({ previous_status: from, status: to, changed: true, assignee_id: before.assignee_id });
        expect(r.concurrent_change_detected).toBeUndefined();
      }
      const after = await ops.getConversation(c, 3);
      expect(after.status).toBe("pending");
      expect(after.assignee_id).toBe(before.assignee_id);
      const added = after.threads.slice(before.threads.length);
      expect(added.map((t) => t.type)).toEqual(["lineitem", "lineitem", "lineitem"]);
      if (sshHost) expect(sql("select count(*) from send_logs where customer_id is not null;")).toEqual([["0"]]);
    } finally {
      const now = await ops.getConversation(c, 3);
      if (now.status !== "pending") await ops.setConversationStatus(c, 3, "pending");
    }
  }, 120_000);
});

describe.skipIf(!replyLive)("live send_reply as the restricted agent (sends email; demo only)", () => {
  let c: FreeScoutClient;
  const gate = { enabled: true, mailboxes: [1] };
  beforeAll(() => {
    c = new FreeScoutClient(new Session({ baseUrl: url!, user, password, logger: silentLogger, timeoutMs: 20_000 }));
  });

  /** After FreeScout's 15 s undo window: the thread is a published message and every send_logs row is the customer. */
  async function checkDb(threadId: number, customerEmail: string, dbNow: string | undefined): Promise<void> {
    if (!sshHost) return;
    await new Promise((r) => setTimeout(r, 25_000));
    const [row] = sql(`select type, state, ifnull(subtype,'NULL') from threads where id = ${threadId};`);
    expect(row).toEqual(["2", "2", "NULL"]); // Thread::TYPE_MESSAGE, STATE_PUBLISHED, no subtype
    const [conv] = sql(`select ifnull(cc,'NULL'), ifnull(bcc,'NULL') from threads where id = ${threadId};`);
    expect(conv!.map((v) => (v === "NULL" || v === "[]" ? "" : v))).toEqual(["", ""]);
    const logs = sql(`select id, email, mail_type, status from send_logs where thread_id = ${threadId};`);
    expect(logs.every((l) => l[1]?.toLowerCase() === customerEmail.toLowerCase())).toBe(true);
    const others = sql(`select email from send_logs where created_at >= '${dbNow}' and mail_type = 1;`); // MAIL_TYPE_EMAIL_TO_CUSTOMER
    expect(others.every((l) => l[0]?.toLowerCase() === customerEmail.toLowerCase())).toBe(true);
    console.log(`[db] reply ${threadId}: threads=${JSON.stringify(row)}; send_logs: ${JSON.stringify(logs)}`);
  }

  it("new reply on conversation 1: one message to the customer only, status/assignee kept", async () => {
    const before = await ops.getConversation(c, 1);
    const dbNow = sshHost ? sql("select now();")[0]![0]! : undefined;
    const r = await ops.sendReply(c, 1, { body: `Integration test reply ${Date.now()}` }, gate);
    expect(r).toMatchObject({ conversation_id: 1, sent_to: before.customer!.email, sent_from_draft: false, status: before.status });
    const after = await ops.getConversation(c, 1);
    expect(after.threads.find((t) => t.thread_id === r.thread_id)?.type).toBe("message");
    expect(after.assignee_id).toBe(before.assignee_id);
    await checkDb(r.thread_id, before.customer!.email!, dbNow);
  }, 120_000);

  it("save_draft then send it unchanged: the same thread becomes the message", async () => {
    const before = await ops.getConversation(c, 1);
    const dbNow = sshHost ? sql("select now();")[0]![0]! : undefined;
    const d = await ops.saveDraft(c, 1, `Integration draft to send ${Date.now()}`);
    const r = await ops.sendReply(c, 1, { draftThreadId: d.thread_id }, gate);
    expect(r).toMatchObject({ thread_id: d.thread_id, sent_from_draft: true, sent_to: before.customer!.email });
    await checkDb(d.thread_id, before.customer!.email!, dbNow);
  }, 120_000);

  it("refusals post nothing: Billing conversation 10 is outside the mailbox list; a customer thread is not a draft", async () => {
    await expect(ops.sendReply(c, 10, { body: "should not work" }, gate)).rejects.toThrow();
    const conv = await ops.getConversation(c, 1);
    const customer = conv.threads.find((t) => t.type === "customer" && t.thread_id !== null)!;
    await expect(ops.sendReply(c, 1, { draftThreadId: customer.thread_id! }, gate)).rejects.toThrow(/not a reply draft/);
  }, 60_000);
});

describe.skipIf(!createLive)("live create_conversation as the restricted agent (demo only; leaves a conversation)", () => {
  let c: FreeScoutClient;
  beforeAll(() => {
    c = new FreeScoutClient(new Session({ baseUrl: url!, user, password, logger: silentLogger, timeoutMs: 20_000 }));
  });

  it("draft: a state-1 conversation in Support, recipients stored, no Customer record, nothing emailed", async () => {
    const to = `draft-${Date.now()}@example.com`;
    const dbNow = sshHost ? sql("select now();")[0]![0]! : undefined;
    const r = await ops.createConversation(
      c,
      { mailbox_id: 1, to, cc: ["cc-draft@example.com"], subject: `Integration draft conversation ${Date.now()}`, body: "Draft body\n\nsecond paragraph" },
      { reply: { enabled: false, mailboxes: [] }, createSend: false },
    );
    expect(r).toMatchObject({ mode: "draft", sent: false, mailbox_id: 1, to, cc: ["cc-draft@example.com"] });
    const conv = await ops.getConversation(c, r.conversation_id);
    expect(conv.is_draft_conversation).toBe(true);
    if (!sshHost) return;
    await new Promise((res) => setTimeout(res, 5000));
    const [row] = sql(`select state, mailbox_id, ifnull(customer_id,'NULL'), ifnull(user_id,'NULL') from conversations where id = ${r.conversation_id};`);
    expect(row).toEqual(["1", "1", "NULL", "NULL"]); // STATE_DRAFT, Support, no customer, unassigned
    expect(sql(`select count(*) from emails where email = '${to}';`)).toEqual([["0"]]); // no Customer/Email record
    expect(sql(`select count(*) from send_logs where created_at >= '${dbNow}' and email in ('${to}', 'cc-draft@example.com');`)).toEqual([["0"]]);
    console.log(`[db] draft conversation ${r.conversation_id}: ${JSON.stringify(row)}`);
  }, 90_000);

  it("refusals post nothing: Billing (2) is not accessible; assignee/tags in draft mode; send=true with the gate off", async () => {
    const off = { reply: { enabled: false, mailboxes: [] }, createSend: false };
    const base = { mailbox_id: 1, to: createTo, subject: "should not exist", body: "x" };
    await expect(ops.createConversation(c, { ...base, mailbox_id: 2 }, off)).rejects.toThrow();
    await expect(ops.createConversation(c, { ...base, assignee: "me" }, off)).rejects.toThrow(/assignee only works with send=true/);
    await expect(ops.createConversation(c, { ...base, tags: ["x"] }, off)).rejects.toThrow(/tags only work with send=true/);
    await expect(ops.createConversation(c, { ...base, send: true }, off)).rejects.toThrow(/sending new conversations is disabled/);
  }, 60_000);
});

describe.skipIf(!createSendLive)("live create_conversation send=true (SENDS EMAIL; demo only)", () => {
  let c: FreeScoutClient;
  beforeAll(() => {
    c = new FreeScoutClient(new Session({ baseUrl: url!, user, password, logger: silentLogger, timeoutMs: 20_000 }));
  });

  it("send: one published conversation, one message, emailed to the requested to/cc/bcc only", async () => {
    const dbNow = sshHost ? sql("select now();")[0]![0]! : undefined;
    const cc = "cc-live@example.com";
    const bcc = "bcc-live@example.com";
    const r = await ops.createConversation(
      c,
      { mailbox_id: 1, to: createTo, cc: [cc], bcc: [bcc], subject: `Integration sent conversation ${Date.now()}`, body: "Sent body", status: "pending", assignee: "unassigned", send: true },
      { reply: { enabled: true, mailboxes: [1] }, createSend: true },
    );
    expect(r).toMatchObject({ mode: "sent", sent: true, mailbox_id: 1, to: createTo, cc: [cc], bcc: [bcc], status: "pending" });
    if (!sshHost) return;
    await new Promise((res) => setTimeout(res, 25_000));
    const [row] = sql(`select state, status, ifnull(user_id,'NULL'), customer_email from conversations where id = ${r.conversation_id};`);
    expect(row).toEqual(["2", "2", "NULL", createTo]);
    const [th] = sql(`select type, state from threads where id = ${r.thread_id};`);
    expect(th).toEqual(["2", "2"]);
    const logs = sql(`select email from send_logs where thread_id = ${r.thread_id};`).map((l) => l[0]!.toLowerCase());
    const allowed = new Set([createTo, cc, bcc]);
    expect(logs.every((e) => allowed.has(e))).toBe(true);
    const others = sql(`select email from send_logs where created_at >= '${dbNow}' and mail_type = 1;`).map((l) => l[0]!.toLowerCase());
    expect(others.every((e) => allowed.has(e))).toBe(true);
    console.log(`[db] sent conversation ${r.conversation_id}: ${JSON.stringify(row)}; send_logs: ${JSON.stringify(logs)}`);
  }, 120_000);
});
