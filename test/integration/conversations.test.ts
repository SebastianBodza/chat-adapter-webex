import { ValidationError } from "../../src/index";
import { createInMemoryStateAdapter } from "../../src/test-utils";
import { type ActionEvent, Actions, Button, Card, CardText, Chat, type Message, paragraph, root, strong, text, type Thread } from "chat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StoredMessage } from "./fake-webex-api";
import { adaptiveCardOf, ALICE, BOB, BOT, BOT_TOKEN, createHarness, type Harness, submitDataOf } from "./harness";

const ROOM = "room-engineering";

describe("conversations end to end", () => {
  let h: Harness;

  beforeEach(() => {
    h = createHarness();
    h.api.addRoom({ id: ROOM, type: "group", title: "Engineering" });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("runs a full mention → subscribe → threaded follow-up → unsubscribe conversation", async () => {
    const replies: string[] = [];
    h.chat.onNewMention(async (thread) => {
      await thread.subscribe();
      await thread.post("On it. Reply here with the environment.");
    });
    h.chat.onSubscribedMessage(async (thread, message) => {
      replies.push(message.text);
      if (message.text === "stop") {
        await thread.post("Okay, unsubscribing.");
        await thread.unsubscribe();
        return;
      }
      await thread.post(`Deploying to **${message.text}**`);
    });

    const { message: root } = await h.deliverMessage({
      roomId: ROOM,
      personId: ALICE.id,
      text: "@helper deploy please",
      mentionedPeople: [BOT.id],
    });
    await h.deliverMessage({ roomId: ROOM, parentId: root.id, personId: ALICE.id, text: "staging" });
    await h.deliverMessage({ roomId: ROOM, parentId: root.id, personId: BOB.id, text: "stop" });
    await h.deliverMessage({ roomId: ROOM, parentId: root.id, personId: ALICE.id, text: "after unsubscribe" });

    expect(replies).toEqual(["staging", "stop"]);

    const posted = h.api.botMessages();
    expect(posted.map((message) => message.markdown)).toEqual([
      "On it. Reply here with the environment.",
      "Deploying to **staging**",
      "Okay, unsubscribing.",
    ]);
    // Every reply is threaded under the original mention, never under a reply.
    for (const message of posted) {
      expect(message.roomId).toBe(ROOM);
      expect(message.parentId).toBe(root.id);
    }
  });

  it("keeps follow-up mentions inside an existing thread in that thread", async () => {
    // Webex threads are one level deep: every reply (even one answering another
    // reply in the client) carries the root message as its parentId.
    const events: Array<{ kind: "mention" | "subscribed"; threadId: string; text: string }> = [];
    h.chat.onNewMention(async (thread, message) => {
      events.push({ kind: "mention", threadId: thread.id, text: message.text });
      await thread.subscribe();
    });
    h.chat.onSubscribedMessage(async (thread, message) => {
      events.push({ kind: "subscribed", threadId: thread.id, text: message.text });
      await thread.post(`ack: ${message.text}`);
    });

    const { message: root } = await h.deliverMessage({
      roomId: ROOM,
      personId: ALICE.id,
      text: "@helper start",
      mentionedPeople: [BOT.id],
    });
    await h.deliverMessage({ roomId: ROOM, parentId: root.id, personId: BOB.id, text: "@helper more", mentionedPeople: [BOT.id] });
    await h.deliverMessage({ roomId: ROOM, parentId: root.id, personId: ALICE.id, text: "@helper and more", mentionedPeople: [BOT.id] });

    const rootThreadId = h.adapter.encodeThreadId({ roomId: ROOM, rootMessageId: root.id });
    expect(events).toEqual([
      { kind: "mention", threadId: rootThreadId, text: "@helper start" },
      { kind: "subscribed", threadId: rootThreadId, text: "@helper more" },
      { kind: "subscribed", threadId: rootThreadId, text: "@helper and more" },
    ]);
    const replies = h.api.botMessages();
    expect(replies.map((message) => message.markdown)).toEqual(["ack: @helper more", "ack: @helper and more"]);
    expect(replies.every((message) => message.parentId === root.id)).toBe(true);
  });

  it("rejects nested replies the way Webex does", async () => {
    const root = h.api.addMessage({ roomId: ROOM, personId: ALICE.id, text: "root" });
    const reply = h.api.addMessage({ roomId: ROOM, parentId: root.id, personId: BOB.id, text: "reply" });

    await expect(
      h.adapter.postMessage(h.adapter.encodeThreadId({ roomId: ROOM, rootMessageId: reply.id }), "nested")
    ).rejects.toThrow("Replies to replies are not supported.");
  });

  it("isolates two concurrent threads in the same space", async () => {
    h.chat.onNewMention(async (thread, message) => {
      await thread.subscribe();
      await thread.post(`started: ${message.text}`);
    });
    h.chat.onSubscribedMessage(async (thread, message) => {
      await thread.post(`echo: ${message.text}`);
    });

    const { message: first } = await h.deliverMessage({ roomId: ROOM, personId: ALICE.id, text: "@helper A", mentionedPeople: [BOT.id] });
    const { message: second } = await h.deliverMessage({ roomId: ROOM, personId: BOB.id, text: "@helper B", mentionedPeople: [BOT.id] });
    await h.deliverMessage({ roomId: ROOM, parentId: second.id, personId: BOB.id, text: "b-reply" });
    await h.deliverMessage({ roomId: ROOM, parentId: first.id, personId: ALICE.id, text: "a-reply" });

    const byParent = (parentId: string) =>
      h.api.botMessages().filter((message) => message.parentId === parentId).map((message) => message.markdown);
    expect(byParent(first.id)).toEqual(["started: @helper A", "echo: a-reply"]);
    expect(byParent(second.id)).toEqual(["started: @helper B", "echo: b-reply"]);
  });

  describe("direct messages", () => {
    it("treats every DM as a mention and keeps the whole DM as one flat thread", async () => {
      const dmThreads: Thread[] = [];
      const followUps: Message[] = [];
      h.chat.onNewMention(async (thread) => {
        dmThreads.push(thread);
        await thread.subscribe();
        await thread.post("Hi Alice!");
      });
      h.chat.onSubscribedMessage(async (thread, message) => {
        followUps.push(message);
        await thread.post(`You said: ${message.text}`);
      });

      h.api.addRoom({ id: "direct-alice", type: "direct" });
      await h.deliverMessage({ roomId: "direct-alice", personId: ALICE.id, text: "hello" });
      await h.deliverMessage({ roomId: "direct-alice", personId: ALICE.id, text: "how are you" });

      expect(dmThreads).toHaveLength(1);
      expect(dmThreads[0]?.isDM).toBe(true);
      expect(followUps.map((message) => message.text)).toEqual(["how are you"]);
      expect(followUps[0]?.threadId).toBe(dmThreads[0]?.id);

      // DM replies must not carry a parentId, otherwise Webex would render a thread.
      const posted = h.api.botMessages();
      expect(posted.map((message) => message.markdown)).toEqual(["Hi Alice!", "You said: how are you"]);
      for (const message of posted) {
        expect(message.roomId).toBe("direct-alice");
        expect(message.parentId).toBeUndefined();
      }
    });

    it("opens a DM by person ID, sends via toPersonId and remembers the created room", async () => {
      await h.init();
      const threadId = await h.adapter.openDM(BOB.id);
      expect(h.adapter.isDM(threadId)).toBe(true);

      // Before the first message there is no room yet, so history is empty.
      expect((await h.adapter.fetchMessages(threadId)).messages).toEqual([]);

      await h.adapter.postMessage(threadId, "Your build finished ✅");
      await h.adapter.postMessage(threadId, { markdown: "Second **notice**" });

      const creates = h.api.requestsTo("POST", "/messages");
      expect(creates.map((request) => request.body)).toEqual([
        { markdown: "Your build finished ✅", toPersonId: BOB.id },
        { markdown: "Second **notice**", toPersonId: BOB.id },
      ]);
      const room = h.api.directRoomFor(BOB.id);
      expect(room).toBeDefined();

      // The person→room mapping is persisted in Chat state for other instances.
      expect(await h.state.get(`webex:dm-room:${BOT.id}:${BOB.id}`)).toBe(room?.id);

      h.api.addMessage({ roomId: room?.id as string, personId: BOB.id, text: "thanks!" });
      const history = await h.adapter.fetchMessages(threadId);
      expect(history.messages.map((message) => message.text)).toEqual([
        "Your build finished ✅",
        "Second **notice**",
        "thanks!",
      ]);
      expect(history.messages.every((message) => message.threadId === threadId)).toBe(true);
    });

    // https://github.com/SebastianBodza/chat-adapter-webex/issues/28
    it("gives a DM the same thread ID whether the bot opened it or the person wrote first", async () => {
      h.api.addRoom({ id: "direct-alice", type: "direct" });
      const mentions: Thread[] = [];
      h.chat.onNewMention(async (thread) => {
        mentions.push(thread);
      });

      await h.deliverMessage({ roomId: "direct-alice", personId: ALICE.id, text: "hi" });

      expect(mentions[0]?.id).toBe(await h.adapter.openDM(ALICE.id));
      expect(h.adapter.isDM(mentions[0]?.id ?? "")).toBe(true);
      // The incoming DM taught the adapter Alice's room, for every instance.
      expect(await h.state.get(`webex:dm-room:${BOT.id}:${ALICE.id}`)).toBe("direct-alice");
    });

    // chat.thread() and onDirectMessage() are newer than the oldest chat this
    // package supports (4.15), whose compat run skips these two tests.
    const hasThreadApi = typeof (Chat.prototype as Partial<Chat>).thread === "function";
    const hasDirectMessageApi = typeof (Chat.prototype as Partial<Chat>).onDirectMessage === "function";

    it.skipIf(!hasThreadApi)("delivers a reply to a DM the bot opened and subscribed to as a subscribed message", async () => {
      await h.init();
      const subscribed: Array<{ message: Message; thread: Thread }> = [];
      const mentions: Message[] = [];
      h.chat.onSubscribedMessage(async (thread, message) => {
        subscribed.push({ thread, message });
      });
      h.chat.onNewMention(async (_thread, message) => {
        mentions.push(message);
      });

      const dm = h.chat.thread(await h.adapter.openDM(BOB.id));
      await dm.subscribe();
      await dm.post("Reply here when you're ready");
      const roomId = h.api.directRoomFor(BOB.id)?.id as string;

      await h.deliverMessage({ roomId, personId: BOB.id, text: "ready!" });

      expect(mentions).toEqual([]);
      expect(subscribed.map(({ message }) => message.text)).toEqual(["ready!"]);
      expect(subscribed[0]?.thread.id).toBe(dm.id);
    });

    // The Chat SDK sends every DM to onDirectMessage handlers before it checks
    // subscriptions, so there the shared ID shows up as shared thread state.
    it.skipIf(!hasThreadApi || !hasDirectMessageApi)("shares thread state between an opened DM and the reply onDirectMessage receives", async () => {
      await h.init();
      const received: Array<{ state: unknown; subscribed: boolean; threadId: string }> = [];
      const subscribed: Message[] = [];
      h.chat.onDirectMessage(async (thread) => {
        received.push({ threadId: thread.id, state: await thread.state, subscribed: await thread.isSubscribed() });
      });
      h.chat.onSubscribedMessage(async (_thread, message) => {
        subscribed.push(message);
      });

      const dm = h.chat.thread(await h.adapter.openDM(BOB.id));
      await dm.subscribe();
      await dm.setState({ step: "asked" });
      await dm.post("Reply here when you're ready");
      const roomId = h.api.directRoomFor(BOB.id)?.id as string;

      await h.deliverMessage({ roomId, personId: BOB.id, text: "ready!" });

      expect(received).toEqual([{ threadId: dm.id, state: { step: "asked" }, subscribed: true }]);
      expect(subscribed).toEqual([]);
    });

    it("puts a card action from a DM on the DM's thread", async () => {
      await h.init();
      const actions: ActionEvent[] = [];
      h.chat.onAction("ack", async (event) => {
        actions.push(event);
        await event.thread?.post("Acknowledged");
      });

      const threadId = await h.adapter.openDM(BOB.id);
      await h.adapter.postMessage(
        threadId,
        Card({ title: "Deploy?", children: [CardText("Ready"), Actions([Button({ id: "ack", label: "Ack" })])] })
      );
      const card = h.api.botMessages()[0] as StoredMessage;

      await h.deliverAction({
        messageId: card.id,
        roomId: card.roomId,
        personId: BOB.id,
        inputs: submitDataOf(adaptiveCardOf(card), "Ack"),
      });

      expect(actions[0]?.threadId).toBe(threadId);
      expect(actions[0]?.thread?.isDM).toBe(true);
      expect(h.api.botMessages().map((message) => [message.roomId, message.markdown])).toEqual([
        [card.roomId, expect.stringContaining("Deploy?")],
        [card.roomId, "Acknowledged"],
      ]);
    });

    it("puts a card action from a DM on the DM's thread in a fresh instance with no stored room", async () => {
      vi.unstubAllGlobals();
      const fresh = createHarness();
      fresh.api.addRoom({ id: "direct-bob", type: "direct" });
      const card = fresh.api.addMessage({
        roomId: "direct-bob",
        personId: BOT.id,
        text: "Deploy?",
        attachments: [
          {
            contentType: "application/vnd.microsoft.card.adaptive",
            content: { type: "AdaptiveCard", actions: [{ type: "Action.Submit", title: "Ack", data: { actionId: "ack" } }] },
          },
        ],
      });
      const actions: ActionEvent[] = [];
      fresh.chat.onAction("ack", async (event) => {
        actions.push(event);
      });

      await fresh.deliverAction({ messageId: card.id, roomId: card.roomId, personId: BOB.id, inputs: { actionId: "ack" } });

      expect(actions[0]?.threadId).toBe(await fresh.adapter.openDM(BOB.id));
      expect(await fresh.state.get(`webex:dm-room:${BOT.id}:${BOB.id}`)).toBe("direct-bob");
    });

    it("names the bot's own DM messages by person once it knows the room", async () => {
      await h.init();
      const threadId = await h.adapter.openDM(BOB.id);
      await h.adapter.postMessage(threadId, "ping");
      const own = h.api.botMessages()[0] as StoredMessage;

      const parsed = h.adapter.parseMessage(own);
      expect(parsed.threadId).toBe(threadId);
      expect(parsed.author).toMatchObject({ isMe: true, isBot: true });
    });

    // Webex messages carry no recipient, so a bot-only DM can't be named by
    // person until this instance sees the DM. The room-based ID still works.
    it("keeps the room-based ID for a bot-only DM on an instance that hasn't seen it", async () => {
      h.api.addRoom({ id: "direct-bob", type: "direct" });
      const own = h.api.addMessage({ roomId: "direct-bob", personId: BOT.id, text: "ping" });
      const legacy = h.adapter.encodeThreadId({ roomId: "direct-bob", rootMessageId: "root" });

      expect(h.adapter.parseMessage(own).threadId).toBe(legacy);
      const { threads } = await h.adapter.listThreads(h.adapter.channelIdFromThreadId(legacy));
      expect(threads.map((thread) => thread.id)).toEqual([legacy]);
      await h.adapter.postMessage(legacy, "still reaches Bob");
      expect(h.api.botMessages().map((message) => message.roomId)).toEqual(["direct-bob", "direct-bob"]);

      // Once Bob writes, the instance knows the room and names it by person.
      await h.deliverMessage({ roomId: "direct-bob", personId: BOB.id, text: "pong" });
      expect(h.adapter.parseMessage(own).threadId).toBe(await h.adapter.openDM(BOB.id));
    });

    it("doesn't file DMs under the bot while it doesn't know its own ID", async () => {
      vi.unstubAllGlobals();
      h = createHarness({ discoverBotIdentity: true });
      h.api.failNext({ method: "GET", path: "/people/me" }, 500);
      h.api.addRoom({ id: "direct-alice", type: "direct" });
      const threads: string[] = [];
      h.chat.onNewMention(async (thread) => {
        threads.push(thread.id);
      });
      await h.init();

      // Webex also sends webhooks for the bot's own messages.
      await h.deliverMessage({ roomId: "direct-alice", personId: BOT.id, text: "from the bot" });
      await h.deliverMessage({ roomId: "direct-alice", personId: ALICE.id, text: "from Alice" });

      const legacy = h.adapter.encodeThreadId({ roomId: "direct-alice", rootMessageId: "root" });
      expect(threads).toEqual([legacy, legacy]);
      expect(await h.state.get(`webex:dm-room:${BOT.id}:${BOT.id}`)).toBeNull();
      expect(await h.state.get(`webex:dm-room:${BOT.id}:${ALICE.id}`)).toBeNull();
    });

    it("still handles an incoming DM when Chat state rejects the room mapping, and retries the write", async () => {
      vi.unstubAllGlobals();
      const base = createInMemoryStateAdapter();
      let failNext = true;
      const writes: string[] = [];
      const flaky = new Proxy(base, {
        get(target, property, receiver) {
          if (property !== "set") return Reflect.get(target, property, receiver);
          return async (key: string, ...rest: unknown[]) => {
            if (key.startsWith("webex:dm-room:")) {
              writes.push(key);
              if (failNext) {
                failNext = false;
                throw new Error("state unavailable");
              }
            }
            return (target.set as (...args: unknown[]) => Promise<void>).call(target, key, ...rest);
          };
        },
      });
      h = createHarness({ state: flaky });
      h.api.addRoom({ id: "direct-alice", type: "direct" });
      const received: string[] = [];
      h.chat.onNewMention(async (_thread, message) => {
        received.push(message.text);
      });
      h.chat.onSubscribedMessage(async (_thread, message) => {
        received.push(message.text);
      });

      await h.deliverMessage({ roomId: "direct-alice", personId: ALICE.id, text: "first" });
      await h.deliverMessage({ roomId: "direct-alice", personId: ALICE.id, text: "second" });

      expect(received).toEqual(["first", "second"]);
      expect(writes).toEqual([`webex:dm-room:${BOT.id}:${ALICE.id}`, `webex:dm-room:${BOT.id}:${ALICE.id}`]);
      expect(await h.state.get(`webex:dm-room:${BOT.id}:${ALICE.id}`)).toBe("direct-alice");
      expect(h.logger.entries.filter((entry) => entry.level === "warn").map((entry) => entry.message)).toContain(
        "Could not store Webex DM room in Chat state"
      );
    });

    it("refreshes the stored DM room once a day for an active DM", async () => {
      h.api.addRoom({ id: "direct-alice", type: "direct" });
      const set = vi.spyOn(h.state, "set");
      const dmRoomWrites = () => set.mock.calls.filter(([key]) => key === `webex:dm-room:${BOT.id}:${ALICE.id}`).length;
      const start = Date.now();
      const now = vi.spyOn(Date, "now").mockReturnValue(start);

      try {
        await h.deliverMessage({ roomId: "direct-alice", personId: ALICE.id, text: "one" });
        await h.deliverMessage({ roomId: "direct-alice", personId: ALICE.id, text: "two" });
        expect(dmRoomWrites()).toBe(1);

        now.mockReturnValue(start + 25 * 60 * 60 * 1000);
        await h.deliverMessage({ roomId: "direct-alice", personId: ALICE.id, text: "next day" });
        expect(dmRoomWrites()).toBe(2);
      } finally {
        now.mockRestore();
      }
    });

    it("lists a DM by its room and can then read the listed DM thread", async () => {
      await h.init();
      h.api.addRoom({ id: "direct-alice", type: "direct" });
      h.api.addMessage({ roomId: "direct-alice", personId: ALICE.id, text: "hello" });
      h.api.addMessage({ roomId: "direct-alice", personId: ALICE.id, text: "again" });

      const channelId = h.adapter.channelIdFromThreadId(
        h.adapter.encodeThreadId({ roomId: "direct-alice", rootMessageId: "root" })
      );
      const { threads } = await h.adapter.listThreads(channelId);
      expect(threads[0]?.id).toBe(await h.adapter.openDM(ALICE.id));

      const { messages } = await h.adapter.fetchMessages(threads[0]?.id as string);
      expect(messages.map((message) => message.text)).toEqual(["hello", "again"]);
    });

    it("lists a DM channel as the one thread openDM() names", async () => {
      await h.init();
      const threadId = await h.adapter.openDM(BOB.id);
      await h.adapter.postMessage(threadId, "first");
      const roomId = h.api.directRoomFor(BOB.id)?.id as string;
      h.api.addMessage({ roomId, personId: BOB.id, text: "second" });
      h.api.addMessage({ roomId, personId: BOB.id, text: "third" });

      for (const channelId of [
        h.adapter.channelIdFromThreadId(threadId),
        h.adapter.channelIdFromThreadId(h.adapter.encodeThreadId({ roomId, rootMessageId: "root" })),
      ]) {
        const { threads, nextCursor } = await h.adapter.listThreads(channelId);
        expect(threads).toHaveLength(1);
        expect(threads[0]).toMatchObject({ id: threadId, replyCount: 2 });
        expect(threads[0]?.rootMessage.text).toBe("first");
        expect(threads[0]?.lastReplyAt).toBeInstanceOf(Date);
        expect(nextCursor).toBeUndefined();
      }
    });

    it("still accepts room-based DM thread IDs from before 0.3", async () => {
      h.api.addRoom({ id: "direct-alice", type: "direct" });
      h.api.addMessage({ roomId: "direct-alice", personId: ALICE.id, text: "older" });
      const legacy = h.adapter.encodeThreadId({ roomId: "direct-alice", rootMessageId: "root" });

      await h.adapter.postMessage(legacy, "still works");
      expect(h.api.botMessages().map((message) => message.roomId)).toEqual(["direct-alice"]);
      const history = await h.adapter.fetchMessages(legacy);
      expect(history.messages.map((message) => message.text)).toEqual(["older", "still works"]);
    });

    it("resolves a DM room from shared state in a fresh adapter instance", async () => {
      await h.init();
      const first = await h.adapter.openDM(BOB.id);
      await h.adapter.postMessage(first, "ping");
      const roomId = h.api.directRoomFor(BOB.id)?.id;

      vi.unstubAllGlobals();
      const second = createHarness({ state: h.state });
      second.api.addRoom({ id: roomId as string, type: "direct" });
      second.api.addMessage({ roomId: roomId as string, personId: BOB.id, text: "from another instance" });
      await second.init();

      const history = await second.adapter.fetchMessages(await second.adapter.openDM(BOB.id));
      expect(history.messages.map((message) => message.text)).toEqual(["from another instance"]);
    });

    describe("without the DM room in Chat state", () => {
      const aliceRoom = `direct-${ALICE.id}`;

      beforeEach(() => {
        h.api.addRoom({ id: aliceRoom, type: "direct" });
      });

      it("asks Webex for a person's DM room", async () => {
        h.api.addMessage({ roomId: aliceRoom, personId: ALICE.id, text: "hi" });
        await h.init();

        const history = await h.adapter.fetchMessages(await h.adapter.openDM(ALICE.id));
        expect(history.messages.map((message) => message.text)).toEqual(["hi"]);
      });

      it("doesn't use a DM room another bot stored in the same state", async () => {
        h.api.addMessage({ roomId: aliceRoom, personId: ALICE.id, text: "hi" });
        await h.init();
        await h.state.set(`webex:dm-room:another-bot:${ALICE.id}`, "another-bots-dm-room");
        await h.state.set(`webex:dm-room:${ALICE.id}`, "a-dm-room-from-before-0.3");

        const history = await h.adapter.fetchMessages(await h.adapter.openDM(ALICE.id));
        expect(history.messages.map((message) => message.text)).toEqual(["hi"]);
      });

      it("names a DM where only the bot has written by its person", async () => {
        h.api.addMessage({ roomId: aliceRoom, personId: BOT.id, text: "Your build finished" });
        await h.init();

        const channelId = h.adapter.channelIdFromThreadId(
          h.adapter.encodeThreadId({ roomId: aliceRoom, rootMessageId: "root" })
        );
        const { threads } = await h.adapter.listThreads(channelId);
        expect(threads[0]?.id).toBe(await h.adapter.openDM(ALICE.id));
      });
    });
  });

  describe("outbound formatting", () => {
    it("renders markdown, AST and emoji placeholders into Webex markdown", async () => {
      const threadId = h.adapter.encodeThreadId({ roomId: ROOM, rootMessageId: "root" });
      const channelId = h.adapter.channelIdFromThreadId(threadId);
      const channel = h.chat.channel(channelId);

      await channel.post({ markdown: "**Release** _v1.2_ is out {{emoji:rocket}}" });
      await channel.post("Plain text with {{emoji:thumbs_up}}");
      await channel.post({ ast: root([paragraph([strong([text("Build")]), text(" passed {{emoji:party}}")])]) });

      const posted = h.api.botMessages();
      expect(posted[0]?.markdown).toContain("**Release**");
      expect(posted[0]?.markdown).toContain("🚀");
      expect(posted[0]?.markdown).not.toContain("{{emoji:");
      expect(posted[1]?.markdown).toContain("👍");
      expect(posted[2]?.markdown).toContain("**Build** passed");
      expect(posted[2]?.markdown).toContain("🎉");
      // Channel-level posts are top-level messages.
      expect(posted.every((message) => message.parentId === undefined && message.roomId === ROOM)).toBe(true);
    });

    it("sends cards as Adaptive Card attachments with a readable fallback", async () => {
      h.chat.onNewMention(async (thread) => {
        await thread.post(
          Card({
            title: "Deploy v1.2?",
            children: [
              CardText("Production rollout"),
              Actions([
                Button({ id: "approve", label: "Approve", style: "primary", value: "v1.2" }),
                Button({ id: "reject", label: "Reject", style: "danger" }),
              ]),
            ],
          })
        );
      });

      await h.deliverMessage({ roomId: ROOM, personId: ALICE.id, text: "@helper release", mentionedPeople: [BOT.id] });

      const [cardMessage] = h.api.botMessages();
      expect(cardMessage?.markdown).toContain("Deploy v1.2?");
      const card = adaptiveCardOf(cardMessage);
      expect(card).toMatchObject({ type: "AdaptiveCard" });
      expect(card.actions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "Action.Submit", title: "Approve", data: { actionId: "approve", value: "v1.2" } }),
          expect.objectContaining({ type: "Action.Submit", title: "Reject", data: { actionId: "reject" } }),
        ])
      );
    });

    it("uploads a single file as multipart/form-data in the thread", async () => {
      h.chat.onNewMention(async (thread) => {
        await thread.post({
          markdown: "Here is the report",
          files: [{ filename: "q3 report.csv", mimeType: "text/csv", data: Buffer.from("a,b\n1,2\n") }],
        });
      });

      const { message: root } = await h.deliverMessage({ roomId: ROOM, personId: ALICE.id, text: "@helper report", mentionedPeople: [BOT.id] });

      const [create] = h.api.requestsTo("POST", "/messages");
      expect(create?.headers.get("content-type")).toMatch(/^multipart\/form-data; boundary=/);
      const [posted] = h.api.botMessages();
      expect(posted).toMatchObject({ roomId: ROOM, parentId: root.id, markdown: "Here is the report" });
      expect(posted?.uploadedFiles).toHaveLength(1);
      expect(posted?.uploadedFiles?.[0]).toMatchObject({ name: "q3 report.csv", type: "text/csv" });
      expect(new TextDecoder().decode(posted?.uploadedFiles?.[0]?.bytes)).toBe("a,b\n1,2\n");

      // The uploaded file is downloadable from its content URL, even with a space in its name.
      const fileUrl = posted?.files?.[0] ?? "";
      expect(fileUrl).toMatch(/\/q3%20report\.csv$/);
      const download = await fetch(fileUrl, { headers: { authorization: `Bearer ${BOT_TOKEN}` } });
      expect(download.status).toBe(200);
      expect(await download.text()).toBe("a,b\n1,2\n");
    });

    it("rejects multiple files and card+file combinations before calling Webex", async () => {
      const threadId = h.adapter.encodeThreadId({ roomId: ROOM, rootMessageId: "root" });
      const file = { filename: "a.txt", data: Buffer.from("a") };

      await expect(
        h.adapter.postMessage(threadId, { markdown: "two files", files: [file, { ...file, filename: "b.txt" }] })
      ).rejects.toBeInstanceOf(ValidationError);
      await expect(
        h.adapter.postMessage(threadId, { card: Card({ title: "x" }), files: [file] })
      ).rejects.toThrow("Sending a card with uploaded files in the same message is not supported.");

      expect(h.api.requestsTo("POST", "/messages")).toHaveLength(0);
    });
  });

  describe("editing and deleting sent messages", () => {
    async function postWorkingMessage() {
      let sent: Awaited<ReturnType<Thread["post"]>> | undefined;
      h.chat.onNewMention(async (thread) => {
        sent = await thread.post("Working… {{emoji:hourglass}}");
      });
      await h.deliverMessage({ roomId: ROOM, personId: ALICE.id, text: "@helper long task", mentionedPeople: [BOT.id] });
      if (!sent) {
        throw new Error("mention handler did not post");
      }
      return sent;
    }

    it("deletes a sent message", async () => {
      const sent = await postWorkingMessage();

      await sent.delete();

      expect(h.api.messages.has(sent.id)).toBe(false);
      expect(h.api.requestsTo("DELETE", `/messages/${sent.id}`)).toHaveLength(1);
    });

    it("edits a sent message in place and sends the roomId Webex requires", async () => {
      const sent = await postWorkingMessage();

      const edited = await sent.edit("Done **✓**");

      expect(edited.id).toBe(sent.id);
      const [put] = h.api.requestsTo("PUT", `/messages/${sent.id}`);
      expect(put?.body).toEqual({ roomId: ROOM, markdown: "Done **✓**" });
      expect(h.api.messages.get(sent.id)?.markdown).toBe("Done **✓**");
    });

    it("edits a direct message using the DM room learned when posting", async () => {
      await h.init();
      const threadId = await h.adapter.openDM(ALICE.id);
      const sent = await h.adapter.postMessage(threadId, "Ping");
      const roomId = h.api.messages.get(sent.id)?.roomId;

      await h.adapter.editMessage(threadId, sent.id, "Pong");

      expect(h.api.requestsTo("PUT", `/messages/${sent.id}`)[0]?.body).toMatchObject({ roomId, markdown: "Pong" });
    });

    it("refuses to edit a direct message whose room is not known yet", async () => {
      await h.init();
      const threadId = await h.adapter.openDM(BOB.id);

      await expect(h.adapter.editMessage(threadId, "msg-unknown", "x")).rejects.toThrow(
        "its Webex room ID is not known yet"
      );
      expect(h.api.requests.filter((request) => request.method === "PUT")).toHaveLength(0);
    });

    it("reports the Webex 10-edit limit as a ValidationError", async () => {
      const sent = await postWorkingMessage();
      for (let edit = 1; edit <= 10; edit++) {
        await sent.edit(`Step ${edit}`);
      }

      const rejected = sent.edit("Step 11");

      await expect(rejected).rejects.toBeInstanceOf(ValidationError);
      await expect(rejected).rejects.toThrow("at most 10 edits per message");
      expect(h.api.messages.get(sent.id)?.markdown).toBe("Step 10");
    });

    it("keeps Webex's reason when it rejects an edit of a message with files", async () => {
      const sent = await postWorkingMessage();
      h.api.messages.get(sent.id)?.files?.push("https://files.webexapis.test/contents/report.txt");

      const rejected = sent.edit("New text");

      await expect(rejected).rejects.toBeInstanceOf(ValidationError);
      await expect(rejected).rejects.toThrow(
        "Unable to post message to room: Unable to modify this type of message. Webex can't edit messages that have files."
      );
    });

    it("adds no hint when Webex rejects an edit for another reason", async () => {
      const sent = await postWorkingMessage();
      h.api.failNext({ method: "PUT", path: `/messages/${sent.id}` }, 400, { body: { message: "Something else." } });

      const rejected = sent.edit("New text");

      await expect(rejected).rejects.toBeInstanceOf(ValidationError);
      await expect(rejected).rejects.toThrow(new RegExp(`^Webex rejected editing message ${sent.id}: Something else\\.$`));
    });

    // Webex's docs say messages with attachments can't be edited, but the real
    // API edits Adaptive Cards fine once roomId is sent (verified in #9).
    it("edits a text message into a card and back to text", async () => {
      const sent = await postWorkingMessage();

      await sent.edit(Card({ title: "Result", children: [CardText("All green")] }));

      const [put] = h.api.requestsTo("PUT", `/messages/${sent.id}`);
      expect(put?.body).toMatchObject({
        roomId: ROOM,
        attachments: [expect.objectContaining({ contentType: "application/vnd.microsoft.card.adaptive" })],
      });
      expect(adaptiveCardOf(h.api.messages.get(sent.id) as StoredMessage).body).toEqual(
        expect.arrayContaining([expect.objectContaining({ text: "Result" })])
      );

      await sent.edit("Back to plain text");

      expect(h.api.messages.get(sent.id)).toMatchObject({ markdown: "Back to plain text", attachments: undefined });
    });

    it("reports Webex's refusal to edit a message with a file as a ValidationError", async () => {
      const threadId = h.adapter.encodeThreadId({ roomId: ROOM, rootMessageId: "root" });
      const sent = await h.adapter.postMessage(threadId, {
        markdown: "report attached",
        files: [{ filename: "report.txt", data: Buffer.from("x"), mimeType: "text/plain" }],
      });

      const rejected = h.adapter.editMessage(threadId, sent.id, "new text");

      await expect(rejected).rejects.toBeInstanceOf(ValidationError);
      await expect(rejected).rejects.toThrow("Unable to modify this type of message");
      expect(h.api.messages.get(sent.id)?.markdown).toBe("report attached");
    });

    it("refuses to edit a message into a file upload", async () => {
      const threadId = h.adapter.encodeThreadId({ roomId: ROOM, rootMessageId: "root" });
      await expect(
        h.adapter.editMessage(threadId, "msg-1", { markdown: "x", files: [{ filename: "a.txt", data: Buffer.from("a") }] })
      ).rejects.toBeInstanceOf(ValidationError);
      expect(h.api.requests).toHaveLength(0);
    });
  });
});
