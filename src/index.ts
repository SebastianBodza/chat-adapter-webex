import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import {
  AdapterRateLimitError,
  AuthenticationError,
  extractCard,
  extractFiles,
  NetworkError,
  PermissionError,
  ResourceNotFoundError,
  toBuffer,
  ValidationError,
} from "./shared";
import type {
  ActionEvent,
  Adapter,
  AdapterPostableMessage,
  Attachment,
  ChannelInfo,
  ChatInstance,
  EmojiValue,
  FetchOptions,
  FetchResult,
  FormattedContent,
  ListThreadsOptions,
  ListThreadsResult,
  Lock,
  Logger,
  Message as ChatMessage,
  ModalElement,
  ModalResponse,
  RawMessage,
  ThreadInfo,
  ThreadSummary,
  WebhookOptions,
} from "chat";
import {
  ConsoleLogger,
  defaultEmojiResolver,
  Message,
  NotImplementedError,
} from "chat";
import { cardToFallbackText, cardToWebexAdaptiveCard } from "./cards";
import { WebexFormatConverter } from "./markdown";
import {
  type MercuryEvent,
  type MercurySocketFactory,
  uuidOf,
  WebexMercury,
} from "./websocket";
import {
  extractWebexModalValues,
  modalToFallbackText,
  modalToWebexAdaptiveCard,
  parseWebexModalAction,
} from "./modals";
import type {
  WebexAttachmentAction,
  WebexListMessagesResponse,
  WebexMessage,
  WebexPerson,
  WebexRoom,
  WebexThreadId,
  WebexWebhookPayload,
} from "./types";

const DEFAULT_WEBEX_BASE_URL = "https://webexapis.com/v1";
const DM_ROOT_SENTINEL = "root";
const DM_ROOM_PREFIX = "dm:";
const AUTHOR_LOOKUP_BATCH = 5;
const BOT_IDENTITY_RETRY_MS = 60 * 1000;
/** How long a looked-up person is trusted, in memory and in Chat state (Google Chat uses 7 days, Slack 8). */
const PERSON_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** People kept in memory per instance; the oldest are dropped beyond this. */
const PERSON_CACHE_MAX = 1000;

/** A person as kept in Chat state, with when Webex was asked. */
interface StoredWebexPerson {
  person: WebexPerson;
  fetchedAt: number;
}

/**
 * Yields from `source` until `signal` aborts, even while waiting for the next
 * chunk, then stops the source. The same as Chat's own stream wrapper, for
 * callers of `adapter.stream()` that pass a signal directly.
 */
async function* untilAborted<T>(
  source: AsyncIterable<T>,
  signal: AbortSignal | undefined
): AsyncIterable<T> {
  if (!signal) {
    yield* source;
    return;
  }
  const iterator = source[Symbol.asyncIterator]();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<IteratorResult<T>>((resolve) => {
    onAbort = () => resolve({ done: true, value: undefined });
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    while (!signal.aborted) {
      const result = await Promise.race([iterator.next(), aborted]);
      if (result.done || signal.aborted) {
        return;
      }
      yield result.value;
    }
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
    iterator.return?.().catch(() => undefined);
  }
}
/**
 * Interim edits a streamed reply may use. Webex allows 10 edits per message,
 * so this leaves room for the final text (and one spare).
 */
const STREAM_INTERIM_EDITS = 8;
const DEFAULT_STREAM_INTERVAL_MS = 500;
const DM_MAPPING_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** How long a room's type and visibility are trusted, in memory and in Chat state. */
const ROOM_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
/** Rooms kept in memory per instance; the oldest are dropped beyond this. */
const ROOM_CACHE_MAX = 1000;
const roomInfoKey = (roomId: string) => `webex:room:${roomId}`;
/**
 * Marks a room where someone from another organization has posted. Kept apart
 * from the room's type and visibility, which expire after a day: a guest who
 * posted keeps the room external for ROOM_EXTERNAL_TTL_MS after the bot last saw them.
 */
const roomExternalKey = (roomId: string) => `webex:room-external:${roomId}`;

/**
 * Who can see a conversation: the same values as chat's ChannelVisibility,
 * which is newer than the oldest supported chat, 4.15.
 */
export type WebexChannelVisibility = "private" | "workspace" | "external" | "unknown";

/** What the adapter remembers about a room to answer getChannelVisibility(). */
interface WebexRoomInfo {
  type?: "direct" | "group";
  isPublic?: boolean;
  /**
   * Until when the room counts as external: someone from another organization
   * than the bot's posted there within ROOM_EXTERNAL_TTL_MS.
   */
  externalUntil?: number;
}

/** How long a room stays external after the bot last saw someone from another organization there. */
const ROOM_EXTERNAL_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const isExternal = (info: WebexRoomInfo | undefined): boolean =>
  (info?.externalUntil ?? 0) > Date.now();
/** The later of two expiry times that may be missing. */
const laterOf = (a?: number, b?: number): number | undefined =>
  a === undefined ? b : b === undefined ? a : Math.max(a, b);
const DM_MAPPING_REFRESH_MS = 24 * 60 * 60 * 1000;
/**
 * The Chat state key for a person's DM room. Like Chat's own keys (dedupe,
 * locks, subscriptions) and other adapters' keys, it isn't scoped to the bot:
 * bots that share a state store separate their keys with the state adapter's
 * keyPrefix.
 */
const dmRoomKey = (personId: string) => `webex:dm-room:${personId}`;
/**
 * A chunk of a streamed reply: text, or one of chat's structured chunks, of
 * which only `markdown_text` carries text. (chat's own StreamChunk type is
 * newer than the oldest supported chat, 4.15.)
 */
export type WebexStreamChunk = string | { type: string; text?: string };

/** The streaming options the adapter reads. */
export interface WebexStreamOptions {
  /** First interval between interim edits; it doubles after each. Default 500 ms. */
  updateIntervalMs?: number;
  /** Stops reading the stream; what arrived so far is kept. */
  signal?: AbortSignal;
}

/** What `getUser` returns; the same shape as chat's UserInfo. */
export interface WebexUserInfo {
  userId: string;
  userName: string;
  fullName: string;
  email?: string;
  isBot: boolean;
  avatarUrl?: string;
}

const EMOJI_PLACEHOLDER_REGEX = /\{\{emoji:([a-z0-9_]+)\}\}/gi;
const HMAC_SHA1_HEX_LENGTH = 40;
const MAX_WEBEX_PAGE_SIZE = 100;
const WEBEX_PREFIX = "webex";
const WEBEX_MODAL_STATE_KEY_PREFIX = "webex:modal:view:";
const WEBEX_MODAL_STATE_TTL_MS = 24 * 60 * 60 * 1000;

interface WebexRequestInit extends Omit<RequestInit, "body"> {
  body?: unknown;
}

interface WebexModalState {
  callbackId: string;
  contextId?: string;
  privateMetadata?: string;
  threadId: string;
  viewId: string;
}

/** Configuration options for the Webex adapter. */
export interface WebexAdapterConfig {
  /** Webex API base URL (default: `"https://webexapis.com/v1"`). */
  baseUrl?: string;
  /** Bot access token from the Webex Developer Portal. */
  botToken: string;
  /** Webex person ID of the bot. When provided, the `/people/me` call is skipped during initialization. */
  botUserId?: string;
  /** Logger instance used by the adapter. */
  logger: Logger;
  /** Bot display name (default: `"webex-bot"`, overridden by the bot's Webex profile). */
  userName?: string;
  /** Shared secret for HMAC-SHA1 webhook signature verification. */
  webhookSecret?: string;
  /**
   * How events arrive: `"webhook"` (default) through `handleWebhook`, or `"websocket"` over a
   * connection the bot opens to Webex, so it needs no public URL. In websocket mode
   * `initialize()` connects, `disconnect()` closes the connection, and `handleWebhook` accepts
   * only events forwarded by `startWebSocketListener`.
   */
  mode?: WebexAdapterMode;
  /**
   * Shared secret that authenticates events `startWebSocketListener` forwards to
   * `handleWebhook` (header `x-webex-websocket-token`). Default: the bot token.
   */
  webSocketForwardingSecret?: string;
  /**
   * Websocket: the WDM devices endpoint to register with (default: the one Webex's service
   * catalog lists for the bot's org).
   */
  devicesUrl?: string;
  /** Websocket: the device name Webex lists for this bot connection. */
  deviceName?: string;
  /** Websocket: opens the socket (default: the global `WebSocket`). For tests and proxies. */
  createSocket?: MercurySocketFactory;
}

/** How the adapter receives events. */
export type WebexAdapterMode = "webhook" | "websocket";

/** An event `startWebSocketListener` forwards to the webhook endpoint. */
export interface WebexForwardedWebSocketEvent {
  event: MercuryEvent;
  timestamp: number;
  type: "websocket_event";
}

const WEBSOCKET_FORWARDING_HEADER = "x-webex-websocket-token";
/** How long an event id from the websocket is remembered, so overlapping listeners handle it once. */
const WEBSOCKET_DEDUPE_MS = 10 * 60 * 1000;
const WEBSOCKET_FORWARD_ATTEMPTS = 3;
const WEBSOCKET_FORWARD_RETRY_MS = 1000;
/**
 * How long `disconnect()` waits for handlers still running on websocket events. Bounded, so a
 * handler that calls `chat.shutdown()` itself (and so waits for its own shutdown) can't hang it.
 */
const WEBSOCKET_HANDLER_WAIT_MS = 10_000;

export class WebexAdapter implements Adapter<WebexThreadId, WebexMessage> {
  readonly name = WEBEX_PREFIX;

  private readonly botToken: string;
  private readonly webhookSecret?: string;
  private readonly logger: Logger;
  private readonly baseUrl: string;
  private readonly formatConverter = new WebexFormatConverter();
  private chat: ChatInstance | null = null;
  private _botUserId?: string;
  private _userName: string;
  private readonly personCache = new Map<string, WebexPerson>();
  /** When each cached person was looked up, to expire them after PERSON_CACHE_TTL_MS. */
  private readonly personFetchedAt = new Map<string, number>();
  private readonly roomTypeCache = new Map<string, "direct" | "group">();
  /** Room ID → type and visibility, with when they were looked up. */
  private readonly roomInfoCache = new Map<string, WebexRoomInfo & { at: number }>();
  /** The bot's organization, to spot people from other organizations. */
  private botOrgId?: string;
  private readonly dmRoomCache = new Map<string, string>();
  /** DM room ID → the person on the other side of the bot. */
  private readonly dmPersonCache = new Map<string, string>();
  /** When this instance last wrote each person's DM room to Chat state. */
  private readonly dmRoomPersisted = new Map<string, { at: number; roomId: string }>();
  /** When this instance last asked Webex for the bot's identity, and the request in flight. */
  private botIdentityAttemptAt?: number;
  private botIdentityRequest?: Promise<void>;
  private readonly config: WebexAdapterConfig;
  private readonly mode: WebexAdapterMode;
  private readonly webSocketForwardingSecret: string;
  private mercury?: WebexMercury;
  /** Bumped by `disconnect()`, so a start still looking up the org doesn't connect afterwards. */
  private webSocketGeneration = 0;
  /** Handlers Chat runs for websocket events; `disconnect()` waits for them. */
  private readonly webSocketHandlers = new Set<Promise<unknown>>();
  private readonly webSocketOptions: WebhookOptions = {
    waitUntil: (task) => {
      const tracked = Promise.resolve(task).catch(() => undefined);
      this.webSocketHandlers.add(tracked);
      void tracked.finally(() => this.webSocketHandlers.delete(tracked));
    },
  };

  constructor(config: WebexAdapterConfig) {
    this.config = config;
    this.mode = config.mode ?? "webhook";
    this.botToken = config.botToken;
    this.webSocketForwardingSecret = config.webSocketForwardingSecret ?? config.botToken;
    this.webhookSecret = config.webhookSecret;
    this.logger = config.logger;
    this.baseUrl = config.baseUrl ?? DEFAULT_WEBEX_BASE_URL;
    this._botUserId = config.botUserId;
    this._userName = config.userName ?? "webex-bot";
  }

  get botUserId(): string | undefined {
    return this._botUserId;
  }

  get userName(): string {
    return this._userName;
  }

  async initialize(chat: ChatInstance): Promise<void> {
    this.chat = chat;
    const generation = this.webSocketGeneration;
    await this.ensureBotIdentity();
    if (this.mode === "websocket") {
      await this.startWebSocketMode(generation);
    }
  }

  /**
   * Learns the bot's own person ID from `/people/me`, unless it was configured.
   * The adapter needs it to drop its own messages (Webex sends webhooks for
   * them too) and to tell who the other person in a DM is. If the lookup
   * fails, webhooks retry it at most once a minute, so a brief outage at
   * startup doesn't leave the bot answering itself until it restarts, and a
   * long one doesn't add a request to every webhook. Concurrent callers share
   * one request.
   */
  private async ensureBotIdentity(): Promise<void> {
    if (this._botUserId) {
      return;
    }
    if (this.botIdentityRequest) {
      return this.botIdentityRequest;
    }
    const now = Date.now();
    if (
      this.botIdentityAttemptAt !== undefined &&
      now - this.botIdentityAttemptAt < BOT_IDENTITY_RETRY_MS
    ) {
      return;
    }

    this.botIdentityAttemptAt = now;
    this.botIdentityRequest = this.fetchBotIdentity().finally(() => {
      this.botIdentityRequest = undefined;
    });
    return this.botIdentityRequest;
  }

  private async fetchBotIdentity(): Promise<void> {
    try {
      const me = await this.webexRequest<WebexPerson>("/people/me", {
        method: "GET",
      });
      this._botUserId = me.id;
      this.botOrgId = me.orgId;
      this.rememberPerson(me, Date.now());
      this._userName = me.nickName || me.displayName || this._userName;
      this.logger.info("Webex auth completed", {
        botUserId: this._botUserId,
        userName: this._userName,
      });
    } catch (error) {
      this.logger.warn("Could not fetch Webex bot identity", { error });
    }
  }

  async handleWebhook(
    request: Request,
    options?: WebhookOptions
  ): Promise<Response> {
    const forwardingToken = request.headers.get(WEBSOCKET_FORWARDING_HEADER);
    if (forwardingToken !== null) {
      return this.handleForwardedWebSocketEvent(request, forwardingToken, options);
    }
    if (this.mode === "websocket") {
      return new Response("Webhooks are disabled in websocket mode", {
        status: 405,
      });
    }

    const body = await request.text();
    if (
      !this.verifyWebhookSignature(
        body,
        request.headers.get("x-spark-signature")
      )
    ) {
      return new Response("Invalid signature", { status: 401 });
    }

    let payload: WebexWebhookPayload;
    try {
      payload = JSON.parse(body) as WebexWebhookPayload;
    } catch {
      return new Response("Invalid JSON", { status: 400 });
    }

    if (!this.chat) {
      this.logger.warn("Chat instance not initialized, ignoring webhook");
      return new Response("ok", { status: 200 });
    }

    const processTask = this.dispatch(payload, options);

    if (options?.waitUntil) {
      options.waitUntil(processTask);
    }

    return new Response("ok", { status: 200 });
  }

  /** Handles one event, from a webhook or the websocket. Never throws. */
  private async dispatch(
    payload: WebexWebhookPayload,
    options?: WebhookOptions,
    source: "webhook" | "websocket" = "webhook"
  ): Promise<void> {
    let claim: Lock | undefined | null;
    try {
      await this.ensureBotIdentity();
      if (source === "websocket") {
        claim = await this.claimWebSocketEvent(payload);
        if (claim === null) {
          return;
        }
      }
      if (payload.resource === "messages" && payload.event === "created") {
        await this.handleMessageCreatedWebhook(payload, options);
      } else if (
        payload.resource === "attachmentActions" &&
        payload.event === "created"
      ) {
        await this.handleAttachmentActionWebhook(payload, options);
      }
    } catch (error) {
      this.logger.error(`Error handling Webex ${source}`, {
        resource: payload.resource,
        event: payload.event,
        error,
      });
      // Let a redelivery or an overlapping listener try again.
      if (claim) {
        await this.chat
          ?.getState()
          .releaseLock(claim)
          .catch(() => undefined);
      }
    }
  }

  /**
   * Claims an event from the websocket: `null` when another delivery already has it. Two
   * listeners overlap (one cron run starts before the last one stops), and each has its own
   * device, so both get every event. `undefined` when there is nothing to claim it with.
   */
  private async claimWebSocketEvent(
    payload: WebexWebhookPayload
  ): Promise<Lock | null | undefined> {
    const id = payload.data?.id;
    const state = this.chat?.getState();
    if (!(id && state)) {
      return undefined;
    }
    return state.acquireLock(
      `webex:websocket-event:${payload.resource}:${id}`,
      WEBSOCKET_DEDUPE_MS
    );
  }

  private async handleForwardedWebSocketEvent(
    request: Request,
    token: string,
    options?: WebhookOptions
  ): Promise<Response> {
    if (!this.constantTimeEqual(token, this.webSocketForwardingSecret)) {
      this.logger.warn("Invalid websocket forwarding token");
      return new Response("Invalid websocket token", { status: 401 });
    }
    let forwarded: Partial<WebexForwardedWebSocketEvent>;
    try {
      forwarded = JSON.parse(await request.text()) as Partial<WebexForwardedWebSocketEvent>;
    } catch {
      return new Response("Invalid JSON", { status: 400 });
    }
    const event = forwarded?.event;
    if (
      forwarded?.type !== "websocket_event" ||
      !event ||
      (event.resource !== "messages" && event.resource !== "attachmentActions") ||
      typeof event.id !== "string"
    ) {
      return new Response("Invalid websocket event", { status: 400 });
    }
    if (!this.chat) {
      this.logger.warn("Chat instance not initialized, ignoring forwarded websocket event");
      return new Response("ok", { status: 200 });
    }
    this.logger.debug("Webex forwarded websocket event received", {
      resource: event.resource,
    });
    const task = this.dispatch(this.webSocketPayload(event), options, "websocket");
    if (options?.waitUntil) {
      options.waitUntil(task);
    }
    return new Response("ok", { status: 200 });
  }

  private webSocketPayload(event: MercuryEvent): WebexWebhookPayload {
    return {
      resource: event.resource,
      event: "created",
      actorId: event.actorId,
      data: { id: event.id, roomId: event.roomId },
    };
  }

  private createMercury(onEvent: (event: MercuryEvent) => Promise<void>): WebexMercury {
    return new WebexMercury({
      token: this.botToken,
      logger: this.logger,
      devicesUrl: this.config.devicesUrl,
      deviceName: this.config.deviceName ?? `chat-sdk-${this._userName}`,
      createSocket: this.config.createSocket,
      selfUuid: () => (this._botUserId ? uuidOf(this._botUserId) : undefined),
      orgUuid: () => (this.botOrgId ? uuidOf(this.botOrgId) : undefined),
      onEvent,
    });
  }

  /**
   * The bot's org, to find its WDM host. `/people/me` is skipped when `botUserId` is
   * configured, so websocket connections ask for it themselves.
   */
  private async ensureBotOrg(): Promise<void> {
    await this.ensureBotIdentity();
    if (this.botOrgId) {
      return;
    }
    try {
      const me = await this.webexRequest<WebexPerson>("/people/me", { method: "GET" });
      this.botOrgId = me.orgId;
    } catch (error) {
      this.logger.warn("Could not fetch the Webex bot's org", { error });
    }
  }

  /**
   * Websocket mode: registers a device, connects out to Webex and keeps the connection up (pings,
   * reconnects with backoff). Events go through the same handling as webhooks. Called by
   * `initialize()`; resolves once connected, and rejects if Webex refuses the token.
   */
  protected async startWebSocketMode(
    generation = this.webSocketGeneration
  ): Promise<void> {
    if (this.mercury || generation !== this.webSocketGeneration) {
      return;
    }
    await this.ensureBotOrg();
    // disconnect() ran meanwhile, or another start won.
    if (this.mercury || generation !== this.webSocketGeneration) {
      return;
    }
    const mercury = this.createMercury((event) =>
      this.dispatch(this.webSocketPayload(event), this.webSocketOptions, "websocket")
    );
    this.mercury = mercury;
    try {
      await mercury.start();
    } catch (error) {
      if (this.mercury === mercury) {
        this.mercury = undefined;
      }
      throw error;
    }
  }

  /**
   * Starts a websocket listener for serverless functions, where no connection outlives a request.
   * It connects for `durationMs`, acks each event, and forwards it to `webhookUrl` with the
   * `x-webex-websocket-token` header, where `handleWebhook` handles it; without `webhookUrl` it
   * handles events itself. Run it from a cron job that starts a new one before the last one stops.
   *
   * @param options - Webhook options with the `waitUntil` that keeps the function alive
   * @param durationMs - How long to listen (default: 180000 ms = 3 minutes)
   * @param abortSignal - Stops the listener early
   * @param webhookUrl - Where to forward events (the route that calls `handleWebhook`)
   */
  async startWebSocketListener(
    options: WebhookOptions,
    durationMs = 180_000,
    abortSignal?: AbortSignal,
    webhookUrl?: string
  ): Promise<Response> {
    if (!options.waitUntil) {
      return new Response("waitUntil not provided", { status: 500 });
    }
    this.logger.info("Starting Webex websocket listener", {
      durationMs,
      webhookUrl: webhookUrl ? "configured" : "not configured",
    });
    options.waitUntil(
      this.runWebSocketListener(durationMs, abortSignal, webhookUrl, options)
    );
    return new Response(
      JSON.stringify({
        status: "listening",
        durationMs,
        message: `Websocket listener started, will run for ${durationMs / 1000} seconds`,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }

  /** Runs one listener for `durationMs`, then disconnects and deletes its device. */
  protected async runWebSocketListener(
    durationMs: number,
    abortSignal?: AbortSignal,
    webhookUrl?: string,
    options?: WebhookOptions
  ): Promise<void> {
    await this.ensureBotOrg();
    const mercury = this.createMercury((event) =>
      webhookUrl
        ? this.forwardWebSocketEvent(webhookUrl, {
            type: "websocket_event",
            event,
            timestamp: Date.now(),
          })
        : this.dispatch(this.webSocketPayload(event), options, "websocket")
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = new Promise<void>((resolve) => {
      if (abortSignal?.aborted) {
        resolve();
        return;
      }
      timer = setTimeout(resolve, durationMs);
      abortSignal?.addEventListener(
        "abort",
        () => {
          this.logger.info("Webex websocket listener received abort signal");
          resolve();
        },
        { once: true }
      );
    });
    try {
      await Promise.race([
        mercury
          .start()
          .then(() => this.logger.info("Webex websocket listener connected")),
        done,
      ]);
      await done;
      this.logger.info("Webex websocket listener duration elapsed, disconnecting");
    } catch (error) {
      this.logger.error("Webex websocket listener error", { error: String(error) });
    } finally {
      clearTimeout(timer);
      await mercury.stop();
      this.logger.info("Webex websocket listener stopped");
    }
  }

  /**
   * Posts one event to the webhook endpoint. The event is acked to Webex already, so network
   * errors, 429 and 5xx answers are retried (3 attempts in all); other failures are logged.
   * Never throws.
   */
  protected async forwardWebSocketEvent(
    webhookUrl: string,
    event: WebexForwardedWebSocketEvent
  ): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      let retryable: boolean;
      try {
        const response = await fetch(webhookUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            [WEBSOCKET_FORWARDING_HEADER]: this.webSocketForwardingSecret,
          },
          body: JSON.stringify(event),
        });
        if (response.ok) {
          return;
        }
        retryable = response.status === 429 || response.status >= 500;
        this.logger.error("Failed to forward websocket event", {
          resource: event.event.resource,
          status: response.status,
          attempt,
          error: await response.text(),
        });
      } catch (error) {
        retryable = true;
        this.logger.error("Error forwarding websocket event", {
          resource: event.event.resource,
          attempt,
          error: String(error),
        });
      }
      if (!retryable || attempt >= WEBSOCKET_FORWARD_ATTEMPTS) {
        return;
      }
      await new Promise((resolve) =>
        setTimeout(resolve, WEBSOCKET_FORWARD_RETRY_MS * attempt)
      );
    }
  }

  /**
   * Closes the websocket (websocket mode), deletes its device, and waits up to 10 seconds for
   * handlers still running on its events, so Chat doesn't close its state under them. No-op
   * otherwise.
   */
  async disconnect(): Promise<void> {
    this.webSocketGeneration++;
    const mercury = this.mercury;
    this.mercury = undefined;
    if (mercury) {
      await mercury.stop();
      await this.waitForWebSocketHandlers();
      this.logger.info("Webex websocket disconnected");
    }
  }

  private async waitForWebSocketHandlers(): Promise<void> {
    if (this.webSocketHandlers.size === 0) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = await Promise.race([
      Promise.allSettled([...this.webSocketHandlers]).then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), WEBSOCKET_HANDLER_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
    if (timedOut) {
      this.logger.warn("Webex websocket: handlers still running at shutdown, not waiting longer", {
        handlers: this.webSocketHandlers.size,
        waitedMs: WEBSOCKET_HANDLER_WAIT_MS,
      });
    }
  }

  private async handleMessageCreatedWebhook(
    payload: WebexWebhookPayload,
    options?: WebhookOptions
  ): Promise<void> {
    const messageId = payload.data?.id;
    if (!messageId) {
      return;
    }

    const message = await this.getMessage(messageId);
    if (!message) {
      return;
    }

    if (this.isMessageFromSelf(message)) {
      return;
    }

    if (message.roomType) {
      this.roomTypeCache.set(message.roomId, message.roomType);
    }

    const threadId = await this.threadIdForMessage(message, message.personId);
    await this.loadAuthors([message]);
    await this.ensureRoomInfo(message);
    const parsedMessage = this.parseWebexMessage(message, threadId);

    this.chat?.processMessage(this, threadId, parsedMessage, options);
  }

  private async handleAttachmentActionWebhook(
    payload: WebexWebhookPayload,
    options?: WebhookOptions
  ): Promise<void> {
    const attachmentActionId = payload.data?.id;
    if (!attachmentActionId) {
      return;
    }

    const action = await this.webexRequest<WebexAttachmentAction>(
      `/attachment/actions/${encodeURIComponent(attachmentActionId)}`,
      { method: "GET" }
    );

    const message = await this.getMessage(action.messageId);
    if (!message) {
      return;
    }

    if (message.roomType) {
      this.roomTypeCache.set(message.roomId, message.roomType);
    }

    const threadId = await this.threadIdForMessage(message, action.personId);

    const author = await this.buildActionAuthor(
      action.personId,
      payload.data?.personEmail
    );
    if (action.personId) {
      await this.noteAuthorOrgs(message.roomId, [action.personId]);
    }
    await this.ensureRoomInfo(message);

    const actionId = this.resolveActionId(action);
    const value = this.resolveActionValue(action, actionId);

    const handledAsModal = await this.handleModalAttachmentAction(
      payload,
      action,
      message,
      threadId,
      author,
      options
    );
    if (handledAsModal) {
      return;
    }

    const event: Omit<ActionEvent, "thread" | "openModal"> & {
      adapter: WebexAdapter;
    } = {
      actionId,
      value,
      user: author,
      messageId: action.messageId,
      threadId,
      triggerId: action.id,
      adapter: this,
      raw: {
        webhook: payload,
        action,
      },
    };

    this.chat?.processAction(event, options);
  }

  private async buildActionAuthor(
    personId?: string,
    personEmail?: string
  ): Promise<{
    userId: string;
    userName: string;
    fullName: string;
    isBot: boolean;
    isMe: boolean;
  }> {
    if (!personId) {
      const fallback = personEmail ?? "unknown";
      return {
        userId: fallback,
        userName: fallback,
        fullName: fallback,
        isBot: false,
        isMe: false,
      };
    }

    const person = await this.getPerson(personId);
    const displayName =
      person?.displayName || person?.nickName || personEmail || personId;
    const email = person?.emails?.[0];
    const userName = email ? this.emailToUserName(email) : displayName;

    return {
      userId: personId,
      userName,
      fullName: displayName,
      isBot: person?.type === "bot",
      isMe: personId === this._botUserId,
    };
  }

  private resolveActionId(action: WebexAttachmentAction): string {
    const inputs = action.inputs ?? {};
    const actionId =
      inputs.actionId ||
      inputs._actionId ||
      inputs.id ||
      inputs.action ||
      action.type;
    return actionId || "submit";
  }

  private resolveActionValue(
    action: WebexAttachmentAction,
    actionId?: string
  ): string | undefined {
    const inputs = action.inputs ?? {};
    if (typeof inputs.value === "string") {
      return inputs.value;
    }

    if (actionId && typeof inputs[actionId] === "string") {
      return inputs[actionId];
    }

    const inputEntries = Object.entries(inputs).filter(
      ([key]) =>
        key !== "actionId" &&
        key !== "_actionId" &&
        key !== "id" &&
        key !== "action" &&
        key !== "source"
    );

    if (inputEntries.length === 1 && typeof inputEntries[0]?.[1] === "string") {
      return inputEntries[0][1] as string;
    }

    if (Object.keys(inputs).length === 0) {
      return undefined;
    }
    return JSON.stringify(inputs);
  }

  private async handleModalAttachmentAction(
    payload: WebexWebhookPayload,
    action: WebexAttachmentAction,
    _message: WebexMessage,
    threadId: string,
    author: {
      userId: string;
      userName: string;
      fullName: string;
      isBot: boolean;
      isMe: boolean;
    },
    options?: WebhookOptions
  ): Promise<boolean> {
    const inputs = action.inputs ?? {};
    const descriptor = parseWebexModalAction(inputs);
    if (!descriptor) {
      return false;
    }

    const persisted = descriptor.viewId
      ? await this.getModalState(descriptor.viewId)
      : null;

    const viewId = descriptor.viewId || persisted?.viewId || "";
    const callbackId = descriptor.callbackId || persisted?.callbackId;
    const contextId = descriptor.contextId ?? persisted?.contextId;
    const privateMetadata =
      descriptor.privateMetadata ?? persisted?.privateMetadata;

    if (!callbackId) {
      this.logger.warn("Webex modal action missing callbackId", {
        actionId: inputs.actionId,
        viewId,
      });
      return true;
    }

    if (descriptor.kind === "close") {
      this.chat?.processModalClose(
        {
          adapter: this,
          callbackId,
          privateMetadata,
          raw: { webhook: payload, action },
          user: author,
          viewId,
        },
        contextId,
        options
      );

      await this.safeDeleteMessage(threadId, action.messageId);
      if (viewId) {
        await this.deleteModalState(viewId);
      }
      return true;
    }

    const values = extractWebexModalValues(inputs);

    const response = await this.chat?.processModalSubmit(
      {
        adapter: this,
        callbackId,
        privateMetadata,
        raw: { webhook: payload, action },
        user: author,
        values,
        viewId,
      },
      contextId,
      options
    );

    await this.applyModalResponse(response, threadId, action.messageId, {
      callbackId,
      contextId,
      privateMetadata,
      viewId,
    });

    return true;
  }

  private async applyModalResponse(
    response: ModalResponse | undefined,
    threadId: string,
    messageId: string,
    metadata: {
      callbackId: string;
      contextId?: string;
      privateMetadata?: string;
      viewId?: string;
    }
  ): Promise<void> {
    if (!response || response.action === "close") {
      await this.safeDeleteMessage(threadId, messageId);
      if (metadata.viewId) {
        await this.deleteModalState(metadata.viewId);
      }
      return;
    }

    if (response.action === "errors") {
      const lines = Object.entries(response.errors).map(
        ([field, error]) => `- ${field}: ${error}`
      );
      await this.postMessage(
        threadId,
        `Please fix the following fields:\n${lines.join("\n")}`
      );
      return;
    }

    if (response.action === "update") {
      // Webex accepts card edits, but its clients send no submits from an
      // edited card (fixtures/webex/edited-card-submit.json), so replace the
      // form card instead. Post first: if that fails, the old form stays.
      await this.postModalCardMessage(threadId, response.modal, {
        callbackId: response.modal.callbackId,
        contextId: metadata.contextId,
        privateMetadata: response.modal.privateMetadata ?? metadata.privateMetadata,
        viewId: metadata.viewId || randomUUID(),
      });
      await this.safeDeleteMessage(threadId, messageId);
      return;
    }

    if (response.action === "push") {
      await this.postModalCardMessage(threadId, response.modal, {
        callbackId: response.modal.callbackId,
        contextId: metadata.contextId,
        privateMetadata: response.modal.privateMetadata ?? metadata.privateMetadata,
        viewId: randomUUID(),
      });
    }
  }

  private async safeDeleteMessage(
    threadId: string,
    messageId?: string
  ): Promise<void> {
    if (!messageId) {
      return;
    }

    try {
      await this.deleteMessage(threadId, messageId);
    } catch (error) {
      this.logger.debug("Failed to delete Webex modal card message", {
        messageId,
        error,
      });
    }
  }

  private async postModalCardMessage(
    threadId: string,
    modal: ModalElement,
    metadata: {
      callbackId: string;
      contextId?: string;
      privateMetadata?: string;
      viewId: string;
    }
  ): Promise<WebexMessage> {
    const { roomId, rootMessageId } = this.decodeThreadId(threadId);
    const target = await this.resolvePostingTarget(roomId);
    const parentId =
      target.type === "room" && rootMessageId !== DM_ROOT_SENTINEL
        ? rootMessageId
        : undefined;

    const body: Record<string, unknown> = {
      markdown: modalToFallbackText(modal),
      attachments: [
        {
          contentType: "application/vnd.microsoft.card.adaptive",
          content: modalToWebexAdaptiveCard(modal, metadata),
        },
      ],
    };

    if (target.type === "room") {
      body.roomId = target.roomId;
      if (parentId) {
        body.parentId = parentId;
      }
    } else {
      body.toPersonId = target.personId;
    }

    const raw = await this.webexRequest<WebexMessage>("/messages", {
      method: "POST",
      body,
    });

    if (target.type === "dm" && raw.roomId) {
      await this.setDmRoom(target.personId, raw.roomId);
    }

    await this.storeModalState({
      callbackId: metadata.callbackId,
      contextId: metadata.contextId,
      privateMetadata: metadata.privateMetadata,
      threadId,
      viewId: metadata.viewId,
    });

    return raw;
  }

  private async resolveModalThreadId(contextId?: string): Promise<string | null> {
    if (!contextId || !this.chat) {
      return null;
    }

    const context = await this.chat.getState().get<{
      channel?: { id?: string };
      thread?: { id?: string };
    }>(`modal-context:${this.name}:${contextId}`);

    if (context?.thread?.id) {
      return context.thread.id;
    }

    const channelId = context?.channel?.id;
    if (!channelId) {
      return null;
    }

    try {
      const roomId = this.decodeChannelId(channelId);
      return this.encodeThreadId({
        roomId,
        rootMessageId: DM_ROOT_SENTINEL,
      });
    } catch {
      return null;
    }
  }

  private modalStateKey(viewId: string): string {
    return `${WEBEX_MODAL_STATE_KEY_PREFIX}${viewId}`;
  }

  private async storeModalState(state: WebexModalState): Promise<void> {
    if (!this.chat) {
      return;
    }

    await this.chat
      .getState()
      .set(this.modalStateKey(state.viewId), state, WEBEX_MODAL_STATE_TTL_MS);
  }

  private async getModalState(viewId: string): Promise<WebexModalState | null> {
    if (!this.chat) {
      return null;
    }

    return this.chat
      .getState()
      .get<WebexModalState>(this.modalStateKey(viewId));
  }

  private async deleteModalState(viewId: string): Promise<void> {
    if (!this.chat) {
      return;
    }

    await this.chat.getState().delete(this.modalStateKey(viewId));
  }

  async postMessage(
    threadId: string,
    message: AdapterPostableMessage
  ): Promise<RawMessage<WebexMessage>> {
    const { roomId, rootMessageId } = this.decodeThreadId(threadId);
    const target = await this.resolvePostingTarget(roomId);
    const parentId =
      target.type === "room" && rootMessageId !== DM_ROOT_SENTINEL
        ? rootMessageId
        : undefined;

    const payload = await this.buildCreateMessageRequestBody(message, {
      roomId: target.type === "room" ? target.roomId : undefined,
      toPersonId: target.type === "dm" ? target.personId : undefined,
      parentId,
    });

    const raw = await this.webexRequest<WebexMessage>("/messages", {
      method: "POST",
      body: payload,
    });

    if (target.type === "dm" && raw.roomId) {
      await this.setDmRoom(target.personId, raw.roomId);
    }

    return {
      id: raw.id,
      threadId,
      raw,
    };
  }

  async postChannelMessage(
    channelId: string,
    message: AdapterPostableMessage
  ): Promise<RawMessage<WebexMessage>> {
    const roomId = this.decodeChannelId(channelId);
    const target = await this.resolvePostingTarget(roomId);

    const payload = await this.buildCreateMessageRequestBody(message, {
      roomId: target.type === "room" ? target.roomId : undefined,
      toPersonId: target.type === "dm" ? target.personId : undefined,
    });

    const raw = await this.webexRequest<WebexMessage>("/messages", {
      method: "POST",
      body: payload,
    });

    if (target.type === "dm" && raw.roomId) {
      await this.setDmRoom(target.personId, raw.roomId);
    }

    return {
      id: raw.id,
      threadId: channelId,
      raw,
    };
  }

  async editMessage(
    threadId: string,
    messageId: string,
    message: AdapterPostableMessage
  ): Promise<RawMessage<WebexMessage>> {
    const files = extractFiles(message);
    if (files.length > 0) {
      throw new ValidationError(
        "webex",
        "Editing messages with file uploads is not supported by this adapter."
      );
    }

    const card = extractCard(message);
    let markdown: string;
    let attachments: WebexMessage["attachments"];

    if (card) {
      markdown = cardToFallbackText(card);
      attachments = [
        {
          contentType: "application/vnd.microsoft.card.adaptive",
          content: cardToWebexAdaptiveCard(card),
        },
      ];
    } else {
      markdown = this.convertEmojiPlaceholders(
        this.formatConverter.renderPostable(message)
      );
      attachments = undefined;
    }

    // Webex requires roomId on edits; DM thread IDs only carry the person ID.
    const roomId = await this.resolveRoomId(this.roomIdFromThreadOrChannelId(threadId));
    if (!roomId) {
      throw new ValidationError(
        "webex",
        "Cannot edit this direct message: its Webex room ID is not known yet. Post or receive a message in the DM first."
      );
    }

    let raw: WebexMessage;
    try {
      raw = await this.webexRequest<WebexMessage>(
        `/messages/${encodeURIComponent(messageId)}`,
        {
          method: "PUT",
          body: {
            roomId,
            markdown,
            attachments,
          },
        }
      );
    } catch (error) {
      throw editRejection(messageId, error);
    }

    return {
      id: raw.id,
      threadId,
      raw,
    };
  }

  /** Room ID from a thread ID or, for channel-level posts, a channel ID. */
  private roomIdFromThreadOrChannelId(id: string): string {
    return id.split(":").length === 2
      ? this.decodeChannelId(id)
      : this.decodeThreadId(id).roomId;
  }

  async deleteMessage(_threadId: string, messageId: string): Promise<void> {
    await this.webexRequest<void>(`/messages/${encodeURIComponent(messageId)}`, {
      method: "DELETE",
    });
  }

  async addReaction(
    _threadId: string,
    _messageId: string,
    _emoji: EmojiValue | string
  ): Promise<void> {
    throw new NotImplementedError(
      "webex",
      "Webex bot tokens currently do not support message reactions in this adapter."
    );
  }

  async removeReaction(
    _threadId: string,
    _messageId: string,
    _emoji: EmojiValue | string
  ): Promise<void> {
    throw new NotImplementedError(
      "webex",
      "Webex bot tokens currently do not support message reactions in this adapter."
    );
  }

  /**
   * Streams a reply by posting the first text and editing it as more arrives.
   * Chat's built-in post+edit fallback edits every 500 ms, but Webex allows
   * only 10 edits per message, so a reply streaming for more than about five
   * seconds would end truncated with a ValidationError. Here interim edits
   * come at a doubling interval and stop after STREAM_INTERIM_EDITS, which
   * always leaves an edit for the final text.
   */
  async stream(
    threadId: string,
    textStream: AsyncIterable<WebexStreamChunk>,
    options?: WebexStreamOptions
  ): Promise<RawMessage<WebexMessage>> {
    let text = "";
    let sent: RawMessage<WebexMessage> | undefined;
    let shown = "";
    let interimEdits = 0;
    let intervalMs = Math.max(
      options?.updateIntervalMs ?? DEFAULT_STREAM_INTERVAL_MS,
      1
    );
    let lastUpdateAt = 0;

    for await (const chunk of untilAborted(textStream, options?.signal)) {
      text +=
        typeof chunk === "string"
          ? chunk
          : chunk.type === "markdown_text"
            ? (chunk.text ?? "")
            : "";
      if (!text.trim()) {
        continue;
      }
      if (!sent) {
        sent = await this.postMessage(threadId, { markdown: text });
        shown = text;
        lastUpdateAt = Date.now();
        continue;
      }
      if (
        interimEdits < STREAM_INTERIM_EDITS &&
        text !== shown &&
        Date.now() - lastUpdateAt >= intervalMs
      ) {
        interimEdits++;
        intervalMs *= 2;
        lastUpdateAt = Date.now();
        try {
          await this.editMessage(sent.threadId || threadId, sent.id, {
            markdown: text,
          });
          shown = text;
        } catch (error) {
          // Like Chat's fallback: a failed interim edit only delays the update.
          this.logger.warn("Webex stream edit failed", { error });
        }
      }
    }

    if (!sent) {
      // Nothing to show: Webex rejects empty messages. Like the Teams adapter,
      // return a message without an id rather than posting a blank one.
      return { id: "", threadId, raw: { id: "", roomId: "" } as WebexMessage };
    }
    if (text !== shown) {
      return this.editMessage(sent.threadId || threadId, sent.id, {
        markdown: text,
      });
    }
    return sent;
  }

  async startTyping(_threadId: string, _status?: string): Promise<void> {
    // Webex Messaging API does not provide a typing indicator endpoint.
  }

  async fetchMessage(
    threadId: string,
    messageId: string
  ): Promise<ChatMessage<WebexMessage> | null> {
    try {
      const message = await this.webexRequest<WebexMessage>(
        `/messages/${encodeURIComponent(messageId)}`,
        { method: "GET" }
      );
      const { roomId } = this.decodeThreadId(threadId);
      if (message.roomType) {
        this.roomTypeCache.set(message.roomId, message.roomType);
      }
      const root = this.getRootMessageId(message);
      const derivedThreadId = this.encodeThreadId({
        roomId,
        rootMessageId: root,
      });
      await this.loadAuthors([message]);
      return this.parseWebexMessage(message, derivedThreadId);
    } catch (error) {
      if (error instanceof ResourceNotFoundError) {
        return null;
      }
      throw error;
    }
  }

  async fetchMessages(
    threadId: string,
    options: FetchOptions = {}
  ): Promise<FetchResult<WebexMessage>> {
    const { roomId, rootMessageId } = this.decodeThreadId(threadId);
    const resolvedRoomId = await this.resolveRoomId(roomId);
    if (!resolvedRoomId) {
      return { messages: [] };
    }

    const matchMessage = (message: WebexMessage): boolean => {
      if (rootMessageId === DM_ROOT_SENTINEL) {
        return true;
      }
      const root = message.parentId || message.id;
      return root === rootMessageId;
    };

    if (options.direction === "forward") {
      return this.fetchMessagesForward(
        resolvedRoomId,
        threadId,
        matchMessage,
        options
      );
    }

    return this.fetchMessagesBackward(
      resolvedRoomId,
      threadId,
      matchMessage,
      options
    );
  }

  async fetchChannelMessages(
    channelId: string,
    options: FetchOptions = {}
  ): Promise<FetchResult<WebexMessage>> {
    const roomId = this.decodeChannelId(channelId);
    const resolvedRoomId = await this.resolveRoomId(roomId);
    if (!resolvedRoomId) {
      return { messages: [] };
    }

    const matcher = (message: WebexMessage): boolean => !message.parentId;

    if (options.direction === "forward") {
      return this.fetchMessagesForward(
        resolvedRoomId,
        channelId,
        matcher,
        options
      );
    }

    return this.fetchMessagesBackward(
      resolvedRoomId,
      channelId,
      matcher,
      options
    );
  }

  private async fetchMessagesBackward(
    roomId: string,
    threadId: string,
    matcher: (message: WebexMessage) => boolean,
    options: FetchOptions
  ): Promise<FetchResult<WebexMessage>> {
    const limit = options.limit || 50;
    const pageSize = Math.min(MAX_WEBEX_PAGE_SIZE, Math.max(limit * 3, 50));
    const matched: WebexMessage[] = [];
    let cursor = options.cursor;
    const seenCursors = new Set<string>();

    while (matched.length < limit) {
      const items = await this.listRoomMessagesPage(roomId, pageSize, cursor);
      if (items.length === 0) {
        break;
      }

      for (const item of items) {
        if (matcher(item)) {
          matched.push(item);
          if (matched.length >= limit) {
            break;
          }
        }
      }

      if (items.length < pageSize) {
        break;
      }

      const oldest = items.at(-1);
      if (!oldest?.id) {
        break;
      }

      const nextCursor = oldest.id;
      if (cursor === nextCursor || seenCursors.has(nextCursor)) {
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    const selected = matched.slice(0, limit);
    const chronological = [...selected].reverse();
    await this.loadAuthors(chronological);
    const messages = chronological.map((message) =>
      this.parseWebexMessage(message, threadId)
    );

    return {
      messages,
      nextCursor: matched.length >= limit ? selected.at(-1)?.id : undefined,
    };
  }

  private async fetchMessagesForward(
    roomId: string,
    threadId: string,
    matcher: (message: WebexMessage) => boolean,
    options: FetchOptions
  ): Promise<FetchResult<WebexMessage>> {
    const limit = options.limit || 50;
    const all = await this.collectMatchedMessages(roomId, matcher);
    const chronological = [...all].reverse();

    let startIndex = 0;
    if (options.cursor) {
      const cursorIndex = chronological.findIndex(
        (message) => message.id === options.cursor
      );
      if (cursorIndex >= 0) {
        startIndex = cursorIndex + 1;
      }
    }

    const selected = chronological.slice(startIndex, startIndex + limit);
    await this.loadAuthors(selected);
    const messages = selected.map((message) =>
      this.parseWebexMessage(message, threadId)
    );

    return {
      messages,
      nextCursor:
        startIndex + limit < chronological.length ? selected.at(-1)?.id : undefined,
    };
  }

  private async collectMatchedMessages(
    roomId: string,
    matcher: (message: WebexMessage) => boolean
  ): Promise<WebexMessage[]> {
    const collected: WebexMessage[] = [];
    let cursor: string | undefined;
    const seenCursors = new Set<string>();

    while (true) {
      const items = await this.listRoomMessagesPage(roomId, MAX_WEBEX_PAGE_SIZE, cursor);
      if (items.length === 0) {
        break;
      }

      for (const item of items) {
        if (matcher(item)) {
          collected.push(item);
        }
      }

      if (items.length < MAX_WEBEX_PAGE_SIZE) {
        break;
      }

      const oldest = items.at(-1);
      if (!oldest?.id) {
        break;
      }

      const nextCursor = oldest.id;
      if (cursor === nextCursor || seenCursors.has(nextCursor)) {
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    return collected;
  }

  async listThreads(
    channelId: string,
    options: ListThreadsOptions = {}
  ): Promise<ListThreadsResult<WebexMessage>> {
    const roomId = this.decodeChannelId(channelId);
    const resolvedRoomId = await this.resolveRoomId(roomId);
    if (!resolvedRoomId) {
      return { threads: [] };
    }

    const limit = options.limit || 50;
    const recent = await this.collectMatchedMessages(
      resolvedRoomId,
      () => true
    );

    const isDirect =
      roomId.startsWith(DM_ROOM_PREFIX) ||
      this.isDirectRoom({ roomId: resolvedRoomId, roomType: recent[0]?.roomType });
    if (isDirect) {
      return this.listDmThread(roomId, resolvedRoomId, recent, options);
    }

    const roots = new Map<string, WebexMessage>();
    const replyCount = new Map<string, number>();
    const lastActivity = new Map<string, Date>();

    for (const message of recent) {
      const rootId = message.parentId || message.id;
      const created = this.parseCreatedAt(message.created);
      const existingDate = lastActivity.get(rootId);
      if (!existingDate || created > existingDate) {
        lastActivity.set(rootId, created);
      }

      if (message.parentId) {
        replyCount.set(rootId, (replyCount.get(rootId) || 0) + 1);
      } else {
        roots.set(message.id, message);
      }
    }

    const sortedRoots = [...roots.values()].sort((a, b) => {
      const aDate = lastActivity.get(a.id) || this.parseCreatedAt(a.created);
      const bDate = lastActivity.get(b.id) || this.parseCreatedAt(b.created);
      return bDate.getTime() - aDate.getTime();
    });

    let startIndex = 0;
    if (options.cursor) {
      const cursorIndex = sortedRoots.findIndex(
        (message) => message.id === options.cursor
      );
      if (cursorIndex >= 0) {
        startIndex = cursorIndex + 1;
      }
    }

    const selected = sortedRoots.slice(startIndex, startIndex + limit);
    await this.loadAuthors(selected);

    const threads: ThreadSummary<WebexMessage>[] = selected.map((root) => {
      const threadId = this.encodeThreadId({
        roomId: resolvedRoomId,
        rootMessageId: root.id,
      });
      return {
        id: threadId,
        rootMessage: this.parseWebexMessage(root, threadId),
        replyCount: replyCount.get(root.id),
        lastReplyAt: replyCount.get(root.id)
          ? lastActivity.get(root.id)
          : undefined,
      };
    });

    return {
      threads,
      nextCursor:
        startIndex + limit < sortedRoots.length ? selected.at(-1)?.id : undefined,
    };
  }

  /**
   * A DM has no Webex threads: the whole conversation is the one thread that
   * openDM() names, rooted at its oldest message. Listed by a room-based
   * channel ID, the person comes from the messages, or from the room's
   * memberships when only the bot has written.
   */
  private async listDmThread(
    roomId: string,
    resolvedRoomId: string,
    newestFirst: WebexMessage[],
    options: ListThreadsOptions
  ): Promise<ListThreadsResult<WebexMessage>> {
    const oldest = newestFirst.at(-1);
    if (!oldest || options.cursor) {
      return { threads: [] };
    }

    const personId = roomId.startsWith(DM_ROOM_PREFIX)
      ? roomId.slice(DM_ROOM_PREFIX.length)
      : newestFirst.map((message) => this.otherPerson(message.personId)).find(Boolean) ??
        (await this.dmPersonForRoom(resolvedRoomId));
    if (personId) {
      // The returned dm: thread needs the room for history and edits.
      await this.setDmRoom(personId, resolvedRoomId);
    }
    const threadId = personId
      ? this.dmThreadId(personId)
      : this.encodeThreadId({ roomId: resolvedRoomId, rootMessageId: DM_ROOT_SENTINEL });

    await this.loadAuthors([oldest]);
    const replies = newestFirst.length - 1;
    return {
      threads: [
        {
          id: threadId,
          rootMessage: this.parseWebexMessage(oldest, threadId),
          replyCount: replies,
          lastReplyAt: replies
            ? this.parseCreatedAt(newestFirst[0]?.created)
            : undefined,
        },
      ],
    };
  }

  async fetchThread(threadId: string): Promise<ThreadInfo> {
    const { roomId, rootMessageId } = this.decodeThreadId(threadId);
    const resolvedRoomId = await this.resolveRoomId(roomId);

    let room: WebexRoom | undefined;
    if (resolvedRoomId) {
      room = await this.webexRequest<WebexRoom>(
        `/rooms/${encodeURIComponent(resolvedRoomId)}`,
        {
          method: "GET",
        }
      );
      await this.rememberRoom(resolvedRoomId, room);
    }

    let rootMessage: WebexMessage | undefined;
    if (
      resolvedRoomId &&
      rootMessageId &&
      rootMessageId !== DM_ROOT_SENTINEL
    ) {
      const fetchedRoot = await this.getMessage(rootMessageId);
      if (fetchedRoot) {
        rootMessage = fetchedRoot;
      }
    }

    return {
      id: threadId,
      channelId: this.encodeChannelId(roomId),
      channelName: room?.title,
      isDM: room?.type === "direct" || roomId.startsWith(DM_ROOM_PREFIX),
      metadata: {
        roomId: resolvedRoomId || roomId,
        rootMessageId,
        roomType: room?.type,
        roomTitle: room?.title,
        rootMessage,
      },
    };
  }

  async fetchChannelInfo(channelId: string): Promise<ChannelInfo> {
    const roomId = this.decodeChannelId(channelId);
    const resolvedRoomId = await this.resolveRoomId(roomId);

    if (!resolvedRoomId) {
      return {
        id: channelId,
        isDM: roomId.startsWith(DM_ROOM_PREFIX),
        metadata: {
          roomId,
        },
      };
    }

    const room = await this.webexRequest<WebexRoom>(
      `/rooms/${encodeURIComponent(resolvedRoomId)}`,
      {
        method: "GET",
      }
    );

    await this.rememberRoom(resolvedRoomId, room);

    return {
      id: channelId,
      name: room.title,
      isDM: room.type === "direct",
      metadata: {
        roomId: room.id,
        type: room.type,
        isLocked: room.isLocked,
        isPublic: room.isPublic,
        lastActivity: room.lastActivity,
      },
    };
  }

  async openDM(userId: string): Promise<string> {
    return this.dmThreadId(userId);
  }

  async openModal(
    _triggerId: string,
    modal: ModalElement,
    contextId?: string
  ): Promise<{ viewId: string }> {
    const threadId = await this.resolveModalThreadId(contextId);
    if (!threadId) {
      throw new ValidationError(
        "webex",
        "Could not resolve modal context for Webex action."
      );
    }

    const viewId = randomUUID();
    await this.postModalCardMessage(threadId, modal, {
      callbackId: modal.callbackId,
      contextId,
      privateMetadata: modal.privateMetadata,
      viewId,
    });

    return { viewId };
  }

  encodeThreadId(platformData: WebexThreadId): string {
    const encodedRoomId = Buffer.from(platformData.roomId, "utf8").toString(
      "base64url"
    );
    const encodedRoot = Buffer.from(
      platformData.rootMessageId,
      "utf8"
    ).toString("base64url");
    return `${WEBEX_PREFIX}:${encodedRoomId}:${encodedRoot}`;
  }

  decodeThreadId(threadId: string): WebexThreadId {
    const parts = threadId.split(":");
    if (parts.length !== 3 || parts[0] !== WEBEX_PREFIX) {
      throw new ValidationError("webex", `Invalid Webex thread ID: ${threadId}`);
    }

    try {
      return {
        roomId: Buffer.from(parts[1], "base64url").toString("utf8"),
        rootMessageId: Buffer.from(parts[2], "base64url").toString("utf8"),
      };
    } catch {
      throw new ValidationError(
        "webex",
        `Invalid base64 payload in Webex thread ID: ${threadId}`
      );
    }
  }

  channelIdFromThreadId(threadId: string): string {
    const { roomId } = this.decodeThreadId(threadId);
    return this.encodeChannelId(roomId);
  }

  isDM(threadId: string): boolean {
    const { roomId } = this.decodeThreadId(threadId);
    if (roomId.startsWith(DM_ROOM_PREFIX)) {
      return true;
    }
    return this.roomTypeCache.get(roomId) === "direct";
  }

  /**
   * Who can see a thread's conversation, from what the adapter already knows
   * (Chat asks synchronously when it builds a thread). Like Slack's adapter,
   * "external" comes first: someone from another organization than the bot's
   * has posted there. DMs are "private"; a public space (discoverable by its
   * whole organization) is "workspace", any other group space "private". A
   * room the adapter hasn't looked up is "unknown"; incoming webhooks look the
   * room up before they reach handlers.
   */
  getChannelVisibility(threadId: string): WebexChannelVisibility {
    const { roomId } = this.decodeThreadId(threadId);
    if (roomId.startsWith(DM_ROOM_PREFIX)) {
      const personId = roomId.slice(DM_ROOM_PREFIX.length);
      const dmRoom = this.dmRoomCache.get(personId);
      const external =
        this.isFromOtherOrg(this.cachedPerson(personId)) ||
        (dmRoom !== undefined && isExternal(this.roomInfoCache.get(dmRoom)));
      return external ? "external" : "private";
    }
    const info = this.roomInfoCache.get(roomId);
    if (isExternal(info)) {
      return "external";
    }
    const type = info?.type ?? this.roomTypeCache.get(roomId);
    if (type === "direct") {
      return "private";
    }
    // A space can be made public or private at any time; trust it for a day.
    const isPublic =
      info && Date.now() - info.at < ROOM_CACHE_TTL_MS ? info.isPublic : undefined;
    if (isPublic === true) {
      return "workspace";
    }
    if (type === "group" && isPublic === false) {
      return "private";
    }
    return "unknown";
  }

  /**
   * Parses a raw Webex message synchronously. Webex messages carry no display
   * name or person type, so `author.fullName` and `author.isBot` come from the
   * adapter's person cache: authors it has not looked up yet (through webhooks,
   * history or fetchMessage) are named by email until then.
   */
  parseMessage(raw: WebexMessage): Message<WebexMessage> {
    if (raw.roomType) {
      this.roomTypeCache.set(raw.roomId, raw.roomType);
    }
    return this.parseWebexMessage(raw, this.threadIdForMessageSync(raw));
  }

  renderFormatted(content: FormattedContent): string {
    return this.formatConverter.fromAst(content);
  }

  private parseWebexMessage(
    raw: WebexMessage,
    threadId: string
  ): Message<WebexMessage> {
    const text = raw.markdown || raw.text || "";
    // Webex message objects carry no display name or person type; both come
    // from the person cache, which the adapter's own fetch paths fill through
    // loadAuthors() before parsing (see parseMessage for the public path).
    const person = raw.personId ? this.cachedPerson(raw.personId) : undefined;
    const displayName =
      raw.personDisplayName || person?.displayName || person?.nickName;
    const fullName =
      displayName || raw.personEmail || raw.personId || "unknown";
    const userName = raw.personEmail
      ? this.emailToUserName(raw.personEmail)
      : displayName || raw.personId || "unknown";
    const isMe = Boolean(raw.personId) && raw.personId === this._botUserId;

    const attachments: Attachment[] = (raw.files || []).map((url) =>
      this.createFileAttachment(url)
    );

    return new Message<WebexMessage>({
      id: raw.id,
      threadId,
      text,
      formatted: this.formatConverter.toAst(text),
      raw,
      author: {
        userId: raw.personId || "unknown",
        userName,
        fullName,
        isBot: raw.personType === "bot" || person?.type === "bot" || isMe,
        isMe,
      },
      metadata: {
        dateSent: this.parseCreatedAt(raw.created),
        edited: false,
      },
      attachments,
      isMention: this.isMessageMention(raw, text),
    });
  }

  /**
   * The thread ID for a message. DMs always get the person-based ID that
   * openDM() returns (`dm:<personId>`), whichever side wrote the message, so
   * one 1:1 conversation has one thread ID. `counterpartId` is the person on
   * the other side of the bot (the sender of an incoming message, the person
   * who pressed a card button); it also teaches the adapter the DM's room.
   * Group-space messages are threaded by root.
   */
  private async threadIdForMessage(
    message: WebexMessage,
    counterpartId: string | undefined
  ): Promise<string> {
    if (this.isDirectRoom(message)) {
      const personId =
        this.otherPerson(counterpartId) ?? this.dmPersonCache.get(message.roomId);
      if (personId) {
        await this.setDmRoom(personId, message.roomId);
        return this.dmThreadId(personId);
      }
    }
    return this.threadIdForMessageSync(message);
  }

  /**
   * Like threadIdForMessage, from what the adapter has cached (no state or API
   * reads). A message the bot wrote names nobody else, so on an instance that
   * hasn't seen this DM yet it falls back to the room-based ID, which still
   * works for posting, editing and history.
   */
  private threadIdForMessageSync(message: WebexMessage): string {
    if (this.isDirectRoom(message)) {
      const personId =
        this.otherPerson(message.personId) ?? this.dmPersonCache.get(message.roomId);
      if (personId) {
        return this.dmThreadId(personId);
      }
    }
    return this.encodeThreadId({
      roomId: message.roomId,
      rootMessageId: this.getRootMessageId(message),
    });
  }

  private isDirectRoom(message: Pick<WebexMessage, "roomId" | "roomType">): boolean {
    return (message.roomType || this.roomTypeCache.get(message.roomId)) === "direct";
  }

  /**
   * `personId` unless it is missing or the bot itself. Until the bot knows its
   * own ID it can't tell the two apart, so it names nobody: a DM then keeps its
   * room-based thread ID instead of being filed, and its room stored, under
   * the bot's own ID.
   */
  private otherPerson(personId?: string): string | undefined {
    return personId && this._botUserId && personId !== this._botUserId
      ? personId
      : undefined;
  }

  private dmThreadId(personId: string): string {
    return this.encodeThreadId({
      roomId: `${DM_ROOM_PREFIX}${personId}`,
      rootMessageId: DM_ROOT_SENTINEL,
    });
  }

  private getRootMessageId(
    message: Pick<WebexMessage, "id" | "parentId" | "roomId" | "roomType">
  ): string {
    const roomType = message.roomType || this.roomTypeCache.get(message.roomId);
    if (roomType === "direct") {
      return DM_ROOT_SENTINEL;
    }
    return message.parentId || message.id;
  }

  private isMessageMention(raw: WebexMessage, text: string): boolean {
    if (raw.roomType === "direct") {
      return true;
    }

    if (raw.mentionedPeople?.includes("all")) {
      return true;
    }

    if (this._botUserId && raw.mentionedPeople?.includes(this._botUserId)) {
      return true;
    }

    if (!this._userName) {
      return false;
    }

    const mentionPattern = new RegExp(`@${this.escapeRegex(this._userName)}\\b`, "i");
    return mentionPattern.test(text);
  }

  private isMessageFromSelf(message: WebexMessage): boolean {
    return !!(this._botUserId && message.personId === this._botUserId);
  }

  private encodeChannelId(roomId: string): string {
    return `${WEBEX_PREFIX}:${Buffer.from(roomId, "utf8").toString("base64url")}`;
  }

  private decodeChannelId(channelId: string): string {
    const parts = channelId.split(":");
    if (parts.length !== 2 || parts[0] !== WEBEX_PREFIX) {
      throw new ValidationError(
        "webex",
        `Invalid Webex channel ID: ${channelId}`
      );
    }
    try {
      return Buffer.from(parts[1], "base64url").toString("utf8");
    } catch {
      throw new ValidationError(
        "webex",
        `Invalid base64 payload in Webex channel ID: ${channelId}`
      );
    }
  }

  private async resolvePostingTarget(roomId: string): Promise<
    | { type: "room"; roomId: string }
    | { type: "dm"; personId: string; roomId?: string }
  > {
    if (!roomId.startsWith(DM_ROOM_PREFIX)) {
      return { type: "room", roomId };
    }

    const personId = roomId.slice(DM_ROOM_PREFIX.length);
    // Posting goes by toPersonId, so it never needs to ask Webex for the room.
    const mappedRoomId = await this.getDmRoom(personId, { askWebex: false });
    return { type: "dm", personId, roomId: mappedRoomId ?? undefined };
  }

  private async resolveRoomId(roomId: string): Promise<string | null> {
    if (!roomId.startsWith(DM_ROOM_PREFIX)) {
      return roomId;
    }
    const personId = roomId.slice(DM_ROOM_PREFIX.length);
    return this.getDmRoom(personId);
  }

  /**
   * Remembers a person's DM room. The mapping comes from Webex, so it is cached
   * here even if Chat state is unavailable. It is persisted for other instances
   * when new, when the room changed, or once a day to keep its TTL fresh for an
   * active DM. A failed write is logged and retried next time: it must not
   * drop the message being handled.
   */
  private async setDmRoom(personId: string, roomId: string): Promise<void> {
    this.dmRoomCache.set(personId, roomId);
    this.dmPersonCache.set(roomId, personId);
    this.roomTypeCache.set(roomId, "direct");
    if (!this.chat) {
      return;
    }

    const persisted = this.dmRoomPersisted.get(personId);
    const now = Date.now();
    if (
      persisted?.roomId === roomId &&
      now - persisted.at < DM_MAPPING_REFRESH_MS
    ) {
      return;
    }

    try {
      await this.chat
        .getState()
        .set(dmRoomKey(personId), roomId, DM_MAPPING_TTL_MS);
      this.dmRoomPersisted.set(personId, { roomId, at: now });
    } catch (error) {
      this.logger.warn("Could not store Webex DM room in Chat state", {
        personId,
        error,
      });
    }
  }

  /**
   * A person's DM room: from this instance's cache, then Chat state, then
   * (unless `askWebex` is false) Webex itself, which knows it even when the
   * state entry expired or was never written. Null when there is no DM yet.
   */
  private async getDmRoom(
    personId: string,
    { askWebex = true }: { askWebex?: boolean } = {}
  ): Promise<string | null> {
    const cached = this.dmRoomCache.get(personId);
    if (cached) {
      return cached;
    }

    const fromState = this.chat
      ? await this.chat.getState().get<string>(dmRoomKey(personId))
      : null;
    if (fromState) {
      this.dmRoomCache.set(personId, fromState);
      this.dmPersonCache.set(fromState, personId);
      this.roomTypeCache.set(fromState, "direct");
      return fromState;
    }

    if (!askWebex) {
      return null;
    }
    const fromWebex = await this.lookUpDmRoom(personId);
    if (fromWebex) {
      await this.setDmRoom(personId, fromWebex);
    }
    return fromWebex;
  }

  /** Asks Webex for the bot's 1:1 room with a person; null if they have none. */
  private async lookUpDmRoom(personId: string): Promise<string | null> {
    try {
      const response = await this.webexRequest<WebexListMessagesResponse>(
        `/messages/direct?personId=${encodeURIComponent(personId)}&max=1`,
        { method: "GET" }
      );
      return response.items?.[0]?.roomId ?? null;
    } catch (error) {
      // Webex answers 404 "Failed to get one on one conversation" without a DM.
      if (error instanceof ResourceNotFoundError) {
        return null;
      }
      throw error;
    }
  }

  /**
   * The person in a DM room, from the cache or else the room's memberships:
   * the member who isn't the bot. For a DM where only the bot has written,
   * no message names that person. A failed lookup is logged and yields
   * undefined, so the caller falls back to the room-based thread ID.
   */
  private async dmPersonForRoom(roomId: string): Promise<string | undefined> {
    const cached = this.dmPersonCache.get(roomId);
    if (cached || !this._botUserId) {
      return cached;
    }
    try {
      const memberships = await this.webexRequest<{
        items?: Array<{ personId?: string }>;
      }>(`/memberships?roomId=${encodeURIComponent(roomId)}`, { method: "GET" });
      return memberships.items
        ?.map((membership) => this.otherPerson(membership.personId))
        .find(Boolean);
    } catch (error) {
      this.logger.warn("Could not look up the person in a Webex DM room", {
        roomId,
        error,
      });
      return undefined;
    }
  }

  private async listRoomMessagesPage(
    roomId: string,
    max: number,
    beforeMessage?: string
  ): Promise<WebexMessage[]> {
    const useMentionFilter = this.roomTypeCache.get(roomId) === "group";

    try {
      const response = await this.listRoomMessagesRequest({
        roomId,
        max,
        beforeMessage,
        mentionedOnly: useMentionFilter,
      });
      return response.items || [];
    } catch (error) {
      // Bots need mentionedPeople=me in group spaces; retry with that filter
      // when a generic fetch is rejected.
      if (error instanceof PermissionError && !useMentionFilter) {
        const response = await this.listRoomMessagesRequest({
          roomId,
          max,
          beforeMessage,
          mentionedOnly: true,
        });
        this.roomTypeCache.set(roomId, "group");
        return response.items || [];
      }
      throw error;
    }
  }

  private async listRoomMessagesRequest(input: {
    roomId: string;
    max: number;
    beforeMessage?: string;
    mentionedOnly?: boolean;
  }): Promise<WebexListMessagesResponse> {
    const query = new URLSearchParams();
    query.set("roomId", input.roomId);
    query.set(
      "max",
      String(Math.min(Math.max(input.max, 1), MAX_WEBEX_PAGE_SIZE))
    );

    if (input.beforeMessage) {
      query.set("beforeMessage", input.beforeMessage);
    }

    if (input.mentionedOnly) {
      query.set("mentionedPeople", "me");
    }

    return this.webexRequest<WebexListMessagesResponse>(
      `/messages?${query.toString()}`,
      { method: "GET" }
    );
  }

  private async getMessage(messageId: string): Promise<WebexMessage | null> {
    try {
      return await this.webexRequest<WebexMessage>(
        `/messages/${encodeURIComponent(messageId)}`,
        { method: "GET" }
      );
    } catch (error) {
      if (error instanceof ResourceNotFoundError) {
        return null;
      }
      throw error;
    }
  }

  /** Caches a fetched room's type and visibility, in memory and in Chat state. */
  private async rememberRoom(roomId: string, room: WebexRoom): Promise<void> {
    if (room.type) {
      this.roomTypeCache.set(roomId, room.type);
    }
    const info: WebexRoomInfo = {
      type: room.type,
      isPublic: room.isPublic,
      externalUntil: laterOf(
        this.roomInfoCache.get(roomId)?.externalUntil,
        await this.readRoomExternal(roomId)
      ),
    };
    this.cacheRoomInfo(roomId, info);
    await this.storeRoomInfo(roomId, info);
  }

  /** Until when Chat state says the room is external, if it does. */
  private async readRoomExternal(roomId: string): Promise<number | undefined> {
    try {
      const until = await this.chat?.getState().get<number>(roomExternalKey(roomId));
      return typeof until === "number" ? until : undefined;
    } catch (error) {
      this.logger.debug("Could not read Webex room from Chat state", { roomId, error });
      return undefined;
    }
  }

  /** Caches room info in memory, dropping the oldest beyond ROOM_CACHE_MAX. */
  private cacheRoomInfo(roomId: string, info: WebexRoomInfo, at = Date.now()): void {
    this.roomInfoCache.delete(roomId);
    this.roomInfoCache.set(roomId, { ...info, at });
    for (const oldest of this.roomInfoCache.keys()) {
      if (this.roomInfoCache.size <= ROOM_CACHE_MAX) {
        break;
      }
      this.roomInfoCache.delete(oldest);
    }
  }

  private async storeRoomInfo(roomId: string, info: WebexRoomInfo): Promise<void> {
    try {
      const { type, isPublic } = info;
      await this.chat
        ?.getState()
        .set(roomInfoKey(roomId), { type, isPublic }, ROOM_CACHE_TTL_MS);
    } catch (error) {
      this.logger.debug("Could not store Webex room in Chat state", { roomId, error });
    }
  }

  /**
   * Makes sure the room's visibility is known before a webhook reaches Chat,
   * so handlers see a real `thread.channelVisibility`: from memory, then Chat
   * state, then `GET /rooms/{id}`. DMs need no lookup. A failure only logs;
   * the event is still dispatched.
   */
  private async ensureRoomInfo(
    message: Pick<WebexMessage, "roomId" | "roomType">
  ): Promise<void> {
    const { roomId } = message;
    if (message.roomType === "direct") {
      return;
    }
    const cached = this.roomInfoCache.get(roomId);
    if (cached && cached.isPublic !== undefined && Date.now() - cached.at < ROOM_CACHE_TTL_MS) {
      return;
    }
    try {
      const stored = await this.chat?.getState().get<WebexRoomInfo>(roomInfoKey(roomId));
      if (stored && (stored.isPublic !== undefined || stored.type === "direct")) {
        const info: WebexRoomInfo = {
          type: stored.type,
          isPublic: stored.isPublic,
          externalUntil: laterOf(cached?.externalUntil, await this.readRoomExternal(roomId)),
        };
        this.cacheRoomInfo(roomId, info);
        if (info.type) {
          this.roomTypeCache.set(roomId, info.type);
        }
        return;
      }
    } catch (error) {
      this.logger.debug("Could not read Webex room from Chat state", { roomId, error });
    }
    try {
      const room = await this.webexRequest<WebexRoom>(
        `/rooms/${encodeURIComponent(roomId)}`,
        { method: "GET" }
      );
      await this.rememberRoom(roomId, room);
    } catch (error) {
      this.logger.warn("Could not fetch Webex room visibility", { roomId, error });
    }
  }

  private isFromOtherOrg(person: WebexPerson | undefined): boolean {
    return Boolean(
      person?.orgId && this.botOrgId && person.orgId !== this.botOrgId
    );
  }

  /**
   * Marks a room external once one of these (already looked-up) people is
   * from another organization than the bot's. When the bot's ID was
   * configured, its organization is looked up the first time it matters.
   */
  private async noteAuthorOrgs(roomId: string, personIds: Iterable<string>): Promise<void> {
    const people = [...personIds]
      .map((personId) => this.cachedPerson(personId))
      .filter((person): person is WebexPerson => Boolean(person?.orgId));
    // Refresh the mark at most once a day, like the DM mapping.
    const markedUntil = this.roomInfoCache.get(roomId)?.externalUntil ?? 0;
    if (people.length === 0 || markedUntil - Date.now() > ROOM_EXTERNAL_TTL_MS - DM_MAPPING_REFRESH_MS) {
      return;
    }
    if (!this.botOrgId && this._botUserId) {
      this.botOrgId = (await this.getPerson(this._botUserId))?.orgId;
    }
    if (!people.some((person) => this.isFromOtherOrg(person))) {
      return;
    }
    const current = this.roomInfoCache.get(roomId);
    // Keep the room's lookup time, so marking it external doesn't make a
    // day-old isPublic look fresh.
    this.cacheRoomInfo(
      roomId,
      {
        type: current?.type ?? this.roomTypeCache.get(roomId),
        isPublic: current?.isPublic,
        externalUntil: Date.now() + ROOM_EXTERNAL_TTL_MS,
      },
      current?.at ?? 0
    );
    try {
      await this.chat
        ?.getState()
        .set(roomExternalKey(roomId), Date.now() + ROOM_EXTERNAL_TTL_MS, ROOM_EXTERNAL_TTL_MS);
    } catch (error) {
      this.logger.debug("Could not store Webex room in Chat state", { roomId, error });
    }
  }

  /** Caches the authors of `messages` so parseWebexMessage can name them. */
  private async loadAuthors(messages: WebexMessage[]): Promise<void> {
    const personIds = new Set<string>();
    for (const message of messages) {
      // Also authors with a display name: their orgId marks external rooms.
      if (message.personId) {
        personIds.add(message.personId);
      }
    }
    // A few at a time: each is a /people request, and history pages can have
    // many authors. Failures fall back to the email and are retried next time.
    const pending = [...personIds];
    for (let index = 0; index < pending.length; index += AUTHOR_LOOKUP_BATCH) {
      await Promise.all(
        pending
          .slice(index, index + AUTHOR_LOOKUP_BATCH)
          .map((personId) => this.getPerson(personId))
      );
    }

    const authorsByRoom = new Map<string, Set<string>>();
    for (const message of messages) {
      if (message.personId && message.personId !== this._botUserId) {
        const authors = authorsByRoom.get(message.roomId) ?? new Set<string>();
        authors.add(message.personId);
        authorsByRoom.set(message.roomId, authors);
      }
    }
    for (const [roomId, authors] of authorsByRoom) {
      await this.noteAuthorOrgs(roomId, authors);
    }
  }

  /**
   * A person from this instance's cache, then Chat state, then `GET /people`.
   * Like Slack's and Google Chat's user caches, lookups are shared through
   * Chat state for PERSON_CACHE_TTL_MS, so new instances (serverless cold
   * starts) don't ask Webex again. Failures yield undefined and are retried
   * next time.
   */
  private async getPerson(personId: string): Promise<WebexPerson | undefined> {
    const cached = this.cachedPerson(personId);
    if (cached) {
      return cached;
    }

    const key = `webex:person:${personId}`;
    try {
      const stored = await this.chat
        ?.getState()
        .get<StoredWebexPerson | WebexPerson>(key);
      // Older entries hold the person itself, without a lookup time.
      const entry =
        stored && "person" in stored
          ? stored
          : stored
            ? { person: stored, fetchedAt: Date.now() }
            : undefined;
      if (entry && Date.now() - entry.fetchedAt < PERSON_CACHE_TTL_MS) {
        this.rememberPerson(entry.person, entry.fetchedAt);
        return entry.person;
      }
    } catch (error) {
      this.logger.debug("Could not read Webex person from Chat state", {
        personId,
        error,
      });
    }

    let person: WebexPerson;
    try {
      person = await this.webexRequest<WebexPerson>(
        `/people/${encodeURIComponent(personId)}`,
        { method: "GET" }
      );
    } catch (error) {
      // Like Slack's user lookup: a failure is worth a warning, an unknown
      // person isn't.
      if (error instanceof ResourceNotFoundError) {
        this.logger.debug("Webex person not found", { personId });
      } else {
        this.logger.warn("Could not fetch Webex person", { personId, error });
      }
      return undefined;
    }

    const { id, displayName, nickName, type, emails, avatar, orgId } = person;
    const kept: WebexPerson = { id, displayName, nickName, type, emails, avatar, orgId };
    const fetchedAt = Date.now();
    this.rememberPerson(kept, fetchedAt);
    try {
      const entry: StoredWebexPerson = { person: kept, fetchedAt };
      await this.chat?.getState().set(key, entry, PERSON_CACHE_TTL_MS);
    } catch (error) {
      this.logger.debug("Could not store Webex person in Chat state", {
        personId,
        error,
      });
    }
    return kept;
  }

  /** A person from this instance's cache, if looked up within PERSON_CACHE_TTL_MS. */
  private cachedPerson(personId: string): WebexPerson | undefined {
    const fetchedAt = this.personFetchedAt.get(personId) ?? 0;
    return Date.now() - fetchedAt < PERSON_CACHE_TTL_MS
      ? this.personCache.get(personId)
      : undefined;
  }

  /** Caches a person in memory, dropping the oldest beyond PERSON_CACHE_MAX. */
  private rememberPerson(person: WebexPerson, fetchedAt: number): void {
    this.personCache.delete(person.id);
    this.personCache.set(person.id, person);
    this.personFetchedAt.set(person.id, fetchedAt);
    for (const oldest of this.personCache.keys()) {
      if (this.personCache.size <= PERSON_CACHE_MAX) {
        break;
      }
      this.personCache.delete(oldest);
      this.personFetchedAt.delete(oldest);
    }
  }

  /**
   * Looks up a Webex person, or null if Webex doesn't know them or the
   * lookup failed (logged as a warning), like Slack's and Google Chat's
   * `getUser`. Note that
   * `chat.getUser()` can't route Webex person IDs to this adapter; call
   * `chat.getAdapter("webex").getUser(id)`.
   */
  async getUser(userId: string): Promise<WebexUserInfo | null> {
    const person = await this.getPerson(userId);
    if (!person) {
      return null;
    }
    const email = person.emails?.[0];
    const fullName = person.displayName || person.nickName || email || person.id;
    return {
      userId: person.id,
      userName: email ? this.emailToUserName(email) : fullName,
      fullName,
      email,
      isBot: person.type === "bot",
      avatarUrl: person.avatar,
    };
  }

  /**
   * Restores a file attachment's download after Chat rebuilt the message from
   * JSON (queue, debounce and burst concurrency strategies keep messages in
   * Chat state, which drops functions).
   */
  rehydrateAttachment(attachment: Attachment): Attachment {
    if (!attachment.url || attachment.fetchData) {
      return attachment;
    }
    const url = attachment.url;
    return { ...attachment, fetchData: () => this.downloadFile(url) };
  }

  private async buildCreateMessageRequestBody(
    message: AdapterPostableMessage,
    context: {
      parentId?: string;
      roomId?: string;
      toPersonId?: string;
    }
  ): Promise<FormData | Record<string, unknown>> {
    const files = extractFiles(message);
    const card = extractCard(message);

    if (card && files.length > 0) {
      throw new ValidationError(
        "webex",
        "Sending a card with uploaded files in the same message is not supported."
      );
    }

    // Webex currently accepts only one uploaded file per message.
    if (files.length > 1) {
      throw new ValidationError(
        "webex",
        "Webex only supports a single file upload per message."
      );
    }

    const markdown = card
      ? cardToFallbackText(card)
      : this.convertEmojiPlaceholders(this.formatConverter.renderPostable(message));

    if (files.length > 0) {
      const form = new FormData();
      if (context.roomId) {
        form.set("roomId", context.roomId);
      }
      if (context.toPersonId) {
        form.set("toPersonId", context.toPersonId);
      }
      if (context.parentId) {
        form.set("parentId", context.parentId);
      }
      form.set("markdown", markdown);

      for (const file of files) {
        const buffer = await toBuffer(file.data);
        if (!buffer) {
          throw new ValidationError("webex", "Unsupported file data type");
        }
        const mimeType = file.mimeType || "application/octet-stream";
        const blob = new Blob([Uint8Array.from(buffer)], { type: mimeType });
        form.append("files", blob, file.filename);
      }

      return form;
    }

    const payload: Record<string, unknown> = {
      markdown,
    };

    if (context.roomId) {
      payload.roomId = context.roomId;
    }
    if (context.toPersonId) {
      payload.toPersonId = context.toPersonId;
    }
    if (context.parentId) {
      payload.parentId = context.parentId;
    }

    if (card) {
      payload.attachments = [
        {
          contentType: "application/vnd.microsoft.card.adaptive",
          content: cardToWebexAdaptiveCard(card),
        },
      ];
    }

    return payload;
  }

  private createFileAttachment(url: string): Attachment {
    const fileName = this.fileNameFromUrl(url);
    const mimeType = this.guessMimeType(fileName);
    const type = this.attachmentTypeFromMime(mimeType);

    return {
      type,
      url,
      name: fileName,
      mimeType,
      fetchData: () => this.downloadFile(url),
    };
  }

  /** Downloads a Webex file; file URLs need the bot token. */
  private async downloadFile(url: string): Promise<Buffer> {
    const response = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${this.botToken}`,
      },
    });
    if (!response.ok) {
      throw new NetworkError(
        "webex",
        `Failed to fetch attachment: ${response.status}`
      );
    }
    return Buffer.from(await response.arrayBuffer());
  }

  private fileNameFromUrl(url: string): string {
    try {
      const parsed = new URL(url);
      const pathname = parsed.pathname;
      const name = pathname.split("/").at(-1);
      return name || "attachment";
    } catch {
      return "attachment";
    }
  }

  private guessMimeType(fileName: string): string | undefined {
    const extension = fileName.split(".").at(-1)?.toLowerCase();
    if (!extension) {
      return undefined;
    }

    const mimeByExtension: Record<string, string> = {
      png: "image/png",
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      gif: "image/gif",
      webp: "image/webp",
      svg: "image/svg+xml",
      mp4: "video/mp4",
      mov: "video/quicktime",
      mp3: "audio/mpeg",
      wav: "audio/wav",
      pdf: "application/pdf",
      txt: "text/plain",
      csv: "text/csv",
      json: "application/json",
    };
    return mimeByExtension[extension];
  }

  private attachmentTypeFromMime(
    mimeType: string | undefined
  ): Attachment["type"] {
    if (!mimeType) {
      return "file";
    }
    if (mimeType.startsWith("image/")) {
      return "image";
    }
    if (mimeType.startsWith("video/")) {
      return "video";
    }
    if (mimeType.startsWith("audio/")) {
      return "audio";
    }
    return "file";
  }

  private emailToUserName(email: string): string {
    return email.split("@")[0] || email;
  }

  private parseCreatedAt(created?: string): Date {
    if (!created) {
      return new Date();
    }
    const parsed = new Date(created);
    if (Number.isNaN(parsed.getTime())) {
      return new Date();
    }
    return parsed;
  }

  private convertEmojiPlaceholders(text: string): string {
    return text.replace(EMOJI_PLACEHOLDER_REGEX, (_, emojiName: string) =>
      defaultEmojiResolver.toGChat(emojiName)
    );
  }

  private escapeRegex(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  private verifyWebhookSignature(
    body: string,
    signatureHeader: string | null
  ): boolean {
    if (!this.webhookSecret) {
      return true;
    }
    if (!signatureHeader) {
      return false;
    }

    let signature = signatureHeader.trim();
    if (signature.toLowerCase().startsWith("sha1=")) {
      signature = signature.slice(5);
    }

    const expectedHex = createHmac("sha1", this.webhookSecret)
      .update(body)
      .digest("hex");
    const expectedBase64 = createHmac("sha1", this.webhookSecret)
      .update(body)
      .digest("base64");

    if (signature.length === HMAC_SHA1_HEX_LENGTH) {
      return this.constantTimeEqual(signature.toLowerCase(), expectedHex);
    }
    return this.constantTimeEqual(signature, expectedBase64);
  }

  private constantTimeEqual(value: string, expected: string): boolean {
    const valueBuffer = Buffer.from(value, "utf8");
    const expectedBuffer = Buffer.from(expected, "utf8");
    if (valueBuffer.length !== expectedBuffer.length) {
      return false;
    }
    return timingSafeEqual(valueBuffer, expectedBuffer);
  }

  private async webexRequest<T>(
    path: string,
    init: WebexRequestInit
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${this.botToken}`);

    const rawBody = init.body;
    let body: RequestInit["body"];
    if (rawBody === undefined || rawBody === null) {
      body = undefined;
    } else if (
      typeof rawBody === "string" ||
      rawBody instanceof FormData ||
      rawBody instanceof URLSearchParams ||
      rawBody instanceof Blob ||
      rawBody instanceof ArrayBuffer ||
      ArrayBuffer.isView(rawBody) ||
      rawBody instanceof ReadableStream
    ) {
      body = rawBody as RequestInit["body"];
    } else {
      headers.set("Content-Type", "application/json");
      body = JSON.stringify(rawBody);
    }

    const { body: _body, ...requestInit } = init;
    const response = await fetch(url, {
      ...requestInit,
      headers,
      body,
    });

    if (!response.ok) {
      throw await this.toWebexError(response);
    }

    if (response.status === 204) {
      return undefined as T;
    }

    const contentType = response.headers.get("content-type") || "";
    if (contentType.includes("application/json")) {
      return (await response.json()) as T;
    }

    return (await response.text()) as T;
  }

  private async toWebexError(response: Response): Promise<Error> {
    const bodyText = await response.text();
    let message = `Webex API error ${response.status}`;

    if (bodyText) {
      try {
        const parsed = JSON.parse(bodyText) as {
          message?: string;
          errors?: Array<{ description?: string }>;
        };
        message =
          parsed.message ||
          parsed.errors?.[0]?.description ||
          `${message}: ${bodyText}`;
      } catch {
        message = `${message}: ${bodyText}`;
      }
    }

    if (response.status === 401) {
      return new AuthenticationError("webex", message);
    }
    if (response.status === 403) {
      return new PermissionError("webex", "perform this operation");
    }
    if (response.status === 404) {
      return new ResourceNotFoundError("webex", "resource");
    }
    if (response.status === 429) {
      const retryAfter = Number.parseInt(
        response.headers.get("retry-after") || "",
        10
      );
      return new AdapterRateLimitError(
        "webex",
        Number.isNaN(retryAfter) ? undefined : retryAfter
      );
    }

    if (response.status === 400) {
      return new WebexBadRequestError(message);
    }

    return new NetworkError("webex", message);
  }
}

/** A Webex `400 Bad Request`; callers may turn it into a `ValidationError`. */
class WebexBadRequestError extends NetworkError {
  constructor(message: string) {
    super("webex", message);
  }
}

/** Hints for the edit rejections whose cause Webex reports (see fixtures/webex/). */
const EDIT_REJECTION_HINTS: Array<[RegExp, string]> = [
  [/max allowed number of edits/i, "Webex allows at most 10 edits per message."],
  [/unable to modify this type of message/i, "Webex can't edit messages that have files."],
];

/**
 * Turns a `400` from `PUT /messages/{id}` into a `ValidationError` that keeps
 * Webex's own reason, plus a hint when the reason is a known edit limit.
 * Other errors are returned unchanged.
 */
function editRejection(messageId: string, error: unknown): unknown {
  if (!(error instanceof WebexBadRequestError)) {
    return error;
  }
  const reason = error.message.replace(/\.$/, "");
  const hint = EDIT_REJECTION_HINTS.find(([pattern]) => pattern.test(reason))?.[1];
  return new ValidationError(
    "webex",
    `Webex rejected editing message ${messageId}: ${reason}.${hint ? ` ${hint}` : ""}`
  );
}

/**
 * Create a Webex adapter instance.
 *
 * Reads `WEBEX_BOT_TOKEN`, `WEBEX_WEBHOOK_SECRET`, `WEBEX_BASE_URL`, and
 * `WEBEX_BOT_USERNAME` from environment variables as fallbacks when the
 * corresponding config fields are not provided.
 *
 * @throws {ValidationError} When `botToken` is not provided and `WEBEX_BOT_TOKEN` is not set.
 */
export function createWebexAdapter(
  config?: Partial<
    Omit<WebexAdapterConfig, "botToken" | "logger"> & {
      botToken: string;
      logger: Logger;
    }
  >
): WebexAdapter {
  const botToken = config?.botToken ?? process.env.WEBEX_BOT_TOKEN;
  if (!botToken) {
    throw new ValidationError(
      "webex",
      "botToken is required. Set WEBEX_BOT_TOKEN or provide it in config."
    );
  }

  const resolved: WebexAdapterConfig = {
    botToken,
    webhookSecret: config?.webhookSecret ?? process.env.WEBEX_WEBHOOK_SECRET,
    baseUrl: config?.baseUrl ?? process.env.WEBEX_BASE_URL,
    userName: config?.userName ?? process.env.WEBEX_BOT_USERNAME,
    botUserId: config?.botUserId,
    mode: config?.mode,
    webSocketForwardingSecret:
      config?.webSocketForwardingSecret ??
      process.env.WEBEX_WEBSOCKET_FORWARDING_SECRET,
    devicesUrl: config?.devicesUrl,
    deviceName: config?.deviceName,
    createSocket: config?.createSocket,
    logger: config?.logger ?? new ConsoleLogger("info").child("webex"),
  };

  return new WebexAdapter(resolved);
}

export { cardToFallbackText, cardToWebexAdaptiveCard } from "./cards";
export {
  AdapterError,
  AdapterRateLimitError,
  AuthenticationError,
  NetworkError,
  PermissionError,
  ResourceNotFoundError,
  ValidationError,
} from "./shared";
export { WebexFormatConverter } from "./markdown";
export type { MercuryEvent, MercurySocket, MercurySocketFactory } from "./websocket";
export type {
  WebexAttachmentAction,
  WebexMessage,
  WebexPerson,
  WebexRoom,
  WebexThreadId,
  WebexWebhookPayload,
} from "./types";
