/**
 * Webhook signature checks on the real public endpoint, and how real Webex
 * failures surface as adapter errors.
 */
import { createHmac } from "node:crypto";
import {
  AuthenticationError,
  createWebexAdapter,
  ResourceNotFoundError,
} from "@bitbasti/chat-adapter-webex";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type LiveBot, startLiveBot, tag } from "./live-bot";

let bot: LiveBot;

beforeAll(async () => {
  bot = await startLiveBot();
});

afterAll(async () => {
  await bot?.stop();
});

const endpoint = () => `${bot.ctx.publicUrl}/api/webhooks/webex`;

function post(body: string, signature?: string): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (signature) headers["x-spark-signature"] = signature;
  // ngrok's free tier shows a browser warning page unless this header is set.
  headers["ngrok-skip-browser-warning"] = "1";
  return fetch(endpoint(), { method: "POST", headers, body });
}

describe("webhook security", () => {
  const body = JSON.stringify({ resource: "messages", event: "created", data: { id: "forged" } });

  it("rejects a webhook without a signature", async () => {
    expect((await post(body)).status).toBe(401);
  });

  it("rejects a webhook signed with the wrong secret", async () => {
    const signature = createHmac("sha1", "not-the-secret").update(body).digest("hex");
    expect((await post(body, signature)).status).toBe(401);
  });

  it("accepts a correctly signed webhook (and ignores an unknown message)", async () => {
    const signature = createHmac("sha1", bot.ctx.webhookSecret).update(body).digest("hex");
    const response = await post(body, signature);
    expect(response.status).toBe(200);
    expect(bot.handlerErrors).toHaveLength(0);
  });
});

describe("Webex errors", () => {
  it("raises AuthenticationError for an invalid bot token", async () => {
    const adapter = createWebexAdapter({ botToken: "invalid-token", webhookSecret: "x", botUserId: "unused" });
    await expect(adapter.postMessage(bot.threadIdFor("root"), `nope ${tag()}`)).rejects.toBeInstanceOf(AuthenticationError);
  });

  it("raises ResourceNotFoundError when deleting a message that is gone", async () => {
    const channelId = bot.adapter.channelIdFromThreadId(bot.threadIdFor("root"));
    const sent = await bot.adapter.postChannelMessage(channelId, `gone ${tag()}`);
    await bot.adapter.deleteMessage(channelId, sent.id);
    await expect(bot.adapter.deleteMessage(channelId, sent.id)).rejects.toBeInstanceOf(ResourceNotFoundError);
  });
});
