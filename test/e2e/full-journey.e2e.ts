/**
 * One continuous support conversation in real Webex, stage after stage, the
 * way a deployed bot is used: every feature hands its result to the next one.
 *
 *  1. The user mentions the bot with formatted text; the bot subscribes and
 *     answers with an interactive card.
 *  2. The user presses a button; the bot answers in the thread.
 *  3. The user opens a modal from the card, submits it empty (validation
 *     errors), then fills it in; the bot streams a summary into the thread.
 *  4. A follow-up reaches the subscribed handler; the bot edits its reply.
 *  5. The bot reads the whole conversation back (thread history, thread list,
 *     thread info). In group spaces Webex lets a bot list only the messages
 *     that mention it, so its own replies are fetched by ID instead.
 *  6. The bot unsubscribes; the next mention in the thread is a new mention,
 *     and the bot moves the conversation to a DM with a file.
 *  7. The user downloads the file and answers in the DM.
 *  8. The bot deletes its own reply, and Webex no longer has it.
 *
 * The other e2e files test each feature in isolation; this one checks that
 * they work together on one thread without interfering with each other.
 */
import { Actions, Button, Card, CardText, Modal, Select, SelectOption, TextInput, type Thread } from "chat";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cardOf, type LiveBot, pressButton, startLiveBot, tag, waitForBotMessage } from "./live-bot";
import { eventually, type WebexMessageInfo } from "./webex-rest";

let bot: LiveBot;
const t = tag();

// What earlier stages produced, for the later ones.
let root: WebexMessageInfo;
let card: WebexMessageInfo;
let threadId: string;
let approval: WebexMessageInfo;
let summary: WebexMessageInfo;
let followUp: WebexMessageInfo;
let status: { edit: (text: string) => Promise<unknown>; id: string } | undefined;
let dmThreadId: string | undefined;
let report: Buffer | undefined;

beforeAll(async () => {
  bot = await startLiveBot();
});

afterAll(async () => {
  await bot?.stop();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const mentionsTag = (text: string) => text.includes(t);

function ticketModal() {
  return Modal({
    callbackId: "e2e-journey-ticket",
    title: `Ticket ${t}`,
    submitLabel: "Create ticket",
    closeLabel: "Cancel",
    privateMetadata: JSON.stringify({ tag: t }),
    children: [
      TextInput({ id: "summary", label: "Summary" }),
      Select({
        id: "priority",
        label: "Priority",
        options: [SelectOption({ label: "P3", value: "p3" }), SelectOption({ label: "P1", value: "p1" })],
      }),
    ],
  });
}

function replies(): Promise<WebexMessageInfo[]> {
  return bot.user.listMessages({ roomId: bot.ctx.roomId, parentId: root.id, max: "50" });
}

async function gone(messageId: string, what: string): Promise<void> {
  await eventually(async () => ((await bot.user.findMessage(messageId)) ? undefined : true), {
    timeoutMs: bot.ctx.timeoutMs,
    what,
  });
}

describe("full journey", () => {
  it("1. a formatted mention starts a subscribed thread with an interactive card", async () => {
    bot.handlers.mention = async (thread, message) => {
      if (!mentionsTag(message.text)) return;
      await thread.subscribe();
      await thread.startTyping();
      await thread.post(
        Card({
          title: `Support ${t}`,
          children: [
            CardText(`Hi ${message.author.fullName}, how can I help?`),
            Actions([
              Button({ id: "approve", label: "Approve", value: `ok-${t}`, style: "primary" }),
              Button({ id: "ticket", label: "Open ticket" }),
            ]),
          ],
        })
      );
    };

    root = await bot.mentionBot(`**urgent**: the [status page](https://example.com/status) is red ${t}`);

    const { thread, message } = await bot.waitFor("mention", (e) => e.message.id === root.id, "the opening mention");
    threadId = thread.id;
    expect(threadId).toBe(bot.threadIdFor(root.id));
    expect(message.isMention).toBe(true);
    expect(message.text).toContain("urgent");
    expect(message.text).toContain(t);
    const formatted = JSON.stringify(message.formatted);
    expect(formatted).toContain('"type":"strong"');
    expect(formatted).toContain("https://example.com/status");

    card = await waitForBotMessage(bot, (m) => JSON.stringify(m.attachments ?? []).includes(`Support ${t}`), "the card", {
      parentId: root.id,
    });
    const actions = (cardOf(card).actions ?? []) as Array<{ title?: string }>;
    expect(actions.map((action) => action.title)).toEqual(["Approve", "Open ticket"]);
    expect(card.markdown).toContain(`Support ${t}`);
    expect(await bot.chat.thread(threadId).isSubscribed()).toBe(true);
  });

  it("2. a button press reaches onAction with its value, user and thread", async () => {
    bot.handlers.action = async (event) => {
      if (event.messageId !== card.id || event.actionId !== "approve") return;
      await event.thread?.post(`approved ${event.value} by ${event.user.fullName}`);
    };

    await pressButton(bot, card, "Approve");

    const { event } = await bot.waitFor("action", (e) => e.event.actionId === "approve" && e.event.messageId === card.id, "the press");
    expect(event).toMatchObject({ value: `ok-${t}`, threadId, user: { userId: bot.ctx.user.id } });
    approval = await waitForBotMessage(bot, (m) => m.text?.includes(`approved ok-${t}`) ?? false, "the approval", {
      parentId: root.id,
    });
    expect(approval.text).toContain(bot.ctx.user.name);
  });

  it("3. a modal from the card validates, submits, and the bot streams a summary", async () => {
    bot.handlers.action = async (event) => {
      if (event.messageId === card.id && event.actionId === "ticket") await event.openModal(ticketModal());
    };
    bot.handlers.modalSubmit = async (event) => {
      if (JSON.parse(event.privateMetadata ?? "{}").tag !== t) return undefined;
      if (!event.values.summary) return { action: "errors", errors: { summary: `Summary is required ${t}` } };
      await (event.relatedThread as Thread | undefined)?.post(
        (async function* () {
          yield "Ticket created:";
          await sleep(1000);
          yield ` ${event.values.summary}`;
          await sleep(1000);
          yield ` (${event.values.priority}) ${t}`;
        })()
      );
      return undefined;
    };

    await pressButton(bot, card, "Open ticket");
    const form = await waitForBotMessage(bot, (m) => JSON.stringify(m.attachments ?? []).includes(`Ticket ${t}`), "the form", {
      parentId: root.id,
    });

    await pressButton(bot, form, "Create ticket", { summary: "", priority: "p3" });
    await waitForBotMessage(bot, (m) => m.text?.includes(`Summary is required ${t}`) ?? false, "the validation error", {
      parentId: root.id,
    });
    expect(await bot.user.findMessage(form.id)).toBeDefined();

    await pressButton(bot, form, "Create ticket", { summary: "Status page red", priority: "p1" });
    const { event } = await bot.waitFor(
      "modalSubmit",
      (e) => e.event.values.summary === "Status page red" && JSON.parse(e.event.privateMetadata ?? "{}").tag === t,
      "the valid submit"
    );
    expect(event).toMatchObject({ callbackId: "e2e-journey-ticket", values: { priority: "p1" }, user: { userId: bot.ctx.user.id } });
    expect(event.relatedThread?.id).toBe(threadId);

    summary = await waitForBotMessage(bot, (m) => m.text === `Ticket created: Status page red (p1) ${t}`, "the streamed summary", {
      parentId: root.id,
    });
    await gone(form.id, "the submitted form card to be deleted");
    const streamed = (await replies()).filter((m) => m.personId === bot.ctx.bot.id && m.text?.startsWith("Ticket created"));
    expect(streamed.map((m) => m.id)).toEqual([summary.id]);
  });

  it("4. a follow-up reaches onSubscribedMessage and the bot edits its reply", async () => {
    bot.handlers.subscribed = async (thread, message) => {
      if (mentionsTag(message.text)) status = await thread.post(`looking into it ${t}`);
    };

    // In group spaces Webex only sends a bot the messages that mention it.
    followUp = await bot.mentionBot(`any update? ${t}`, { parentId: root.id });

    const { thread } = await bot.waitFor("subscribed", (e) => e.message.id === followUp.id, "the follow-up");
    expect(thread.id).toBe(threadId);
    expect(bot.events.some((e) => e.type === "mention" && e.message.id === followUp.id)).toBe(false);
    await eventually(async () => status, { timeoutMs: bot.ctx.timeoutMs, what: "the status reply" });

    await status?.edit(`resolved **${t}**`);
    expect(await bot.user.getMessage(status?.id ?? "")).toMatchObject({ parentId: root.id, markdown: `resolved **${t}**` });
  });

  it("5. the bot reads the conversation back", async () => {
    // Webex's mention-filtered listing can lag a few seconds behind new messages.
    const history = await eventually(
      async () => {
        const page = await bot.adapter.fetchMessages(threadId, { limit: 50 });
        return page.messages.length >= 2 ? page : undefined;
      },
      { timeoutMs: bot.ctx.timeoutMs, intervalMs: 3000, what: "the thread history to include the follow-up" }
    );
    expect(history.messages.map((m) => m.id)).toEqual([root.id, followUp.id]);
    expect(history.messages[0]?.author).toMatchObject({ userId: bot.ctx.user.id, fullName: bot.ctx.user.name, isBot: false });

    for (const own of [card, approval, summary]) {
      const fetched = await bot.adapter.fetchMessage(threadId, own.id);
      expect(fetched?.author).toMatchObject({ userId: bot.ctx.bot.id, isMe: true, isBot: true });
    }
    const edited = await bot.adapter.fetchMessage(threadId, status?.id ?? "");
    expect(edited?.text).toContain("resolved");

    const channelId = bot.adapter.channelIdFromThreadId(threadId);
    // The channel listing lags on its own, separately from the thread history above.
    const listed = await eventually(
      async () => {
        const { threads } = await bot.adapter.listThreads(channelId, { limit: 50 });
        const found = threads.find((candidate) => candidate.rootMessage.id === root.id);
        return found?.replyCount ? found : undefined;
      },
      { timeoutMs: bot.ctx.timeoutMs, intervalMs: 3000, what: "the channel listing to include the follow-up" }
    );
    expect(listed?.id).toBe(threadId);
    expect(listed?.replyCount).toBe(1);

    const info = await bot.adapter.fetchThread(threadId);
    expect(info).toMatchObject({ id: threadId, channelId, isDM: false });
  });

  it("6. after unsubscribing, a mention is new again and the bot hands off to a DM with a file", async () => {
    await bot.chat.thread(threadId).unsubscribe();
    expect(await bot.chat.thread(threadId).isSubscribed()).toBe(false);

    bot.handlers.mention = async (thread, message) => {
      if (!mentionsTag(message.text)) return;
      dmThreadId = await bot.adapter.openDM(message.author.userId);
      report = Buffer.from(`ticket report ${t}\npriority: p1\nstatus: resolved\n`);
      await bot.chat.thread(dmThreadId).post({
        markdown: `Here is your ticket report ${t}`,
        files: [{ data: report, filename: `ticket-${t}.txt`, mimeType: "text/plain" }],
      });
      await thread.post(`sent you the report in a DM ${t}`);
    };

    const again = await bot.mentionBot(`send me the report ${t}`, { parentId: root.id });

    await bot.waitFor("mention", (e) => e.message.id === again.id, "the mention after unsubscribing");
    expect(bot.events.some((e) => e.type === "subscribed" && e.message.id === again.id)).toBe(false);
    await waitForBotMessage(bot, (m) => m.text?.includes(`sent you the report in a DM ${t}`) ?? false, "the hand-off note", {
      parentId: root.id,
    });
    expect(dmThreadId && bot.adapter.isDM(dmThreadId)).toBe(true);
  });

  it("7. the user downloads the report from the DM and answers there", async () => {
    const dm = await eventually(
      async () => {
        const { items } = await bot.user.request<{ items: WebexMessageInfo[] }>(
          "GET",
          `/messages/direct?personId=${encodeURIComponent(bot.ctx.bot.id)}`
        );
        return items.find((m) => m.personId === bot.ctx.bot.id && (m.text?.includes(`ticket report ${t}`) ?? false));
      },
      { timeoutMs: bot.ctx.timeoutMs, what: "the DM with the report" }
    );
    expect(dm.files).toHaveLength(1);
    const download = await bot.user.download(dm.files?.[0] ?? "");
    expect(Buffer.from(download.bytes).equals(report ?? Buffer.alloc(0))).toBe(true);
    expect(download.disposition).toContain(`ticket-${t}.txt`);

    bot.handlers.direct = async (thread, message) => {
      if (mentionsTag(message.text)) await thread.post(`you're welcome ${t}`);
    };
    const thanks = await bot.user.sendMessage({ toPersonId: bot.ctx.bot.id, markdown: `thanks! ${t}` });
    const { thread } = await bot.waitFor("direct", (e) => e.message.id === thanks.id, "the DM answer");
    expect(thread.isDM).toBe(true);
    // One thread ID for the DM, whether the bot opened it or the user wrote (#28).
    expect(thread.id).toBe(dmThreadId);
    const welcome = await eventually(
      async () => {
        const { items } = await bot.user.request<{ items: WebexMessageInfo[] }>(
          "GET",
          `/messages/direct?personId=${encodeURIComponent(bot.ctx.bot.id)}`
        );
        return items.find((m) => m.personId === bot.ctx.bot.id && m.text === `you're welcome ${t}`);
      },
      { timeoutMs: bot.ctx.timeoutMs, what: "the reply in the DM" }
    );
    expect(welcome.roomId).toBe(dm.roomId);
    expect(thanks.roomId).toBe(dm.roomId);

    const history = await bot.adapter.fetchMessages(dmThreadId ?? "", { limit: 10 });
    expect(history.messages.map((m) => m.id)).toEqual(expect.arrayContaining([dm.id, thanks.id]));
  });

  it("8. the bot deletes its reply and Webex no longer has it", async () => {
    await bot.adapter.deleteMessage(threadId, status?.id ?? "");
    await gone(status?.id ?? "", "the deleted reply to disappear");
    expect(await bot.adapter.fetchMessage(threadId, status?.id ?? "")).toBeNull();
    expect(bot.handlerErrors).toEqual([]);
    expect(bot.webhookResponses.every((code) => code < 400)).toBe(true);
  });
});
