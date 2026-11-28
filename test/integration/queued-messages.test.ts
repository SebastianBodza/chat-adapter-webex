import type { Message, StateAdapter } from "chat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createInMemoryStateAdapter } from "../../src/test-utils";
import { ALICE, BOT, createHarness } from "./harness";

/** In-memory state that stores queue entries as JSON, like Redis or Postgres do. */
function jsonQueueState(): StateAdapter {
  const state = createInMemoryStateAdapter();
  return new Proxy(state, {
    get(target, key, receiver) {
      if (key === "enqueue") {
        return (threadId: string, entry: unknown, maxSize: number) =>
          target.enqueue(threadId, JSON.parse(JSON.stringify(entry)), maxSize);
      }
      const value = Reflect.get(target, key, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

const ROOM = "room-engineering";

describe("messages handled through a concurrency queue", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("can still download a file after Chat serialized the message (debounce)", async () => {
    // debounce stores the message in Chat state and hands the handler a copy
    // rebuilt from JSON, which has no fetchData until the adapter restores it.
    const h = createHarness({ state: jsonQueueState(), chat: { concurrency: { strategy: "debounce", debounceMs: 10 } } });
    h.api.addRoom({ id: ROOM, type: "group", title: "Engineering" });
    const fileUrl = h.api.addFile("diagram.png", new Uint8Array([1, 2, 3]), "image/png");
    const received: Message[] = [];
    h.chat.onNewMention(async (_thread, message) => {
      received.push(message);
    });

    await h.deliverMessage({ roomId: ROOM, personId: ALICE.id, text: "@helper see attached", mentionedPeople: [BOT.id], files: [fileUrl] });
    await vi.waitFor(() => expect(received).toHaveLength(1));

    const attachment = received[0]?.attachments[0];
    expect(attachment?.url).toBe(fileUrl);
    expect(typeof attachment?.fetchData).toBe("function");
    const data = await attachment?.fetchData?.();
    expect(data && [...new Uint8Array(data)]).toEqual([1, 2, 3]);
  });
});
