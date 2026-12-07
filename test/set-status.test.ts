/**
 * set_status: the pinned form guard, the FREESCOUT_STATUS_ENABLED toggle, and the operation end to end through a real
 * Session + FreeScoutClient against the fake FreeScout (test/fake-freescout.ts).
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FreeScoutClient } from "../src/client.js";
import { describeStatus, loadBaseConfig, parseStatusEnabled } from "../src/config.js";
import { PermissionError } from "../src/errors.js";
import { silentLogger } from "../src/log.js";
import { assertSetStatusForm, buildSetStatusForm, setConversationStatus, type SetStatus } from "../src/operations.js";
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

const wire = (i = 0) => fs.convPosts[i]!.filter(([k]) => k !== "_token");
const posts = () => fs.requests.filter((r) => r.method === "POST");

async function connect(statusEnabled?: boolean) {
  const server = new McpServer({ name: "t", version: "0" });
  registerTools(server, { client, forwardAllow: [], statusEnabled });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "c", version: "0" });
  await Promise.all([server.connect(a), mcp.connect(b)]);
  cleanup = () => Promise.all([mcp.close(), server.close()]);
  return mcp;
}

describe("assertSetStatusForm", () => {
  const ok = { action: "conversation_change_status", conversation_id: "9", status: "2" };

  it("buildSetStatusForm pins active=1, pending=2, closed=3", () => {
    expect(buildSetStatusForm(9, "active")).toEqual({ ...ok, status: "1" });
    expect(buildSetStatusForm(9, "pending")).toEqual(ok);
    expect(buildSetStatusForm(9, "closed")).toEqual({ ...ok, status: "3" });
  });

  it("refuses spam, not_spam, other values, other actions, extra keys and bad ids", () => {
    for (const status of ["4", "0", "not_spam", "", "01", 2, "5"]) expect(() => assertSetStatusForm({ ...ok, status }), String(status)).toThrow(/status is not/);
    expect(() => assertSetStatusForm({ ...ok, action: "conversation_change_user" })).toThrow(/action/);
    expect(() => assertSetStatusForm({ ...ok, user_id: "2" })).toThrow(/unexpected field user_id/);
    expect(() => assertSetStatusForm({ action: ok.action, conversation_id: "9" })).toThrow(/status missing/);
    for (const conversation_id of ["0", "-1", "9,10", ["9"], 9, "99999999999999999999"]) {
      expect(() => assertSetStatusForm({ ...ok, conversation_id }), String(conversation_id)).toThrow(/conversation_id/);
    }
    expect(() => assertSetStatusForm(Object.assign(Object.create({ x: 1 }), ok))).toThrow(/plain object/);
    expect(() => buildSetStatusForm(9, "spam" as SetStatus)).toThrow(/active, pending or closed/);
    expect(() => buildSetStatusForm(9, "toString" as SetStatus)).toThrow(/active, pending or closed/);
  });
});

describe("FREESCOUT_STATUS_ENABLED", () => {
  it("parses on by default; 0/false off; anything else throws", () => {
    for (const v of [undefined, "", " ", "1", "true", "TRUE"]) expect(parseStatusEnabled({ FREESCOUT_STATUS_ENABLED: v }), String(v)).toBe(true);
    for (const v of ["0", "false", " False "]) expect(parseStatusEnabled({ FREESCOUT_STATUS_ENABLED: v }), v).toBe(false);
    for (const v of ["yes", "off", "2"]) expect(() => parseStatusEnabled({ FREESCOUT_STATUS_ENABLED: v }), v).toThrow(/FREESCOUT_STATUS_ENABLED: invalid value/);
    expect(describeStatus(true)).toMatch(/enabled/);
    expect(describeStatus(false)).toMatch(/disabled/);
  });

  it("loadBaseConfig reads it from the server environment", () => {
    const base = { FREESCOUT_URL: "https://fs.example" };
    expect(loadBaseConfig({ ...base }).statusEnabled).toBe(true);
    expect(loadBaseConfig({ ...base, FREESCOUT_STATUS_ENABLED: "0" }).statusEnabled).toBe(false);
    expect(() => loadBaseConfig({ ...base, FREESCOUT_STATUS_ENABLED: "nope" })).toThrow(/FREESCOUT_STATUS_ENABLED/);
  });

  it("set_status is registered by default and removed with statusEnabled=false", async () => {
    let mcp = await connect();
    expect((await mcp.listTools()).tools.map((t) => t.name)).toContain("set_status");
    await cleanup!();
    mcp = await connect(false);
    const names = (await mcp.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain("set_status");
    expect(names).toContain("close_conversation");
  });
});

describe("setConversationStatus (fake FreeScout)", () => {
  it("active -> pending: exact wire form, only a lineitem added, assignee unchanged", async () => {
    fs.addConv(9, { status: 1, assignee_id: 7 });
    const r = await setConversationStatus(client, 9, "pending");
    expect(wire()).toEqual([
      ["action", "conversation_change_status"],
      ["conversation_id", "9"],
      ["status", "2"],
    ]);
    expect(r).toMatchObject({ conversation_id: 9, previous_status: "active", status: "pending", already_set: false, changed: true, assignee_id: 7 });
    expect(r.concurrent_change_detected).toBeUndefined();
    expect(fs.convs.get(9)!.status).toBe(2);
    expect(fs.convs.get(9)!.threads.map((t) => t.type)).toEqual(["customer", "lineitem"]);
  });

  it("reopens a closed conversation as active, and closes", async () => {
    fs.addConv(9, { status: 3, assignee_id: -1 });
    expect(await setConversationStatus(client, 9, "active")).toMatchObject({ previous_status: "closed", status: "active", changed: true, assignee_id: -1 });
    expect(await setConversationStatus(client, 9, "closed")).toMatchObject({ previous_status: "active", status: "closed", changed: true });
    expect(fs.convPosts.map((p) => p.find(([k]) => k === "status")![1])).toEqual(["1", "3"]);
  });

  it("already in that status: no POST", async () => {
    fs.addConv(9, { status: 2 });
    expect(await setConversationStatus(client, 9, "pending")).toMatchObject({ already_set: true, changed: false, previous_status: "pending" });
    expect(posts()).toEqual([]);
  });

  it("refuses Spam and unsent draft conversations without posting", async () => {
    fs.addConv(9, { status: 4 });
    await expect(setConversationStatus(client, 9, "active")).rejects.toThrow(/marked as Spam; refusing/);
    fs.addConv(13, { draft: true, threads: [] });
    await expect(setConversationStatus(client, 13, "pending")).rejects.toThrow(/unsent draft conversation/);
    expect(posts()).toEqual([]);
    expect(fs.convs.get(9)!.status).toBe(4);
  });

  it("refuses bad input before any request", async () => {
    await expect(setConversationStatus(client, 0, "active")).rejects.toThrow(/positive integer/);
    await expect(setConversationStatus(client, 9, "spam" as SetStatus)).rejects.toThrow(/active, pending or closed/);
    expect(fs.requests).toEqual([]);
  });

  it("'Not enough permissions' is a PermissionError", async () => {
    fs.addConv(10);
    await expect(setConversationStatus(client, 10, "pending")).rejects.toBeInstanceOf(PermissionError);
  });

  it("DANGER on a new non-status thread or an assignee change; error when the status did not change", async () => {
    fs.addConv(9);
    fs.misbehave.statusAddsMessage = true;
    await expect(setConversationStatus(client, 9, "pending")).rejects.toThrow(/^DANGER: set_status created thread\(s\) \d+:message/);
    fs.misbehave.statusAddsMessage = false;
    fs.addConv(11, { assignee_id: 7 });
    fs.misbehave.statusReassigns = 8;
    await expect(setConversationStatus(client, 11, "pending")).rejects.toThrow(/^DANGER: after set_status the assignee of conversation 11 changed from 7 to 8/);
    fs.misbehave.statusReassigns = undefined;
    fs.addConv(12);
    fs.misbehave.statusNoop = true;
    await expect(setConversationStatus(client, 12, "pending")).rejects.toThrow(/accepted set_status but conversation 12 shows status active/);
  });

  it("teammate set the same status meanwhile ('Status already set') -> already_set", async () => {
    fs.addConv(9, { status: 1 });
    fs.misbehave.teammate = (c) => {
      c.status = 2;
      c.threads.push({ type: "lineitem", body: "You marked as Pending" });
    };
    expect(await setConversationStatus(client, 9, "pending")).toMatchObject({ already_set: true, changed: false, previous_status: "active" });
  });

  it("teammate changed the status meanwhile -> success with a concurrent-change warning", async () => {
    fs.addConv(9, { status: 1 });
    fs.misbehave.teammate = (c) => {
      c.status = 3;
      c.threads.push({ type: "lineitem", body: "You marked as Closed" });
    };
    const r = await setConversationStatus(client, 9, "pending");
    expect(r).toMatchObject({ changed: true, status: "pending", concurrent_change_detected: true });
    expect(r.warning).toMatch(/re-check the status and assignee of conversation 9/);
  });

  it("through MCP: set_status returns the result as JSON", async () => {
    fs.addConv(9, { status: 3 });
    const mcp = await connect();
    const res = (await mcp.callTool({ name: "set_status", arguments: { conversation_id: 9, status: "active" } })) as { content: Array<{ text: string }>; isError?: boolean };
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(res.content[0]!.text)).toMatchObject({ status: "active", previous_status: "closed", changed: true });
    const bad = (await mcp.callTool({ name: "set_status", arguments: { conversation_id: 9, status: "spam" } })) as { isError?: boolean };
    expect(bad.isError).toBe(true);
  });
});
