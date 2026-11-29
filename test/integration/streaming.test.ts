import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_EDITS_PER_MESSAGE } from "./fake-webex-api";
import { ALICE, BOT, createHarness } from "./harness";

const ROOM = "room-engineering";

/** Yields `count` words, one every `delayMs`, like an LLM token stream. */
async function* words(count: number, delayMs: number): AsyncIterable<string> {
  for (let index = 0; index < count; index++) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    yield `word${index} `;
  }
}

describe("streamed replies", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("finishes a long stream with the full text within Webex's 10-edit limit", async () => {
    // A short update interval stands in for a long LLM answer at the default 500 ms.
    const h = createHarness({ chat: { streamingUpdateIntervalMs: 5 } });
    h.api.addRoom({ id: ROOM, type: "group", title: "Engineering" });
    const errors: unknown[] = [];
    h.chat.onNewMention(async (thread) => {
      try {
        await thread.post(words(60, 3));
      } catch (error) {
        errors.push(error);
      }
    });

    await h.deliverMessage({ roomId: ROOM, personId: ALICE.id, text: "explain", mentionedPeople: [BOT.id] });

    expect(errors).toEqual([]);
    const [reply] = h.api.botMessages();
    const expected = Array.from({ length: 60 }, (_, index) => `word${index}`).join(" ");
    expect((reply?.markdown ?? reply?.text ?? "").trim()).toBe(expected);
    // Streamed, not buffered into one post: interim edits, within the limit.
    expect(reply?.editCount ?? 0).toBeGreaterThan(0);
    expect(reply?.editCount ?? 0).toBeLessThanOrEqual(MAX_EDITS_PER_MESSAGE);
  });

  it("stops a stalled stream on abort and keeps what arrived", async () => {
    const h = createHarness();
    h.api.addRoom({ id: ROOM, type: "group", title: "Engineering" });
    let threadId = "";
    h.chat.onNewMention(async (thread) => {
      threadId = thread.id;
    });
    await h.deliverMessage({ roomId: ROOM, personId: ALICE.id, text: "explain", mentionedPeople: [BOT.id] });
    let returned = false;
    const stalled: AsyncIterable<string> = {
      [Symbol.asyncIterator]() {
        let sentFirst = false;
        return {
          next: () => {
            if (!sentFirst) {
              sentFirst = true;
              return Promise.resolve({ value: "partial answer", done: false });
            }
            return new Promise<IteratorResult<string>>(() => {});
          },
          return: () => {
            returned = true;
            return Promise.resolve({ value: undefined, done: true });
          },
        };
      },
    };
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);

    const sent = await h.adapter.stream(threadId, stalled, {
      signal: controller.signal,
    });

    expect(sent.id).not.toBe("");
    expect(returned).toBe(true);
    const [reply] = h.api.botMessages();
    expect(reply?.markdown).toBe("partial answer");
  }, 2000);
});
