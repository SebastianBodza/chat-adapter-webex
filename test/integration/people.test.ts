import { afterEach, describe, expect, it, vi } from "vitest";
import { ALICE, BOT, createHarness } from "./harness";

const ROOM = "room-engineering";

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
});
