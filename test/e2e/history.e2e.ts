/**
 * Reading history from Webex: single messages, thread and channel pages in
 * both directions, thread lists and room info. In group spaces Webex only lets
 * a bot list messages that mention it, so the user's messages here all do.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type LiveBot, startLiveBot, tag } from "./live-bot";
import type { WebexMessageInfo } from "./webex-rest";

let bot: LiveBot;
let channelId: string;
let t: string;
let root: WebexMessageInfo;
const replyIds: string[] = [];
let channelPostId: string;

beforeAll(async () => {
  bot = await startLiveBot();
  channelId = bot.adapter.channelIdFromThreadId(bot.threadIdFor("root"));
  t = tag();
  root = await bot.mentionBot(`history root ${t}`);
  const threadId = bot.threadIdFor(root.id);
  for (let index = 1; index <= 3; index++) {
    replyIds.push((await bot.adapter.postMessage(threadId, `reply ${index} ${t}`)).id);
  }
  replyIds.push((await bot.mentionBot(`reply 4 ${t}`, { parentId: root.id })).id);
  channelPostId = (await bot.adapter.postChannelMessage(channelId, `top level ${t}`)).id;
});

afterAll(async () => {
  await bot?.stop();
});

describe("history", () => {
  it("fetches a single message, and null for a missing one", async () => {
    const threadId = bot.threadIdFor(root.id);
    const message = await bot.adapter.fetchMessage(threadId, replyIds[0] ?? "");
    expect(message).toMatchObject({ id: replyIds[0], threadId, text: `reply 1 ${t}` });
    expect(message?.author).toMatchObject({ userId: bot.ctx.bot.id, isMe: true, isBot: true });

    const user = await bot.adapter.fetchMessage(threadId, root.id);
    expect(user?.author).toMatchObject({ userId: bot.ctx.user.id, isMe: false });
    expect(user?.isMention).toBe(true);

    const doomed = await bot.adapter.postMessage(threadId, `doomed ${t}`);
    await bot.adapter.deleteMessage(threadId, doomed.id);
    expect(await bot.adapter.fetchMessage(threadId, doomed.id)).toBeNull();
  });

  it("pages through a thread backward (newest page first, oldest first within it)", async () => {
    const threadId = bot.threadIdFor(root.id);
    const all = [root.id, ...replyIds];

    const first = await bot.adapter.fetchMessages(threadId, { limit: 2 });
    expect(first.messages.map((m) => m.id)).toEqual(all.slice(-2));
    expect(first.nextCursor).toBeDefined();

    const second = await bot.adapter.fetchMessages(threadId, { limit: 2, cursor: first.nextCursor });
    expect(second.messages.map((m) => m.id)).toEqual(all.slice(-4, -2));

    const everything = await bot.adapter.fetchMessages(threadId, { limit: 50 });
    expect(everything.messages.map((m) => m.id)).toEqual(all);
    expect(everything.nextCursor).toBeUndefined();
  });

  it("pages through a thread forward from the oldest message", async () => {
    const threadId = bot.threadIdFor(root.id);
    const all = [root.id, ...replyIds];

    const first = await bot.adapter.fetchMessages(threadId, { limit: 2, direction: "forward" });
    expect(first.messages.map((m) => m.id)).toEqual(all.slice(0, 2));
    const second = await bot.adapter.fetchMessages(threadId, { limit: 2, direction: "forward", cursor: first.nextCursor });
    expect(second.messages.map((m) => m.id)).toEqual(all.slice(2, 4));
    const last = await bot.adapter.fetchMessages(threadId, { limit: 2, direction: "forward", cursor: second.nextCursor });
    expect(last.messages.map((m) => m.id)).toEqual(all.slice(4));
    expect(last.nextCursor).toBeUndefined();
  });

  it("lists only top-level messages for the channel", async () => {
    const page = await bot.adapter.fetchChannelMessages(channelId, { limit: 20 });
    const ids = page.messages.map((m) => m.id);
    expect(ids).toContain(root.id);
    expect(ids).toContain(channelPostId);
    for (const reply of replyIds) expect(ids).not.toContain(reply);
    expect(ids.indexOf(root.id)).toBeLessThan(ids.indexOf(channelPostId));
  });

  it("lists threads with reply counts", async () => {
    const { threads } = await bot.adapter.listThreads(channelId, { limit: 50 });
    const thread = threads.find((candidate) => candidate.rootMessage.id === root.id);
    expect(thread).toMatchObject({ id: bot.threadIdFor(root.id), replyCount: replyIds.length });
    expect(thread?.lastReplyAt).toBeInstanceOf(Date);
  });

  it("fetches thread and channel info from the room", async () => {
    const room = await bot.user.request<{ title: string }>("GET", `/rooms/${encodeURIComponent(bot.ctx.roomId)}`);

    const thread = await bot.adapter.fetchThread(bot.threadIdFor(root.id));
    expect(thread).toMatchObject({ channelId, channelName: room.title, isDM: false });
    expect((thread.metadata as { rootMessage?: { id: string } }).rootMessage?.id).toBe(root.id);

    const channel = await bot.adapter.fetchChannelInfo(channelId);
    expect(channel).toMatchObject({ id: channelId, name: room.title, isDM: false, metadata: { roomId: bot.ctx.roomId, type: "group" } });
  });
});
