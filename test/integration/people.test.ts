import { afterEach, describe, expect, it, vi } from "vitest";
import { ALICE, BOT, createHarness } from "./harness";

const ROOM = "room-engineering";
const DAY = 24 * 60 * 60 * 1000;

describe("people", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("looks a person up once per Chat state, not once per instance", async () => {
    const first = createHarness();
    first.api.addRoom({ id: ROOM, type: "group" });
    await first.deliverMessage({ roomId: ROOM, personId: ALICE.id, text: "@helper hi", mentionedPeople: [BOT.id] });
    expect(first.api.requestsTo("GET", `/people/${ALICE.id}`)).toHaveLength(1);

    // A second instance (a serverless cold start) shares Chat state.
    vi.unstubAllGlobals();
    const second = createHarness({ state: first.state });
    second.api.addRoom({ id: ROOM, type: "group" });
    const authors: string[] = [];
    second.chat.onNewMention(async (_thread, message) => {
      authors.push(message.author.fullName);
    });
    await second.deliverMessage({ id: "second-instance-message", roomId: ROOM, personId: ALICE.id, text: "@helper again", mentionedPeople: [BOT.id] });

    expect(authors).toEqual([ALICE.displayName]);
    expect(second.api.requestsTo("GET", `/people/${ALICE.id}`)).toHaveLength(0);
  });

  it("answers getUser from Webex's /people API", async () => {
    const h = createHarness();
    await h.init();

    expect(await h.adapter.getUser?.(ALICE.id)).toEqual({
      userId: ALICE.id,
      userName: "alice",
      fullName: ALICE.displayName,
      email: "alice@example.com",
      isBot: false,
      avatarUrl: undefined,
    });
    expect(await h.adapter.getUser?.("person-nobody")).toBeNull();
  });

  it("returns null and warns when Webex fails to look a person up", async () => {
    const h = createHarness();
    await h.init();
    h.api.failNext({ method: "GET", path: `/people/${ALICE.id}` }, 500);

    expect(await h.adapter.getUser?.(ALICE.id)).toBeNull();
    expect(h.logger.entries.some((entry) => entry.level === "warn" && entry.message.includes("Webex person"))).toBe(true);
  });

  it("expires a person 7 days after the lookup, even when loaded from Chat state later", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const start = new Date("2026-01-01T00:00:00Z").getTime();
      vi.setSystemTime(start);
      const first = createHarness();
      await first.init();
      await first.adapter.getUser?.(ALICE.id);

      vi.unstubAllGlobals();
      const second = createHarness({ state: first.state });
      await second.init();
      vi.setSystemTime(start + 6 * DAY);
      await second.adapter.getUser?.(ALICE.id);
      expect(second.api.requestsTo("GET", `/people/${ALICE.id}`)).toHaveLength(0);

      vi.setSystemTime(start + 8 * DAY);
      await second.adapter.getUser?.(ALICE.id);
      expect(second.api.requestsTo("GET", `/people/${ALICE.id}`)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("doesn't name authors from a cached person older than 7 days", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const start = new Date("2026-01-01T00:00:00Z").getTime();
      vi.setSystemTime(start);
      const h = createHarness();
      await h.init();
      await h.adapter.getUser?.(ALICE.id);
      const raw = { id: "m1", roomId: ROOM, roomType: "group" as const, personId: ALICE.id, text: "hi", created: new Date(start).toISOString() };
      expect(h.adapter.parseMessage(raw).author.fullName).toBe(ALICE.displayName);

      vi.setSystemTime(start + 8 * DAY);
      expect(h.adapter.parseMessage(raw).author.fullName).toBe(ALICE.id);
    } finally {
      vi.useRealTimers();
    }
  });
});
