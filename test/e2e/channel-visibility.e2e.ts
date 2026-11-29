/**
 * `thread.channelVisibility` (#36) against real Webex: the e2e space, a DM,
 * and the same space made public (Webex's `isPublic`) when the suite owns it.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type LiveBot, startLiveBot, tag } from "./live-bot";
import { WebexApiError } from "./webex-rest";

interface RoomInfo {
  id: string;
  title: string;
  type: "direct" | "group";
  isPublic?: boolean;
}

let bot: LiveBot;
let sameOrg: boolean;

beforeAll(async () => {
  bot = await startLiveBot();
  const [botMe, userMe] = await Promise.all([
    bot.botApi.request<{ orgId?: string }>("GET", "/people/me"),
    bot.user.request<{ orgId?: string }>("GET", "/people/me"),
  ]);
  sameOrg = botMe.orgId === userMe.orgId;
});

afterAll(async () => {
  await bot?.stop();
});

const getRoom = () => bot.botApi.request<RoomInfo>("GET", `/rooms/${encodeURIComponent(bot.ctx.roomId)}`);

/** Mentions the bot in the space and returns the thread Chat built for it. */
async function mentionThread(t: string) {
  await bot.mentionBot(`visibility ${t}`);
  const { thread } = await bot.waitFor("mention", (event) => event.message.text.includes(t), "the mention");
  return thread;
}

describe("channel visibility", () => {
  it("reports the space's visibility from Webex's isPublic", async () => {
    const room = await getRoom();
    expect(typeof room.isPublic).toBe("boolean");

    const thread = await mentionThread(tag());
    const expected = !sameOrg ? "external" : room.isPublic ? "workspace" : "private";
    expect(thread.channelVisibility).toBe(expected);
  });

  it("reports a DM as private", async () => {
    const t = tag();
    await bot.user.sendMessage({ toPersonId: bot.ctx.bot.id, markdown: `visibility dm ${t}` });
    const { thread } = await bot.waitFor("direct", (event) => event.message.text.includes(t), "the DM");
    expect(thread.channelVisibility).toBe(sameOrg ? "private" : "external");
  });

  // Only in a space the suite created, so it never changes someone's own space.
  it.runIf(!process.env.WEBEX_E2E_ROOM_ID)(
    "reports a space made public as workspace, and private again afterwards",
    async (context) => {
      expect(bot.ctx.ownsRoom).toBe(true);
      const room = await getRoom();
      const channelId = bot.adapter.channelIdFromThreadId(bot.threadIdFor("root"));
      try {
        await bot.botApi.request("PUT", `/rooms/${encodeURIComponent(room.id)}`, {
          title: room.title,
          isPublic: true,
          description: "chat-adapter-webex e2e: channel visibility",
        });
      } catch (error) {
        // Webex: "Spaces belonging to a free org cannot be made public."
        if (error instanceof WebexApiError && error.status === 403) {
          context.skip("this Webex org can't make spaces public");
        }
        throw error;
      }
      try {
        expect((await getRoom()).isPublic).toBe(true);
        // The adapter trusts its room cache for a day; reading the channel refreshes it.
        await bot.adapter.fetchChannelInfo(channelId);
        expect((await mentionThread(tag())).channelVisibility).toBe(sameOrg ? "workspace" : "external");
      } finally {
        await bot.botApi.request("PUT", `/rooms/${encodeURIComponent(room.id)}`, {
          title: room.title,
          isPublic: false,
        });
      }
      await bot.adapter.fetchChannelInfo(channelId);
      expect((await mentionThread(tag())).channelVisibility).toBe(sameOrg ? "private" : "external");
    }
  );
});
