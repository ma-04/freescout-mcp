/**
 * move_conversation: the pinned form guard, the FREESCOUT_MOVE_ENABLED switch and the operation end to end against the
 * fake FreeScout (test/fake-freescout.ts simulates the Move dialog and conversation_move).
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FreeScoutClient } from "../src/client.js";
import { describeMove, loadBaseConfig, parseMoveEnabled } from "../src/config.js";
import { silentLogger } from "../src/log.js";
import * as cheerio from "cheerio";
import { assertMoveForm, buildMoveForm, moveConversation, parseMoveTargets, POSSIBLY_MOVED } from "../src/operations.js";
import { Session } from "../src/session.js";
import { registerTools } from "../src/tools/index.js";
import { FakeFreeScout } from "./fake-freescout.js";

let fs: FakeFreeScout;
let client: FreeScoutClient;
let cleanup: (() => Promise<unknown>) | undefined;

beforeEach(async () => {
  fs = new FakeFreeScout();
  await fs.start();
  client = new FreeScoutClient(new Session({ baseUrl: fs.base, cookie: fs.mintLoggedInCookie(), logger: silentLogger, timeoutMs: 5000 }));
});
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  await fs.stop();
});

async function connect(moveEnabled?: boolean) {
  const server = new McpServer({ name: "t", version: "0" });
  registerTools(server, { client, forwardAllow: [], ...(moveEnabled === undefined ? {} : { moveEnabled }) });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "c", version: "0" });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  cleanup = () => Promise.all([mcp.close(), server.close()]);
  return mcp;
}

describe("assertMoveForm", () => {
  const ok = { action: "conversation_move", conversation_id: "9", mailbox_id: "2" };

  it("accepts exactly the move form and buildMoveForm produces it", () => {
    expect(buildMoveForm(9, 2)).toEqual(ok);
    expect(() => assertMoveForm(ok)).not.toThrow();
  });

  it("rejects mailbox_email, extra keys, other actions and bad ids", () => {
    expect(() => assertMoveForm({ ...ok, mailbox_email: "x@y.example" })).toThrow(/unexpected field mailbox_email/);
    expect(() => assertMoveForm({ ...ok, folder_id: "1" })).toThrow(/unexpected field folder_id/);
    expect(() => assertMoveForm({ ...ok, action: "conversation_merge" })).toThrow(/action/);
    const { mailbox_id: _m, ...noMailbox } = ok;
    expect(() => assertMoveForm(noMailbox)).toThrow(/mailbox_id missing/);
    for (const bad of ["0", "-1", "", "1,2", "02", 2, "9007199254740993"]) {
      expect(() => assertMoveForm({ ...ok, mailbox_id: bad }), String(bad)).toThrow(/mailbox_id is not/);
    }
    expect(() => assertMoveForm([ok])).toThrow(/not a plain object/);
  });
});

describe("FREESCOUT_MOVE_ENABLED", () => {
  it("is on by default and for 1/true, off for 0/false, and refuses anything else", () => {
    for (const v of [undefined, "", "  ", "1", "true", "TRUE"]) expect(parseMoveEnabled({ FREESCOUT_MOVE_ENABLED: v }), String(v)).toBe(true);
    for (const v of ["0", "false", " False "]) expect(parseMoveEnabled({ FREESCOUT_MOVE_ENABLED: v }), v).toBe(false);
    for (const v of ["yes", "no", "off", "2"]) expect(() => parseMoveEnabled({ FREESCOUT_MOVE_ENABLED: v }), v).toThrow(/FREESCOUT_MOVE_ENABLED: invalid value/);
    expect(loadBaseConfig({ FREESCOUT_URL: "https://x.example" }).moveEnabled).toBe(true);
    expect(loadBaseConfig({ FREESCOUT_URL: "https://x.example", FREESCOUT_MOVE_ENABLED: "0" }).moveEnabled).toBe(false);
    expect(describeMove(true)).toMatch(/enabled/);
    expect(describeMove(false)).toMatch(/disabled/);
  });

  it("registers move_conversation by default and drops it when disabled", async () => {
    let names = (await (await connect()).listTools()).tools.map((t) => t.name);
    expect(names).toContain("move_conversation");
    await cleanup?.();
    names = (await (await connect(false)).listTools()).tools.map((t) => t.name);
    expect(names).not.toContain("move_conversation");
  });
});

describe("moveConversation", () => {
  it("moves to an offered mailbox with the pinned form and confirms it", async () => {
    fs.addConv(5);
    const r = await moveConversation(client, 5, 2);
    expect(fs.movePosts).toEqual([[["action", "conversation_move"], ["conversation_id", "5"], ["mailbox_id", "2"]]]);
    expect(r).toMatchObject({ conversation_id: 5, previous_mailbox_id: 1, mailbox_id: 2, changed: true, already_in_mailbox: false, assignee_changed: false });
    expect(r.warning).toBeUndefined();
    expect(fs.convs.get(5)!.mailbox_id).toBe(2);
  });

  it("does not post when the conversation is already in the mailbox", async () => {
    fs.addConv(5);
    const r = await moveConversation(client, 5, 1);
    expect(r).toMatchObject({ already_in_mailbox: true, changed: false, mailbox_id: 1 });
    expect(fs.movePosts).toEqual([]);
  });

  it("refuses a mailbox the Move dialog does not offer, listing the offered ones", async () => {
    fs.addConv(5);
    await expect(moveConversation(client, 5, 99)).rejects.toThrow(/Mailbox 99 is not offered.*Offered: 2 \(Sales\)/);
    expect(fs.movePosts).toEqual([]);
  });

  it("refuses draft conversations", async () => {
    fs.addConv(5, { draft: true, threads: [{ id: 3000, type: "draft", body: "d" }] });
    await expect(moveConversation(client, 5, 2)).rejects.toThrow(/draft conversation/);
    expect(fs.movePosts).toEqual([]);
  });

  it("reports FreeScout's unassignment when the assignee lacks access", async () => {
    fs.addConv(5);
    fs.misbehave.moveSetsAssignee = -1;
    const r = await moveConversation(client, 5, 2);
    expect(r).toMatchObject({ assignee_changed: true, previous_assignee_id: 7, assignee_id: -1 });
    expect(r.warning).toMatch(/to unassigned/);
  });

  it("fails loudly when the move did not happen or created a message", async () => {
    fs.addConv(5);
    fs.misbehave.moveNoop = true;
    await expect(moveConversation(client, 5, 2)).rejects.toThrow(/is in mailbox 1 afterwards/);
    fs.misbehave.moveNoop = false;
    fs.misbehave.moveAddsMessage = true;
    await expect(moveConversation(client, 5, 2)).rejects.toThrow(/DANGER: after move_conversation, conversation 5 has new thread/);
  });

  it("surfaces FreeScout's permission error through the tool", async () => {
    fs.addConv(10);
    const mcp = await connect();
    const res = (await mcp.callTool({ name: "move_conversation", arguments: { conversation_id: 10, mailbox_id: 2 } })) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toMatch(/PermissionError|Not enough permissions/);
  });

  it("refuses, without posting, when a teammate moved the conversation during the call", async () => {
    fs.addConv(5);
    fs.moveMailboxes.push({ id: 3, name: "Billing", email: "billing@fake.example" });
    fs.misbehave.teammateMovesBeforeDialog = 3;
    await expect(moveConversation(client, 5, 2)).rejects.toThrow(/no longer in mailbox 1 .*Nothing was changed/);
    expect(fs.movePosts).toEqual([]);
  });

  it("FREESCOUT_REPLY_MAILBOXES: refuses moving a conversation into a reply mailbox from another one", async () => {
    fs.addConv(5, { mailbox_id: 2 });
    const gate = { enabled: true, mailboxes: [1] };
    await expect(moveConversation(client, 5, 1, gate)).rejects.toThrow(/FREESCOUT_REPLY_MAILBOXES/);
    expect(fs.movePosts).toEqual([]);
    // Out of a reply mailbox, or with no mailbox limit / replies off, moving is allowed.
    fs.addConv(6);
    expect((await moveConversation(client, 6, 2, gate)).changed).toBe(true);
    expect((await moveConversation(client, 5, 1, { enabled: true, mailboxes: [] })).changed).toBe(true);
    fs.addConv(7, { mailbox_id: 2 });
    expect((await moveConversation(client, 7, 1, { enabled: false, mailboxes: [1] })).changed).toBe(true);
  });

  it("a dropped connection after the POST is POSSIBLY MOVED, not a plain failure", async () => {
    fs.addConv(5);
    fs.misbehave.moveDropsConnection = true;
    await expect(moveConversation(client, 5, 2)).rejects.toThrow(POSSIBLY_MOVED);
  });

  it("a 403 on the re-read says the move was accepted and not to retry", async () => {
    fs.addConv(5);
    fs.misbehave.rereadForbiddenAfterMove = true;
    await expect(moveConversation(client, 5, 2)).rejects.toThrow(/accepted move_conversation .*denies this account access.*Do not retry/);
  });

  it("reports a status change and an assignee change together", async () => {
    fs.addConv(5);
    fs.misbehave.moveSetsStatus = 3;
    fs.misbehave.moveSetsAssignee = 8;
    const r = await moveConversation(client, 5, 2);
    expect(r.assignee_changed).toBe(true);
    expect(r.warning).toMatch(/status .* changed from active to closed/i);
    expect(r.warning).toMatch(/from you \(7\) to user 8 during the move \(.*a teammate may have/);
  });

  it("an unassigned conversation assigned meanwhile is not blamed on FreeScout's access rule", async () => {
    fs.addConv(5, { assignee_id: -1 });
    fs.misbehave.moveSetsAssignee = 7;
    const r = await moveConversation(client, 5, 2);
    expect(r.warning).toMatch(/from unassigned to you \(7\) during the move/);
    expect(r.warning).not.toMatch(/no access/);
  });
});

describe("parseMoveTargets", () => {
  const page = (html: string) => ({ $: cheerio.load(html), url: "x", status: 200 });
  const sel = (opts: string) => page(`<select class="form-control move-conv-mailbox-id">${opts}</select>`);

  it("reads id, name and email; keeps parentheses in names; skips bad, disabled and repeated options", () => {
    expect(
      parseMoveTargets(
        sel(
          `<option value="2">Sales &nbsp;(sales@x.example)</option>` +
            `<option value="3">Support (EU) &nbsp;(eu@x.example)</option>` +
            `<option value="4">Billing (EU)</option>` +
            `<option value="5">&lt;b&gt;Odd&lt;/b&gt; &amp; Co &nbsp;(odd@x.example)</option>` +
            `<option value="0">zero</option><option value="">empty</option><option value="01">lead</option>` +
            `<option value="9007199254740993">huge</option><option value="6" disabled>off</option>` +
            `<option value="2">Sales again</option>`,
        ),
      ),
    ).toEqual([
      { id: 2, name: "Sales", email: "sales@x.example" },
      { id: 3, name: "Support (EU)", email: "eu@x.example" },
      { id: 4, name: "Billing (EU)", email: null },
      { id: 5, name: "<b>Odd</b> & Co", email: "odd@x.example" },
    ]);
  });

  it("an empty select is no targets; no select is not the Move dialog", () => {
    expect(parseMoveTargets(sel(""))).toEqual([]);
    expect(parseMoveTargets(page(`<input class="move-conv-mailbox-email">`))).toBeNull();
  });
});
