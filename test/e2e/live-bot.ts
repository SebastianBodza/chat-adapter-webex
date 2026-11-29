/**
 * A real bot for the e2e suite: the built adapter (`dist/`), a real `Chat`
 * with in-memory state, and an HTTP server that receives the real Webex
 * webhooks through the tunnel from `global-setup.ts`. Nothing is mocked.
 *
 * Each test sets the behaviour it needs on `bot.handlers`, triggers it as the
 * real user (`bot.user`), and waits for the resulting event with `waitFor`.
 *
 * `transport` picks how events reach the bot: real webhooks (default), the
 * adapter's websocket mode, or the serverless websocket listener forwarding to
 * the local webhook server.
 */
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { AdapterRateLimitError, createWebexAdapter, type WebexAdapter } from "@bitbasti/chat-adapter-webex";
import { createMemoryState } from "@chat-adapter/state-memory";
import {
  type ActionEvent,
  Chat,
  type Logger,
  type Message,
  type ModalCloseEvent,
  type ModalResponse,
  type ModalSubmitEvent,
  type Thread,
} from "chat";
import { inject } from "vitest";
import { readEnv } from "./env";
import { type E2EContext, E2E_DEVICE_NAME } from "./global-setup";
import { eventually, type WebexMessageInfo, WebexClient } from "./webex-rest";

export interface Handlers {
  action?: (event: ActionEvent) => Promise<void>;
  direct?: (thread: Thread, message: Message) => Promise<void>;
  mention?: (thread: Thread, message: Message) => Promise<void>;
  modalClose?: (event: ModalCloseEvent) => Promise<void>;
  modalSubmit?: (event: ModalSubmitEvent) => Promise<ModalResponse | undefined>;
  subscribed?: (thread: Thread, message: Message) => Promise<void>;
}

export type BotEvent =
  | { message: Message; thread: Thread; type: "direct" }
  | { message: Message; thread: Thread; type: "mention" }
  | { message: Message; thread: Thread; type: "subscribed" }
  | { event: ActionEvent; type: "action" }
  | { event: ModalSubmitEvent; type: "modalSubmit" }
  | { event: ModalCloseEvent; type: "modalClose" };

type EventOf<T extends BotEvent["type"]> = Extract<BotEvent, { type: T }>;

export interface LogEntry {
  level: "debug" | "error" | "info" | "warn";
  message: string;
  meta?: unknown;
}

export type Transport = "webhook" | "websocket" | "listener";

export interface LiveBot {
  adapter: WebexAdapter;
  /** The bot's own token, for checks a user can't make (e.g. reading its DM room). */
  botApi: WebexClient;
  chat: Chat;
  ctx: E2EContext;
  events: BotEvent[];
  handlerErrors: unknown[];
  handlers: Handlers;
  logs: LogEntry[];
  /** Posts `text` as the user in the space, mentioning the bot. */
  mentionBot(text: string, extra?: Record<string, unknown>): Promise<WebexMessageInfo>;
  /** Thread ID the adapter uses for a group-space thread rooted at `rootMessageId`. */
  threadIdFor(rootMessageId: string): string;
  stop(): Promise<void>;
  transport: Transport;
  /** The real Webex user who plays the human side. */
  user: WebexClient;
  waitFor<T extends BotEvent["type"]>(type: T, match: (event: EventOf<T>) => boolean, what: string): Promise<EventOf<T>>;
  webhookResponses: number[];
}

/** A unique marker to find this test's messages in a shared space. */
export function tag(): string {
  return `e2e-${randomBytes(4).toString("hex")}`;
}

export async function startLiveBot({ transport = "webhook" }: { transport?: Transport } = {}): Promise<LiveBot> {
  const ctx = inject("e2e");
  const env = readEnv();
  const user = new WebexClient(env.userToken);
  const botApi = new WebexClient(env.botToken);
  const startedAt = new Date(Date.now() - 1000).toISOString();

  const logs: LogEntry[] = [];
  const logger = recordingLogger(logs);
  // No botUserId: the adapter discovers its identity via /people/me, like a fresh deployment.
  const forwardingSecret = randomBytes(24).toString("hex");
  const adapter = createWebexAdapter({
    botToken: env.botToken,
    webhookSecret: ctx.webhookSecret || undefined,
    mode: transport === "websocket" ? "websocket" : "webhook",
    deviceName: E2E_DEVICE_NAME,
    webSocketForwardingSecret: forwardingSecret,
    logger,
  });
  const chat = new Chat({ userName: "e2e-bot", adapters: { webex: adapter }, state: createMemoryState(), logger: "silent" });

  const handlers: Handlers = {};
  const events: BotEvent[] = [];
  const handlerErrors: unknown[] = [];
  const listeners = new Set<() => void>();
  const record = (event: BotEvent) => {
    events.push(event);
    for (const listener of listeners) listener();
  };
  const guard = async <T>(run: () => Promise<T> | undefined): Promise<T | undefined> => {
    try {
      return await run();
    } catch (error) {
      handlerErrors.push(error);
      for (const listener of listeners) listener();
      throw error;
    }
  };

  chat.onNewMention(async (thread, message) => {
    record({ type: "mention", thread, message });
    await guard(() => handlers.mention?.(thread, message));
  });
  chat.onSubscribedMessage(async (thread, message) => {
    record({ type: "subscribed", thread, message });
    await guard(() => handlers.subscribed?.(thread, message));
  });
  chat.onDirectMessage(async (thread, message) => {
    record({ type: "direct", thread, message });
    await guard(() => handlers.direct?.(thread, message));
  });
  chat.onAction(async (event) => {
    record({ type: "action", event });
    await guard(() => handlers.action?.(event));
  });
  chat.onModalSubmit(async (event) => {
    record({ type: "modalSubmit", event });
    return guard(() => handlers.modalSubmit?.(event));
  });
  chat.onModalClose(async (event) => {
    record({ type: "modalClose", event });
    await guard(() => handlers.modalClose?.(event));
  });
  // In websocket mode this connects, and resolves once Webex has accepted the connection.
  await chat.initialize();

  const pending = new Set<Promise<unknown>>();
  const webhookResponses: number[] = [];
  const server = createServer(async (req, res) => {
    try {
      const response = await chat.webhooks.webex(await toRequest(req, ctx.port), {
        waitUntil: (task) => {
          pending.add(task);
          void task.finally(() => pending.delete(task));
        },
      });
      webhookResponses.push(response.status);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(await response.text());
    } catch (error) {
      webhookResponses.push(500);
      res.writeHead(500);
      res.end(String(error));
    }
  });
  if (transport !== "websocket") {
    await listen(server, ctx.port);
  }

  const listenerAbort = new AbortController();
  const listenerTasks: Promise<unknown>[] = [];
  if (transport === "listener") {
    const response = await adapter.startWebSocketListener(
      { waitUntil: (task) => void listenerTasks.push(task) },
      30 * 60 * 1000,
      listenerAbort.signal,
      `http://localhost:${ctx.port}/api/webhooks/webex`
    );
    if (response.status !== 200) {
      throw new Error(`startWebSocketListener answered ${response.status}: ${await response.text()}`);
    }
    await eventually(
      async () => logs.find((entry) => entry.message === "Webex websocket listener connected"),
      { timeoutMs: ctx.timeoutMs, intervalMs: 200, what: "the websocket listener to connect" }
    );
  }

  const waitFor: LiveBot["waitFor"] = (type, match, what) =>
    new Promise((resolve, reject) => {
      const check = () => {
        if (handlerErrors.length > 0) {
          finish();
          reject(new Error(`A bot handler threw while waiting for ${what}: ${String(handlerErrors[0])}`));
          return;
        }
        const found = events.find((event): event is EventOf<typeof type> => event.type === type && match(event as never));
        if (found) {
          finish();
          resolve(found);
        }
      };
      const timer = setTimeout(() => {
        finish();
        reject(new Error(`Timed out after ${ctx.timeoutMs} ms waiting for ${what} (a real Webex webhook)`));
      }, ctx.timeoutMs);
      const finish = () => {
        clearTimeout(timer);
        listeners.delete(check);
      };
      listeners.add(check);
      check();
    });

  return {
    adapter,
    botApi,
    chat,
    ctx,
    events,
    handlerErrors,
    handlers,
    logs,
    user,
    waitFor,
    webhookResponses,
    mentionBot: (text, extra = {}) =>
      user.sendMessage({
        roomId: ctx.roomId,
        markdown: `<@personId:${ctx.bot.id}|${ctx.bot.name}> ${text}`,
        ...extra,
      }),
    threadIdFor: (rootMessageId) => adapter.encodeThreadId({ roomId: ctx.roomId, rootMessageId }),
    transport,
    stop: async () => {
      listenerAbort.abort();
      await Promise.allSettled(listenerTasks);
      await Promise.allSettled([...pending]);
      if (transport === "websocket") {
        // Chat's shutdown disconnects the adapter, which closes the socket and deletes its device.
        await chat.shutdown();
      } else {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      if (!ctx.keep && !ctx.ownsRoom) {
        await cleanUpMessages(ctx, user, botApi, startedAt);
      }
    },
  };
}

/** Deletes what this run posted in a space the suite didn't create (a created space is deleted whole). */
async function cleanUpMessages(ctx: E2EContext, user: WebexClient, botApi: WebexClient, since: string): Promise<void> {
  const room = await user.listMessages({ roomId: ctx.roomId, max: "200" });
  const direct = await user.request<{ items: WebexMessageInfo[] }>(
    "GET",
    `/messages/direct?personId=${encodeURIComponent(ctx.bot.id)}`
  );
  for (const message of [...room, ...direct.items].filter((candidate) => candidate.created >= since)) {
    const owner = message.personId === ctx.bot.id ? botApi : message.personId === ctx.user.id ? user : undefined;
    await owner?.deleteMessage(message.id).catch(() => {});
  }
}

function recordingLogger(entries: LogEntry[]): Logger {
  const log =
    (level: LogEntry["level"]) =>
    (message: string, meta?: unknown): void => {
      entries.push({ level, message, meta });
      if (level === "error" || level === "warn") {
        console.warn(`[e2e adapter ${level}] ${message}`, meta ?? "");
      }
    };
  const logger: Logger = {
    debug: log("debug"),
    info: log("info"),
    warn: log("warn"),
    error: log("error"),
    child: () => logger,
  };
  return logger;
}

async function toRequest(req: IncomingMessage, port: number): Promise<Request> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (typeof value === "string") headers.set(key, value);
  }
  return new Request(`http://localhost:${port}${req.url ?? "/"}`, {
    method: req.method,
    headers,
    body: req.method === "GET" || req.method === "HEAD" ? undefined : Buffer.concat(chunks),
  });
}

function listen(server: Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, () => resolve());
  });
}

/** Waits until the user can see a bot message in the space (optionally in a thread) that matches. */
export function waitForBotMessage(
  bot: LiveBot,
  match: (message: WebexMessageInfo) => boolean,
  what: string,
  options: { parentId?: string; roomId?: string } = {}
): Promise<WebexMessageInfo> {
  return eventually(
    async () => {
      const query: Record<string, string> = { roomId: options.roomId ?? bot.ctx.roomId, max: "50" };
      if (options.parentId) query.parentId = options.parentId;
      const messages = await bot.user.listMessages(query);
      return messages.find((message) => message.personId === bot.ctx.bot.id && match(message));
    },
    { timeoutMs: bot.ctx.timeoutMs, what }
  );
}

/** The Adaptive Card of a message, as the user's Webex client receives it. */
export function cardOf(message: WebexMessageInfo): Record<string, unknown> {
  const card = message.attachments?.find((attachment) => attachment.contentType === "application/vnd.microsoft.card.adaptive");
  if (!card) {
    throw new Error(`Message ${message.id} has no Adaptive Card`);
  }
  return card.content;
}

/**
 * Presses the Action.Submit titled `title` on a card as the user: Webex
 * clients send the action's `data` merged with the card's input values.
 */
export function pressButton(
  bot: LiveBot,
  message: WebexMessageInfo,
  title: string,
  inputs: Record<string, string> = {}
): Promise<{ id: string }> {
  const actions = (cardOf(message).actions ?? []) as Array<{ data?: Record<string, string>; title?: string }>;
  const action = actions.find((candidate) => candidate.title === title);
  if (!action) {
    throw new Error(`Card ${message.id} has no button "${title}" (has: ${actions.map((a) => a.title).join(", ")})`);
  }
  return bot.user.submitCard(message.id, { ...action.data, ...inputs });
}

const MAX_RATE_LIMIT_WAIT_MS = 90_000;

/**
 * Wraps `target` so its async methods wait out Webex rate limits
 * (`AdapterRateLimitError`, honouring `retry-after`) and retry, up to 3 times;
 * synchronous methods pass through unchanged.
 * The history tests list a lot late in the suite, when the bot's quota runs low.
 */
export function patient<T extends object>(target: T): T {
  return new Proxy(target, {
    get(object, property, receiver) {
      const value = Reflect.get(object, property, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const first: unknown = value.apply(object, args);
        if (!(first instanceof Promise)) return first;
        const retry = async (pending: Promise<unknown>, attempt: number): Promise<unknown> => {
          try {
            return await pending;
          } catch (error) {
            if (!(error instanceof AdapterRateLimitError) || attempt >= 3) throw error;
            const waitMs = ((error.retryAfter ?? 30) + 1) * 1000;
            // Fail with the rate limit itself rather than a later test timeout.
            if (waitMs > MAX_RATE_LIMIT_WAIT_MS) throw error;
            console.warn(`[e2e] Webex rate limit, retrying ${String(property)} in ${waitMs / 1000}s`);
            await new Promise((resolve) => setTimeout(resolve, waitMs));
            return retry(value.apply(object, args) as Promise<unknown>, attempt + 1);
          }
        };
        return retry(first, 0);
      };
    },
  });
}
