#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { FreeScoutClient } from "./client.js";
import { describeMove, describeStatus, loadConfig } from "./config.js";
import { describeForwarding } from "./forward-allow.js";
import { addSecret, log, redact } from "./log.js";
import { describeCreate, describeReply, REPLY_DISABLED } from "./reply-gate.js";
import { Session } from "./session.js";
import { registerTools } from "./tools/index.js";
import { VERSION } from "./version.js";

export { VERSION };

async function main(): Promise<void> {
  const config = loadConfig();
  addSecret(config.password, true);
  const session = new Session({
    baseUrl: config.baseUrl,
    cookie: config.cookie,
    user: config.user,
    password: config.password,
    timeoutMs: config.timeoutMs,
  });
  const client = new FreeScoutClient(session);

  const server = new McpServer({ name: "freescout-mcp", version: VERSION });
  const reply = config.reply ?? REPLY_DISABLED;
  // FREESCOUT_CREATE_SEND counts only together with FREESCOUT_REPLY_ENABLED (loadBaseConfig already enforces it).
  const createSend = config.createSend === true && reply.enabled;
  registerTools(server, { client, forwardAllow: config.forwardAllow, statsDelayMs: config.statsDelayMs, reply, createSend, moveEnabled: config.moveEnabled !== false, statusEnabled: config.statusEnabled !== false });

  await server.connect(new StdioServerTransport());
  log.info(
    `ready for ${session.baseUrl.origin} (auth: ${config.cookie ? "cookie" : "credentials"}${
      session.canAutoLogin ? ", auto re-login enabled" : ""
    })`,
  );
  log.info(describeForwarding(config.forwardAllow));
  log.info(describeReply(reply));
  log.info(describeCreate(reply, createSend));
  log.info(describeMove(config.moveEnabled !== false));
  log.info(describeStatus(config.statusEnabled !== false));
}

main().catch((e) => {
  log.error(`fatal: ${redact(e)}`);
  process.exit(1);
});
