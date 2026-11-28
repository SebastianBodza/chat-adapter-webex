/**
 * Reading history from Webex: single messages, thread and channel pages in
 * both directions, thread lists and room info. In group spaces Webex only lets
 * a bot list messages that mention it, so the listed messages here are the
 * user's and all mention the bot; the bot's own reply can be fetched by ID but
 * never shows up in a listing.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type LiveBot, patient, startLiveBot, tag } from "./live-bot";
import { eventually, type WebexMessageInfo } from "./webex-rest";

let bot: LiveBot;
let adapter: LiveBot["adapter"];
let channelId: string;
let t: string;
let root: WebexMessageInfo;
const replyIds: string[] = [];
let channelPostId: string;
let botReplyId: string;

beforeAll(async () => {
  bot = await startLiveBot();
  adapter = patient(bot.adapter);
  channelId = adapter.channelIdFromThreadId(bot.threadIdFor("root"));
  t = tag();
  root = await bot.mentionBot(`history root ${t}`);
  const threadId = bot.threadIdFor(root.id);
  for (let index = 1; index <= 4; index++) {
    replyIds.push((await bot.mentionBot(`reply ${index} ${t}`, { parentId: root.id })).id);
  }
  botReplyId = (await adapter.postMessage(threadId, `bot reply ${t}`)).id;
  channelPostId = (await bot.mentionBot(`top level ${t}`)).id;
  // Webex's mention-filtered listing can lag a few seconds behind new messages.
  await eventually(
    async () => {
      const thread = await adapter.fetchMessages(threadId, { limit: 50 });
      const channel = await adapter.fetchChannelMessages(channelId, { limit: 20 });
      const listed = [...thread.messages, ...channel.messages].map((m) => m.id);
      return [root.id, ...replyIds, channelPostId].every((id) => listed.includes(id)) ? true : undefined;
    },
    { timeoutMs: bot.ctx.timeoutMs, intervalMs: 3000, what: "Webex to list every message the setup posted" }
  );
});

afterAll(async () => {
  await bot?.stop();
});

describe("history", () => {
  it("lists only messages that mention the bot, as Webex allows in group spaces", async () => {
    const { messages } = await adapter.fetchMessages(bot.threadIdFor(root.id), { limit: 50 });
    expect(messages.map((m) => m.id)).not.toContain(botReplyId);
    for (const message of messages) expect(message.isMention).toBe(true);
  });

  it("fetches a single message, and null for a missing one", async () => {
    const threadId = bot.threadIdFor(root.id);
    const message = await adapter.fetchMessage(threadId, botReplyId);
    expect(message).toMatchObject({ id: botReplyId, threadId, text: `bot reply ${t}` });
    expect(message?.author).toMatchObject({ userId: bot.ctx.bot.id, fullName: bot.ctx.bot.name, isMe: true, isBot: true });

    const user = await adapter.fetchMessage(threadId, root.id);
    expect(user?.author).toMatchObject({ userId: bot.ctx.user.id, fullName: bot.ctx.user.name, isMe: false, isBot: false });
    expect(user?.isMention).toBe(true);

    const doomed = await adapter.postMessage(threadId, `doomed ${t}`);
    await adapter.deleteMessage(threadId, doomed.id);
    expect(await adapter.fetchMessage(threadId, doomed.id)).toBeNull();
  });

  it("pages through a thread backward (newest page first, oldest first within it)", async () => {
    const threadId = bot.threadIdFor(root.id);
    const all = [root.id, ...replyIds];

    const first = await adapter.fetchMessages(threadId, { limit: 2 });
    expect(first.messages.map((m) => m.id)).toEqual(all.slice(-2));
    expect(first.nextCursor).toBeDefined();

    const second = await adapter.fetchMessages(threadId, { limit: 2, cursor: first.nextCursor });
    expect(second.messages.map((m) => m.id)).toEqual(all.slice(-4, -2));

    const everything = await adapter.fetchMessages(threadId, { limit: 50 });
    expect(everything.messages.map((m) => m.id)).toEqual(all);
    expect(everything.nextCursor).toBeUndefined();
  });

  it("pages through a thread forward from the oldest message", async () => {
    const threadId = bot.threadIdFor(root.id);
    const all = [root.id, ...replyIds];

    const first = await adapter.fetchMessages(threadId, { limit: 2, direction: "forward" });
    expect(first.messages.map((m) => m.id)).toEqual(all.slice(0, 2));
    const second = await adapter.fetchMessages(threadId, { limit: 2, direction: "forward", cursor: first.nextCursor });
    expect(second.messages.map((m) => m.id)).toEqual(all.slice(2, 4));
    const last = await adapter.fetchMessages(threadId, { limit: 2, direction: "forward", cursor: second.nextCursor });
    expect(last.messages.map((m) => m.id)).toEqual(all.slice(4));
    expect(last.nextCursor).toBeUndefined();
  });

  it("lists only top-level messages for the channel", async () => {
    const page = await adapter.fetchChannelMessages(channelId, { limit: 20 });
    const ids = page.messages.map((m) => m.id);
    expect(ids).toContain(root.id);
    expect(ids).toContain(channelPostId);
    for (const reply of replyIds) expect(ids).not.toContain(reply);
    expect(ids.indexOf(root.id)).toBeLessThan(ids.indexOf(channelPostId));
  });

  it("lists threads with reply counts", async () => {
    const { threads } = await adapter.listThreads(channelId, { limit: 50 });
    const thread = threads.find((candidate) => candidate.rootMessage.id === root.id);
    expect(thread).toMatchObject({ id: bot.threadIdFor(root.id), replyCount: replyIds.length });
    expect(thread?.lastReplyAt).toBeInstanceOf(Date);
  });

  it("fetches thread and channel info from the room", async () => {
    const room = await bot.user.request<{ title: string }>("GET", `/rooms/${encodeURIComponent(bot.ctx.roomId)}`);

    const thread = await adapter.fetchThread(bot.threadIdFor(root.id));
    expect(thread).toMatchObject({ channelId, channelName: room.title, isDM: false });
    expect((thread.metadata as { rootMessage?: { id: string } }).rootMessage?.id).toBe(root.id);

    const channel = await adapter.fetchChannelInfo(channelId);
    expect(channel).toMatchObject({ id: channelId, name: room.title, isDM: false, metadata: { roomId: bot.ctx.roomId, type: "group" } });
  });
});
