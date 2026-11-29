import type { Thread } from "chat";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebexPerson } from "../../src/types";
import { ALICE, BOT, createHarness, groupThreadId } from "./harness";

const PUBLIC_ROOM = "room-public";
const PRIVATE_ROOM = "room-private";

/** Someone from a partner company: another Webex organization than the bot's. */
const CAROL: WebexPerson = {
  id: "person-carol",
  displayName: "Carol Partner",
  emails: ["carol@partner.example"],
  type: "person",
  orgId: "org-partner",
};

/** thread.channelVisibility is newer than chat 4.15, the oldest supported version. */
function visibilityOf(thread: Thread): string | undefined {
  return (thread as Thread & { channelVisibility?: string }).channelVisibility;
}

describe("channel visibility", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function setUp(options: Parameters<typeof createHarness>[0] = {}) {
    const h = createHarness(options);
    h.api.addRoom({ id: PUBLIC_ROOM, type: "group", title: "All hands", isPublic: true });
    h.api.addRoom({ id: PRIVATE_ROOM, type: "group", title: "Leadership" });
    h.api.addPerson(CAROL);
    const seen: Array<string | undefined> = [];
    h.chat.onNewMention(async (thread) => {
      seen.push(visibilityOf(thread));
    });
    return { h, seen };
  }

  const mention = (roomId: string, personId = ALICE.id, id?: string) => ({
    ...(id ? { id } : {}),
    roomId,
    personId,
    text: "@helper hi",
    mentionedPeople: [BOT.id],
  });

  it("hands a message in a public space to handlers as workspace-visible, looking the room up once", async (context) => {
    const { h, seen } = setUp();
    await h.deliverMessage(mention(PUBLIC_ROOM));
    await h.deliverMessage(mention(PUBLIC_ROOM, ALICE.id, "second"));

    const threadId = groupThreadId(h, PUBLIC_ROOM, "second");
    expect(h.adapter.getChannelVisibility(threadId)).toBe("workspace");
    expect(h.api.requestsTo("GET", `/rooms/${PUBLIC_ROOM}`)).toHaveLength(1);
    expect(await h.state.get(`webex:room:${PUBLIC_ROOM}`)).toMatchObject({ type: "group", isPublic: true });
    expect(seen).toHaveLength(2);
    if (seen[0] === undefined) {
      context.skip(); // this chat version has no thread.channelVisibility
    }
    expect(seen).toEqual(["workspace", "workspace"]);
  });

  it("reports a non-public group space as private", async () => {
    const { h } = setUp();
    const { message } = await h.deliverMessage(mention(PRIVATE_ROOM));
    expect(h.adapter.getChannelVisibility(groupThreadId(h, PRIVATE_ROOM, message.id))).toBe("private");
  });

  it("reports DMs as private, without looking up the room", async () => {
    const { h } = setUp();
    await h.init();
    expect(h.adapter.getChannelVisibility(await h.adapter.openDM(ALICE.id))).toBe("private");

    const dms: string[] = [];
    h.chat.onNewMessage(/.*/, async (thread) => {
      dms.push(thread.id);
    });
    h.api.addRoom({ id: "dm-room", type: "direct" });
    await h.deliverMessage({ roomId: "dm-room", roomType: "direct", personId: ALICE.id, text: "hello" });
    expect(h.api.requestsTo("GET", "/rooms/dm-room")).toHaveLength(0);
    expect(h.adapter.getChannelVisibility(h.adapter.encodeThreadId({ roomId: "dm-room", rootMessageId: "root" }))).toBe("private");
  });

  it("reports a space as external once someone from another organization posts, and remembers it in Chat state", async () => {
    const { h } = setUp();
    await h.deliverMessage(mention(PUBLIC_ROOM, CAROL.id, "from-carol"));
    await h.deliverMessage(mention(PUBLIC_ROOM, ALICE.id, "from-alice"));
    expect(h.adapter.getChannelVisibility(groupThreadId(h, PUBLIC_ROOM, "from-alice"))).toBe("external");
    expect(h.adapter.getChannelVisibility(groupThreadId(h, PRIVATE_ROOM, "other"))).toBe("unknown");

    // A new instance (a serverless cold start) sharing Chat state knows it too.
    vi.unstubAllGlobals();
    const second = setUp({ state: h.state });
    await second.h.deliverMessage(mention(PUBLIC_ROOM, ALICE.id, "later"));
    expect(second.h.adapter.getChannelVisibility(groupThreadId(second.h, PUBLIC_ROOM, "later"))).toBe("external");
    expect(second.h.api.requestsTo("GET", `/rooms/${PUBLIC_ROOM}`)).toHaveLength(0);
  });

  it("keeps a space external when its room info is refreshed or expires", async () => {
    const { h } = setUp();
    await h.deliverMessage(mention(PRIVATE_ROOM, CAROL.id, "from-carol"));
    expect(await h.state.get(`webex:room-external:${PRIVATE_ROOM}`)).toBeGreaterThan(Date.now());

    // A new instance refreshes the room (fetchChannelInfo) without having seen Carol.
    vi.unstubAllGlobals();
    const second = setUp({ state: h.state });
    await second.h.init();
    const channelId = second.h.adapter.channelIdFromThreadId(groupThreadId(second.h, PRIVATE_ROOM, "root"));
    await second.h.adapter.fetchChannelInfo(channelId);
    expect(second.h.adapter.getChannelVisibility(groupThreadId(second.h, PRIVATE_ROOM, "root"))).toBe("external");

    // After the room info's day, the room is looked up again and stays external.
    await second.h.state.delete(`webex:room:${PRIVATE_ROOM}`);
    vi.unstubAllGlobals();
    const third = setUp({ state: h.state });
    await third.h.deliverMessage(mention(PRIVATE_ROOM, ALICE.id, "from-alice"));
    expect(third.h.api.requestsTo("GET", `/rooms/${PRIVATE_ROOM}`)).toHaveLength(1);
    expect(third.h.adapter.getChannelVisibility(groupThreadId(third.h, PRIVATE_ROOM, "from-alice"))).toBe("external");
  });

  it("stops reporting a space as external 30 days after the bot last saw the guest, even in a long-lived instance", async () => {
    const { h } = setUp();
    await h.deliverMessage(mention(PRIVATE_ROOM, CAROL.id, "from-carol"));
    const threadId = groupThreadId(h, PRIVATE_ROOM, "from-carol");
    expect(h.adapter.getChannelVisibility(threadId)).toBe("external");

    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 31 * 24 * 60 * 60 * 1000 });
    try {
      // The fake state adapter doesn't expire keys itself; drop it as Redis would.
      await h.state.delete(`webex:room-external:${PRIVATE_ROOM}`);
      expect(h.adapter.getChannelVisibility(threadId)).not.toBe("external");
      await h.deliverMessage(mention(PRIVATE_ROOM, ALICE.id, "from-alice"));
      expect(h.adapter.getChannelVisibility(groupThreadId(h, PRIVATE_ROOM, "from-alice"))).toBe("private");
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops trusting a space's isPublic after a day", async () => {
    const { h } = setUp();
    await h.deliverMessage(mention(PUBLIC_ROOM, ALICE.id, "first"));
    const threadId = groupThreadId(h, PUBLIC_ROOM, "first");
    expect(h.adapter.getChannelVisibility(threadId)).toBe("workspace");

    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 25 * 60 * 60 * 1000 });
    try {
      expect(h.adapter.getChannelVisibility(threadId)).toBe("unknown");
    } finally {
      vi.useRealTimers();
    }
  });

  it("checks the organization of authors whose message carries a display name", async () => {
    const { h } = setUp();
    await h.deliverMessage({ ...mention(PRIVATE_ROOM, CAROL.id, "named"), personDisplayName: CAROL.displayName });
    expect(h.adapter.getChannelVisibility(groupThreadId(h, PRIVATE_ROOM, "named"))).toBe("external");
  });

  it("reports a DM with someone from another organization as external", async () => {
    const { h } = setUp();
    h.api.addRoom({ id: "dm-carol", type: "direct" });
    await h.deliverMessage({ roomId: "dm-carol", roomType: "direct", personId: CAROL.id, text: "hi" });
    expect(h.adapter.getChannelVisibility(await h.adapter.openDM(CAROL.id))).toBe("external");
  });

  it("learns a space's visibility from fetchThread and fetchChannelInfo", async () => {
    const { h } = setUp();
    await h.init();
    const publicThread = groupThreadId(h, PUBLIC_ROOM, "root-1");
    const privateThread = groupThreadId(h, PRIVATE_ROOM, "root-2");
    expect(h.adapter.getChannelVisibility(publicThread)).toBe("unknown");

    await h.adapter.fetchThread(publicThread);
    const info = await h.adapter.fetchChannelInfo(h.adapter.channelIdFromThreadId(privateThread));

    expect(h.adapter.getChannelVisibility(publicThread)).toBe("workspace");
    expect(h.adapter.getChannelVisibility(privateThread)).toBe("private");
    expect(info.metadata).toMatchObject({ isPublic: false });
  });

  it("still delivers the message when the room lookup fails", async () => {
    const { h, seen } = setUp();
    h.api.failNext({ method: "GET", path: `/rooms/${PUBLIC_ROOM}` }, 500);
    const { message } = await h.deliverMessage(mention(PUBLIC_ROOM));

    expect(seen).toHaveLength(1);
    expect(h.adapter.getChannelVisibility(groupThreadId(h, PUBLIC_ROOM, message.id))).toBe("unknown");
    expect(h.logger.entries.some((entry) => entry.level === "warn" && /room visibility/.test(entry.message))).toBe(true);
  });

  it("looks the room up before a card action reaches its handler", async (context) => {
    const h = createHarness();
    h.api.addRoom({ id: PUBLIC_ROOM, type: "group", isPublic: true });
    const card = h.api.addMessage({ roomId: PUBLIC_ROOM, personId: BOT.id, text: "card" });
    const seen: Array<string | undefined> = [];
    h.chat.onAction("ping", async (event) => {
      seen.push(event.thread ? visibilityOf(event.thread as Thread) : "no thread");
    });

    await h.deliverAction({ messageId: card.id, roomId: PUBLIC_ROOM, personId: ALICE.id, inputs: { actionId: "ping" } });

    expect(h.adapter.getChannelVisibility(groupThreadId(h, PUBLIC_ROOM, card.id))).toBe("workspace");
    expect(seen).toHaveLength(1);
    if (seen[0] === undefined) {
      context.skip();
    }
    expect(seen).toEqual(["workspace"]);
  });
});
