/**
 * Mentions, threads, subscriptions, formatting, edits, deletes and streaming
 * in a real Webex group space.
 */
import { ValidationError } from "@bitbasti/chat-adapter-webex";
import { Card, CardText, NotImplementedError, paragraph, root, strong, text } from "chat";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type LiveBot, startLiveBot, tag, waitForBotMessage } from "./live-bot";
import { eventually } from "./webex-rest";

let bot: LiveBot;
let channelId: string;

beforeAll(async () => {
  bot = await startLiveBot();
  channelId = bot.adapter.channelIdFromThreadId(bot.threadIdFor("root"));
});

afterAll(async () => {
  await bot?.stop();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("bot identity", () => {
  it("discovers its Webex identity via /people/me", () => {
    expect(bot.adapter.botUserId).toBe(bot.ctx.bot.id);
  });
});

describe("mentions and threads", () => {
  it("delivers a mention with its text, author and thread, and replies in that thread", async () => {
    const t = tag();
    bot.handlers.mention = async (thread, message) => {
      if (message.text.includes(t)) await thread.post(`pong ${t}`);
    };

    const sent = await bot.mentionBot(`ping ${t}`);
    const { thread, message } = await bot.waitFor("mention", (event) => event.message.text.includes(t), "the mention");

    expect(message.id).toBe(sent.id);
    expect(message.isMention).toBe(true);
    expect(message.text).toContain(`ping ${t}`);
    expect(message.author).toMatchObject({ userId: bot.ctx.user.id, fullName: bot.ctx.user.name, isBot: false, isMe: false });
    expect(thread.id).toBe(bot.threadIdFor(sent.id));
    expect(thread.isDM).toBe(false);

    const reply = await waitForBotMessage(bot, (m) => m.text?.includes(`pong ${t}`) ?? false, "the reply in the thread", {
      parentId: sent.id,
    });
    expect(reply.parentId).toBe(sent.id);
  });

  it("delivers follow-ups in a subscribed thread to onSubscribedMessage", async () => {
    const t = tag();
    bot.handlers.mention = async (thread, message) => {
      if (!message.text.includes(t)) return;
      await thread.subscribe();
      await thread.post(`subscribed ${t}`);
    };
    bot.handlers.subscribed = async (thread, message) => {
      if (message.text.includes(`second ${t}`)) await thread.post(`follow-up seen ${t}`);
    };

    const first = await bot.mentionBot(`first ${t}`);
    await waitForBotMessage(bot, (m) => m.text?.includes(`subscribed ${t}`) ?? false, "the subscribe confirmation", {
      parentId: first.id,
    });
    // In group spaces Webex only sends a bot the messages that mention it.
    const second = await bot.mentionBot(`second ${t}`, { parentId: first.id });

    const { thread, message } = await bot.waitFor(
      "subscribed",
      (event) => event.message.text.includes(`second ${t}`),
      "the subscribed follow-up"
    );
    expect(message.id).toBe(second.id);
    expect(thread.id).toBe(bot.threadIdFor(first.id));
    expect(await thread.isSubscribed()).toBe(true);
    expect(bot.events.filter((event) => event.type === "mention" && event.message.id === second.id)).toHaveLength(0);
    await waitForBotMessage(bot, (m) => m.text?.includes(`follow-up seen ${t}`) ?? false, "the follow-up reply", {
      parentId: first.id,
    });
  });

  it("ignores its own messages", async () => {
    const t = tag();
    await bot.chat.channel(channelId).post(`own message ${t}`);
    await sleep(5000);
    const seen = bot.events.filter((event) => "message" in event && event.message.text.includes(t));
    expect(seen).toHaveLength(0);
  });
});

describe("formatting", () => {
  it("posts markdown, emoji placeholders and AST content as Webex markdown", async () => {
    const t = tag();
    const channel = bot.chat.channel(channelId);

    const markdown = await channel.post({ markdown: `**bold** _italic_ [link](https://example.com) \`code\` ${t}\n\n- one\n- two` });
    const emoji = await channel.post(`thumbs {{emoji:thumbs_up}} ${t}`);
    const ast = await channel.post({ ast: root([paragraph([strong([text("from AST")]), text(` ${t}`)])]) });

    const stored = await bot.user.getMessage(markdown.id);
    expect(stored.markdown).toContain("**bold**");
    expect(stored.markdown).toContain("[link](https://example.com)");
    expect(stored.html).toContain("<strong>bold</strong>");
    expect(stored.html).toMatch(/<li>\s*one\s*<\/li>/);
    expect(stored.parentId).toBeUndefined();

    expect((await bot.user.getMessage(emoji.id)).text).toContain("👍");
    expect((await bot.user.getMessage(ast.id)).html).toContain("<strong>from AST</strong>");
  });

  it("posts an Adaptive Card with a markdown fallback", async () => {
    const t = tag();
    const sent = await bot.chat.channel(channelId).post(Card({ title: `Card ${t}`, children: [CardText("Card body")] }));

    const stored = await bot.user.getMessage(sent.id);
    expect(stored.attachments?.[0]?.contentType).toBe("application/vnd.microsoft.card.adaptive");
    expect(JSON.stringify(stored.attachments?.[0]?.content)).toContain("Card body");
    expect(stored.markdown).toContain(`Card ${t}`);
  });
});

describe("edits and deletes", () => {
  it("edits text, turns it into a card and back, then deletes it", async () => {
    const t = tag();
    const sent = await bot.chat.channel(channelId).post(`draft ${t}`);

    await sent.edit(`final **${t}**`);
    expect((await bot.user.getMessage(sent.id)).markdown).toBe(`final **${t}**`);

    await sent.edit(Card({ title: `edited into a card ${t}`, children: [CardText("now a card")] }));
    const asCard = await bot.user.getMessage(sent.id);
    expect(asCard.attachments?.[0]?.contentType).toBe("application/vnd.microsoft.card.adaptive");

    await sent.edit(`back to text ${t}`);
    const asText = await bot.user.getMessage(sent.id);
    expect(asText.attachments ?? []).toHaveLength(0);
    expect(asText.markdown).toBe(`back to text ${t}`);

    await sent.delete();
    await eventually(async () => ((await bot.user.findMessage(sent.id)) ? undefined : true), {
      timeoutMs: bot.ctx.timeoutMs,
      what: "the deleted message to disappear",
    });
  });

  it("edits a reply inside a thread", async () => {
    const t = tag();
    let reply: { edit: (text: string) => Promise<unknown>; id: string } | undefined;
    bot.handlers.mention = async (thread, message) => {
      if (message.text.includes(t)) reply = await thread.post(`working ${t}`);
    };
    const root = await bot.mentionBot(`edit my reply ${t}`);
    await bot.waitFor("mention", (event) => event.message.text.includes(t), "the mention");
    await eventually(async () => reply, { timeoutMs: bot.ctx.timeoutMs, what: "the reply" });

    await reply?.edit(`done ${t}`);

    const stored = await bot.user.getMessage(reply?.id ?? "");
    expect(stored).toMatchObject({ parentId: root.id, markdown: `done ${t}` });
  });

  it("reports Webex's 10-edit limit as a ValidationError", async () => {
    const t = tag();
    const sent = await bot.chat.channel(channelId).post(`edit limit ${t} v0`);
    for (let edit = 1; edit <= 10; edit++) {
      await sent.edit(`edit limit ${t} v${edit}`);
    }

    const rejected = sent.edit(`edit limit ${t} v11`);

    await expect(rejected).rejects.toBeInstanceOf(ValidationError);
    await expect(rejected).rejects.toThrow("Webex allows at most 10 edits per message.");
    expect((await bot.user.getMessage(sent.id)).markdown).toBe(`edit limit ${t} v10`);
  });
});

describe("streaming, typing and reactions", () => {
  it("streams a reply into one message", async () => {
    const t = tag();
    bot.handlers.mention = async (thread, message) => {
      if (!message.text.includes(t)) return;
      await thread.post(
        (async function* () {
          yield "Streaming";
          await sleep(1200);
          yield " reply";
          await sleep(1200);
          yield ` done ${t}`;
        })()
      );
    };
    const root = await bot.mentionBot(`stream ${t}`);

    const reply = await waitForBotMessage(bot, (m) => m.text === `Streaming reply done ${t}`, "the finished stream", {
      parentId: root.id,
    });
    const replies = (await bot.user.listMessages({ roomId: bot.ctx.roomId, parentId: root.id })).filter(
      (m) => m.personId === bot.ctx.bot.id
    );
    expect(replies.map((m) => m.id)).toEqual([reply.id]);
  });

  it("finishes a long streamed reply within Webex's 10-edit limit (#33)", async () => {
    const t = tag();
    const words = Array.from({ length: 30 }, (_, index) => `w${index}`);
    let posted: Promise<unknown> | undefined;
    bot.handlers.mention = async (thread, message) => {
      if (!message.text.includes(t)) return;
      // About 12 s at Chat's default 500 ms updates: Chat's own post+edit
      // fallback would need ~24 edits and end truncated.
      posted = thread.post(
        (async function* () {
          for (const word of words) {
            await sleep(400);
            yield `${word} `;
          }
          yield `long ${t}`;
        })()
      );
      await posted;
    };
    const root = await bot.mentionBot(`long stream ${t}`);

    const expected = `${words.join(" ")} long ${t}`;
    const reply = await waitForBotMessage(bot, (m) => m.text === expected, "the full long stream", {
      parentId: root.id,
    });
    await expect(posted).resolves.toBeDefined();
    expect(reply.text).toBe(expected);
  });

  it("accepts typing indicators as a no-op and rejects reactions", async () => {
    const t = tag();
    const thread = bot.chat.channel(channelId);
    await expect(thread.startTyping()).resolves.toBeUndefined();
    const sent = await thread.post(`reaction target ${t}`);
    await expect(sent.addReaction("thumbs_up")).rejects.toBeInstanceOf(NotImplementedError);
    await expect(sent.removeReaction("thumbs_up")).rejects.toBeInstanceOf(NotImplementedError);
  });
});
