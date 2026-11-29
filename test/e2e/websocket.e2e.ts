/**
 * Websocket mode against real Webex, with no public URL: the bot connects out
 * to Webex's websocket. Runs in its own suite (`npm run test:e2e:websocket`),
 * whose setup registers no webhooks, so every event here came over the socket.
 *
 * Covers the persistent connection (`mode: "websocket"`) and the serverless
 * listener, which forwards each event to the bot's own webhook route.
 */
import { Actions, Button, Card, CardText } from "chat";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readEnv } from "./env";
import { E2E_DEVICE_NAME } from "./global-setup";
import { type LiveBot, pressButton, startLiveBot, tag, type Transport, waitForBotMessage } from "./live-bot";
import { eventually, WebexClient } from "./webex-rest";

async function e2eDevices(): Promise<number> {
  const devices = await new WebexClient(readEnv().botToken).listDevices();
  return devices.filter((device) => device.name === E2E_DEVICE_NAME).length;
}

function suite(transport: Transport) {
  let bot: LiveBot;

  beforeAll(async () => {
    bot = await startLiveBot({ transport });
  });

  afterAll(async () => {
    await bot?.stop();
  });

  it("registers one device for the connection", async () => {
    expect(await e2eDevices()).toBe(1);
  });

  it("delivers a mention, and the reply lands in its thread", async () => {
    const t = tag();
    bot.handlers.mention = async (thread, message) => {
      if (message.text.includes(t)) await thread.post(`pong ${t}`);
    };

    const sent = await bot.mentionBot(`ping ${t}`);
    const { thread, message } = await bot.waitFor("mention", (event) => event.message.text.includes(t), "the mention");

    // The same ids as a webhook delivery: Webex's REST ids, not the websocket's UUIDs.
    expect(message.id).toBe(sent.id);
    expect(message.author).toMatchObject({ userId: bot.ctx.user.id, isMe: false });
    expect(thread.id).toBe(bot.threadIdFor(sent.id));
    await waitForBotMessage(bot, (m) => m.text?.includes(`pong ${t}`) ?? false, "the reply in the thread", {
      parentId: sent.id,
    });
    // The bot's own reply comes back over the socket too, and must not reach a handler.
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect(bot.events.filter((event) => "message" in event && event.message.text.includes(`pong ${t}`))).toHaveLength(0);
  });

  it("delivers a direct message", async () => {
    const t = tag();
    bot.handlers.direct = async (thread, message) => {
      if (message.text.includes(t)) await thread.post(`dm pong ${t}`);
    };

    const sent = await bot.user.sendMessage({ toPersonId: bot.ctx.bot.id, markdown: `dm ping ${t}` });
    const { thread, message } = await bot.waitFor("direct", (event) => event.message.text.includes(t), "the DM");
    expect(message.id).toBe(sent.id);
    expect(thread.isDM).toBe(true);
  });

  it("delivers a card action once", async () => {
    const t = tag();
    bot.handlers.mention = async (thread, message) => {
      if (!message.text.includes(t)) return;
      await thread.post(Card({ title: `Card ${t}`, children: [CardText("Pick"), Actions([Button({ id: "approve", label: "Approve", value: "yes" })])] }));
    };
    const root = await bot.mentionBot(`card please ${t}`);
    const card = await waitForBotMessage(bot, (m) => JSON.stringify(m.attachments ?? []).includes(`Card ${t}`), "the card", {
      parentId: root.id,
    });

    await pressButton(bot, card, "Approve");
    const { event } = await bot.waitFor("action", (e) => e.event.messageId === card.id, "the button press");
    expect(event).toMatchObject({ actionId: "approve", value: "yes", threadId: bot.threadIdFor(root.id) });
    expect(event.user).toMatchObject({ userId: bot.ctx.user.id });
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect(bot.events.filter((e) => e.type === "action" && e.event.messageId === card.id)).toHaveLength(1);
  });

  if (transport === "websocket") {
    it("refuses plain webhooks", async () => {
      const response = await bot.adapter.handleWebhook(
        new Request("http://localhost/api/webhooks/webex", { method: "POST", body: "{}" })
      );
      expect(response.status).toBe(405);
    });
  } else {
    it("forwarded the events to the webhook route", () => {
      expect(bot.webhookResponses.length).toBeGreaterThan(0);
      expect(bot.webhookResponses.every((status) => status === 200)).toBe(true);
    });
  }

  it("deletes its device when it stops", async () => {
    await bot.stop();
    bot = undefined as unknown as LiveBot;
    await eventually(async () => ((await e2eDevices()) === 0 ? true : undefined), {
      timeoutMs: 20_000,
      what: "the device to be deleted",
    });
  });
}

describe("websocket mode (persistent connection)", () => suite("websocket"));
describe("websocket listener (serverless, forwarding to the webhook route)", () => suite("listener"));
