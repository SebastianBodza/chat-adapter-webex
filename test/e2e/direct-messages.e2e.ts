/**
 * 1:1 conversations: a person writing to the bot, the bot opening a DM, and
 * editing / reading DM messages (Webex needs the DM's room ID for both).
 */
import { createWebexAdapter } from "@bitbasti/chat-adapter-webex";
import { createMemoryState } from "@chat-adapter/state-memory";
import { Chat } from "chat";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readEnv } from "./env";
import { type LiveBot, startLiveBot, tag } from "./live-bot";
import { eventually, type WebexMessageInfo } from "./webex-rest";

let bot: LiveBot;

beforeAll(async () => {
  bot = await startLiveBot();
});

afterAll(async () => {
  await bot?.stop();
});

/** The user's 1:1 conversation with the bot, newest first. */
async function directMessages(): Promise<WebexMessageInfo[]> {
  const result = await bot.user.request<{ items: WebexMessageInfo[] }>(
    "GET",
    `/messages/direct?personId=${encodeURIComponent(bot.ctx.bot.id)}`
  );
  return result.items;
}

function waitForDirect(match: (message: WebexMessageInfo) => boolean, what: string): Promise<WebexMessageInfo> {
  return eventually(
    async () => (await directMessages()).find((message) => message.personId === bot.ctx.bot.id && match(message)),
    { timeoutMs: bot.ctx.timeoutMs, what }
  );
}

describe("direct messages", () => {
  it("delivers a DM to onDirectMessage and replies in the DM", async () => {
    const t = tag();
    bot.handlers.direct = async (thread, message) => {
      if (message.text.includes(t)) await thread.post(`dm reply ${t}`);
    };

    const sent = await bot.user.sendMessage({ toPersonId: bot.ctx.bot.id, markdown: `hello bot ${t}` });
    const { thread, message } = await bot.waitFor("direct", (event) => event.message.text.includes(t), "the DM");

    expect(message.id).toBe(sent.id);
    expect(message.text).toBe(`hello bot ${t}`);
    expect(message.author).toMatchObject({ userId: bot.ctx.user.id, isBot: false, isMe: false });
    expect(thread.isDM).toBe(true);
    expect(bot.adapter.isDM(thread.id)).toBe(true);
    expect(thread.id).toBe(await bot.adapter.openDM(bot.ctx.user.id));
    expect(bot.events.filter((event) => event.type === "mention" && event.message.id === sent.id)).toHaveLength(0);

    const reply = await waitForDirect((m) => m.text === `dm reply ${t}`, "the DM reply");
    expect(reply.roomId).toBe(sent.roomId);
    expect(reply.parentId).toBeUndefined();
  });

  it("opens a DM by person ID, posts, edits and deletes in it", async () => {
    const t = tag();
    const threadId = await bot.adapter.openDM(bot.ctx.user.id);
    expect(bot.adapter.isDM(threadId)).toBe(true);

    const thread = bot.chat.thread(threadId);
    const sent = await thread.post(`opened by the bot ${t}`);
    const stored = await waitForDirect((m) => m.id === sent.id, "the bot-initiated DM");
    expect(stored.text).toBe(`opened by the bot ${t}`);

    await sent.edit(`edited in the DM ${t}`);
    expect((await bot.user.getMessage(sent.id)).text).toBe(`edited in the DM ${t}`);

    await sent.delete();
    await eventually(async () => ((await bot.user.findMessage(sent.id)) ? undefined : true), {
      timeoutMs: bot.ctx.timeoutMs,
      what: "the deleted DM to disappear",
    });
  });

  it("reads the DM history, including the bot's own messages", async () => {
    const t = tag();
    const threadId = await bot.adapter.openDM(bot.ctx.user.id);
    const mine = await bot.adapter.postMessage(threadId, `history bot ${t}`);
    const theirs = await bot.user.sendMessage({ toPersonId: bot.ctx.bot.id, markdown: `history user ${t}` });
    await bot.waitFor("direct", (event) => event.message.id === theirs.id, "the DM");

    const page = await bot.adapter.fetchMessages(threadId, { limit: 10 });
    const ids = page.messages.map((message) => message.id);
    expect(ids).toContain(mine.id);
    expect(ids).toContain(theirs.id);
    // Oldest first, like every other adapter.
    expect(ids.indexOf(mine.id)).toBeLessThan(ids.indexOf(theirs.id));

    const info = await bot.adapter.fetchThread(threadId);
    expect(info).toMatchObject({ id: threadId, isDM: true });
  });

  it("finds the DM on an instance with empty state (#30, #31)", async () => {
    const t = tag();
    const sent = await bot.adapter.postMessage(await bot.adapter.openDM(bot.ctx.user.id), `fresh instance ${t}`);

    // A second deployment with its own, empty state: it only has Webex to ask.
    const adapter = createWebexAdapter({ botToken: readEnv().botToken });
    const chat = new Chat({ userName: "e2e-fresh", adapters: { webex: adapter }, state: createMemoryState(), logger: "silent" });
    await chat.initialize();
    const threadId = await adapter.openDM(bot.ctx.user.id);
    const page = await adapter.fetchMessages(threadId, { limit: 10 });
    expect(page.messages.map((message) => message.id)).toContain(sent.id);

    const roomId = (await directMessages())[0]?.roomId as string;
    const roomChannel = adapter.channelIdFromThreadId(adapter.encodeThreadId({ roomId, rootMessageId: "root" }));
    // Webex's listings can lag behind a new message.
    const listed = await eventually(
      async () => (await adapter.listThreads(roomChannel)).threads.find((thread) => thread.id === threadId),
      { timeoutMs: bot.ctx.timeoutMs, intervalMs: 3000, what: "the DM thread in the listing" }
    );
    expect(listed.id).toBe(threadId);
  });
});
