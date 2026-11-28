/**
 * Interactive Adaptive Cards: buttons, selects and the modal lifecycle
 * (open → submit / errors / update / cancel). The user presses buttons
 * through Webex's attachment-actions API, which is what Webex clients call.
 */
import { Actions, Button, Card, CardText, type ModalResponse, Modal, Select, SelectOption, TextInput } from "chat";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cardOf, type LiveBot, pressButton, startLiveBot, tag, waitForBotMessage } from "./live-bot";
import { eventually } from "./webex-rest";

let bot: LiveBot;

beforeAll(async () => {
  bot = await startLiveBot();
});

afterAll(async () => {
  await bot?.stop();
});

function incidentModal(t: string, title = `Incident ${t}`) {
  return Modal({
    callbackId: "e2e-incident",
    title,
    submitLabel: "File it",
    closeLabel: "Never mind",
    notifyOnClose: true,
    privateMetadata: JSON.stringify({ tag: t }),
    children: [
      TextInput({ id: "summary", label: "Summary" }),
      Select({
        id: "severity",
        label: "Severity",
        options: [SelectOption({ label: "Low", value: "low" }), SelectOption({ label: "High", value: "high" })],
      }),
    ],
  });
}

/** Mentions the bot, which answers with a card; returns the root and the card as the user sees it. */
async function postCard(t: string) {
  bot.handlers.mention = async (thread, message) => {
    if (!message.text.includes(t)) return;
    await thread.post(
      Card({
        title: `Card ${t}`,
        children: [
          CardText("Pick something"),
          Actions([
            Button({ id: "approve", label: "Approve", value: "yes", style: "primary" }),
            Button({ id: "open-form", label: "Report issue" }),
            Select({
              id: "color",
              label: "Color",
              options: [SelectOption({ label: "Red", value: "red" }), SelectOption({ label: "Blue", value: "blue" })],
            }),
          ]),
        ],
      })
    );
  };
  const root = await bot.mentionBot(`card please ${t}`);
  const card = await waitForBotMessage(bot, (m) => JSON.stringify(m.attachments ?? []).includes(`Card ${t}`), "the card", {
    parentId: root.id,
  });
  return { root, card };
}

describe("card actions", () => {
  it("delivers a button press with its value, user and thread", async () => {
    const t = tag();
    const { root, card } = await postCard(t);
    bot.handlers.action = async (event) => {
      if (event.messageId === card.id && event.actionId === "approve") await event.thread?.post(`approved ${t}`);
    };

    await pressButton(bot, card, "Approve");

    const { event } = await bot.waitFor("action", (e) => e.event.messageId === card.id, "the button press");
    expect(event).toMatchObject({ actionId: "approve", value: "yes", threadId: bot.threadIdFor(root.id) });
    expect(event.user).toMatchObject({ userId: bot.ctx.user.id, fullName: bot.ctx.user.name, isMe: false });
    await waitForBotMessage(bot, (m) => m.text?.includes(`approved ${t}`) ?? false, "the reply to the press", {
      parentId: root.id,
    });
  });

  it("delivers a select's chosen option as the action value", async () => {
    const t = tag();
    const { card } = await postCard(t);

    await pressButton(bot, card, "Color", { color: "blue" });

    const { event } = await bot.waitFor(
      "action",
      (e) => e.event.messageId === card.id && e.event.actionId === "color",
      "the select submit"
    );
    expect(event.value).toBe("blue");
  });
});

describe("modals", () => {
  async function openForm(t: string) {
    const { root, card } = await postCard(t);
    bot.handlers.action = async (event) => {
      if (event.messageId === card.id && event.actionId === "open-form") await event.openModal(incidentModal(t));
    };
    await pressButton(bot, card, "Report issue");
    const form = await waitForBotMessage(
      bot,
      (m) => JSON.stringify(m.attachments ?? []).includes(`Incident ${t}`),
      "the form card",
      { parentId: root.id }
    );
    return { root, form };
  }

  function respond(t: string, response: (values: Record<string, string>) => ModalResponse | undefined) {
    bot.handlers.modalSubmit = async (event) => {
      if (JSON.parse(event.privateMetadata ?? "{}").tag !== t) return undefined;
      return response(event.values);
    };
  }

  it("opens a modal as a form card, submits its values and removes the card", async () => {
    const t = tag();
    respond(t, () => undefined);
    const { root, form } = await openForm(t);
    const body = cardOf(form).body as Array<{ id?: string; type: string }>;
    expect(body.map((element) => element.type)).toEqual(expect.arrayContaining(["Input.Text", "Input.ChoiceSet"]));

    await pressButton(bot, form, "File it", { summary: `DB is slow ${t}`, severity: "high" });

    const { event } = await bot.waitFor("modalSubmit", (e) => e.event.values.summary === `DB is slow ${t}`, "the modal submit");
    expect(event.callbackId).toBe("e2e-incident");
    expect(event.values).toEqual({ summary: `DB is slow ${t}`, severity: "high" });
    expect(event.user.userId).toBe(bot.ctx.user.id);
    expect(event.relatedThread?.id).toBe(bot.threadIdFor(root.id));
    await eventually(async () => ((await bot.user.findMessage(form.id)) ? undefined : true), {
      timeoutMs: bot.ctx.timeoutMs,
      what: "the submitted form card to be deleted",
    });
  });

  it("posts validation errors and keeps the form open", async () => {
    const t = tag();
    respond(t, (values) => (values.summary ? undefined : { action: "errors", errors: { summary: "Summary is required" } }));
    const { root, form } = await openForm(t);

    await pressButton(bot, form, "File it", { summary: "", severity: "low" });

    await waitForBotMessage(bot, (m) => m.text?.includes("Summary is required") ?? false, "the validation errors", {
      parentId: root.id,
    });
    expect(await bot.user.findMessage(form.id)).toBeDefined();
  });

  it("replaces the form card for an update, and the new card can be submitted", async () => {
    const t = tag();
    let step = 0;
    respond(t, () => {
      step += 1;
      return step === 1 ? { action: "update", modal: incidentModal(t, `Step 2 ${t}`) } : undefined;
    });
    const { root, form } = await openForm(t);

    await pressButton(bot, form, "File it", { summary: "first", severity: "low" });

    const updated = await waitForBotMessage(
      bot,
      (m) => JSON.stringify(m.attachments ?? []).includes(`Step 2 ${t}`),
      "the updated form card",
      { parentId: root.id }
    );
    expect(updated.id).not.toBe(form.id);
    await eventually(async () => ((await bot.user.findMessage(form.id)) ? undefined : true), {
      timeoutMs: bot.ctx.timeoutMs,
      what: "the old form card to be deleted",
    });

    await pressButton(bot, updated, "File it", { summary: "second", severity: "high" });
    await bot.waitFor("modalSubmit", (e) => e.event.values.summary === "second", "the submit from the updated card");
    const submits = bot.events.filter((e) => e.type === "modalSubmit" && JSON.parse(e.event.privateMetadata ?? "{}").tag === t);
    expect(submits).toHaveLength(2);
    const [first, second] = submits.map((e) => (e.type === "modalSubmit" ? e.event.viewId : undefined));
    expect(second).toBe(first);
  });

  it("fires onModalClose and removes the card when the user cancels", async () => {
    const t = tag();
    respond(t, () => undefined);
    const { form } = await openForm(t);

    await pressButton(bot, form, "Never mind");

    const { event } = await bot.waitFor(
      "modalClose",
      (e) => JSON.parse(e.event.privateMetadata ?? "{}").tag === t,
      "the modal close"
    );
    expect(event).toMatchObject({ callbackId: "e2e-incident", user: { userId: bot.ctx.user.id } });
    await eventually(async () => ((await bot.user.findMessage(form.id)) ? undefined : true), {
      timeoutMs: bot.ctx.timeoutMs,
      what: "the cancelled form card to be deleted",
    });
  });
});
