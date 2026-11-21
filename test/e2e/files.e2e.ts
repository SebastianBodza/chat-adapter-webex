/**
 * File uploads both ways: the bot uploads (multipart POST), the user downloads
 * the real bytes; the user uploads, the bot fetches them through the message's
 * attachment. Webex can't edit messages with files.
 */
import { randomBytes } from "node:crypto";
import { ValidationError } from "@bitbasti/chat-adapter-webex";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type LiveBot, startLiveBot, tag, waitForBotMessage } from "./live-bot";

let bot: LiveBot;
let channelId: string;

beforeAll(async () => {
  bot = await startLiveBot();
  channelId = bot.adapter.channelIdFromThreadId(bot.threadIdFor("root"));
});

afterAll(async () => {
  await bot?.stop();
});

describe("files", () => {
  it("uploads a file that the user can download byte for byte", async () => {
    const t = tag();
    const content = Buffer.from(`report ${t}\n${randomBytes(64).toString("hex")}\n`);
    const sent = await bot.chat
      .channel(channelId)
      .post({ markdown: `here is the report ${t}`, files: [{ data: content, filename: `${t}.txt`, mimeType: "text/plain" }] });

    const stored = await bot.user.getMessage(sent.id);
    expect(stored.text).toContain(`here is the report ${t}`);
    expect(stored.files).toHaveLength(1);

    const download = await bot.user.download(stored.files?.[0] ?? "");
    expect(Buffer.from(download.bytes).equals(content)).toBe(true);
    expect(download.disposition).toContain(`${t}.txt`);
  });

  it("gives the bot the user's uploaded file through the message attachment", async () => {
    const t = tag();
    const content = randomBytes(2048);
    let fetched: Buffer | undefined;
    bot.handlers.mention = async (thread, message) => {
      if (!message.text.includes(t)) return;
      fetched = (await message.attachments[0]?.fetchData?.()) as Buffer | undefined;
      await thread.post(`got ${fetched?.length ?? 0} bytes ${t}`);
    };

    const form = new FormData();
    form.set("roomId", bot.ctx.roomId);
    form.set("markdown", `<@personId:${bot.ctx.bot.id}|${bot.ctx.bot.name}> file for you ${t}`);
    form.append("files", new Blob([content], { type: "application/octet-stream" }), `${t}.bin`);
    const sent = await bot.user.sendMessage(form);

    const { message } = await bot.waitFor("mention", (event) => event.message.text.includes(t), "the mention with a file");
    expect(message.attachments).toHaveLength(1);
    expect(message.attachments[0]?.url).toBe(sent.files?.[0]);
    await waitForBotMessage(bot, (m) => m.text?.includes(`got ${content.length} bytes ${t}`) ?? false, "the bot's reply", {
      parentId: sent.id,
    });
    expect(fetched && Buffer.from(fetched).equals(content)).toBe(true);
  });

  it("rejects editing a message that has a file", async () => {
    const t = tag();
    const sent = await bot.chat
      .channel(channelId)
      .post({ markdown: `with file ${t}`, files: [{ data: Buffer.from(t), filename: `${t}.txt`, mimeType: "text/plain" }] });

    const rejected = sent.edit(`edited ${t}`);

    await expect(rejected).rejects.toBeInstanceOf(ValidationError);
    await expect(rejected).rejects.toThrow("Webex can't edit messages that have files.");
    expect((await bot.user.getMessage(sent.id)).text).toContain(`with file ${t}`);
  });

  it("rejects more than one file per message before calling Webex", async () => {
    const t = tag();
    const files = ["a", "b"].map((name) => ({ data: Buffer.from(name), filename: `${t}-${name}.txt` }));
    await expect(bot.chat.channel(channelId).post({ markdown: `two files ${t}`, files })).rejects.toBeInstanceOf(
      ValidationError
    );
  });
});
