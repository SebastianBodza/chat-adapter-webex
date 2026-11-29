import { randomUUID } from "node:crypto";
import type { Logger } from "chat";

/**
 * Webex's websocket ("Mercury"), so a bot receives messages without a public webhook URL.
 *
 * The bot registers a device with WDM, opens the device's websocket, authorizes it with its token
 * and acks every event. Message activities on the socket are encrypted, so only their ids are
 * used: each `post` or `cardAction` activity is resolved to its REST id and handed on, and the
 * adapter fetches it from the REST API as it does for a webhook. Pings keep the connection alive;
 * a dropped connection reconnects with backoff, and a rejected device is registered again.
 *
 * The approach is the one webex-js-sdk and the webex_bot Python library use.
 */
export const DEFAULT_DEVICES_URL = "https://wdm-a.wbx2.com/wdm/api/v1/devices";
const PING_MS = 15_000;
const PONG_TIMEOUT_MS = 14_000;
const MAX_BACKOFF_MS = 30_000;

/** What the websocket reports: a new message, or a card's submit action, by REST id. */
export type MercuryEvent =
  | { resource: "messages"; id: string; roomId?: string; actorId?: string }
  | { resource: "attachmentActions"; id: string; roomId?: string; actorId?: string };

/** The parts of a WebSocket the client uses (Node 22+ and browsers have one built in). */
export interface MercurySocket {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "close" | "error" | "message", listener: (event: { data?: unknown; code?: number; reason?: string }) => void): void;
}
export type MercurySocketFactory = (url: string) => MercurySocket;

export interface MercuryOptions {
  token: string;
  logger: Logger;
  onEvent: (event: MercuryEvent) => Promise<void> | void;
  /** WDM devices endpoint (default: Webex's public one). */
  devicesUrl?: string;
  /** Device name shown in Webex's device list. */
  deviceName?: string;
  /** The bot's own Webex person UUID: its own activities are skipped. */
  selfUuid?: () => string | undefined;
  fetch?: typeof fetch;
  createSocket?: MercurySocketFactory;
}

type Device = { url: string; webSocketUrl: string };
type Activity = {
  id?: string;
  verb?: string;
  actor?: { entryUUID?: string; id?: string };
  target?: { id?: string; url?: string };
  object?: { objectType?: string };
};

/** A REST id from an activity's UUID: base64 of `ciscospark://<cluster>/<TYPE>/<uuid>`, no padding. */
export function restId(type: "MESSAGE" | "ATTACHMENT_ACTION" | "ROOM" | "PEOPLE", uuid: string, cluster = "us") {
  return Buffer.from(`ciscospark://${cluster}/${type}/${uuid}`).toString("base64").replace(/=+$/, "");
}

/** The UUID inside a REST id (person, room, message …), or the id itself when it isn't one. */
export function uuidOf(id: string): string {
  try {
    const decoded = Buffer.from(id, "base64").toString("utf8");
    const m = /^ciscospark:\/\/[^/]+\/[A-Z_]+\/([0-9a-f-]{36})$/i.exec(decoded);
    return m ? m[1].toLowerCase() : id;
  } catch {
    return id;
  }
}

export class WebexMercury {
  private readonly o: MercuryOptions;
  private readonly http: typeof fetch;
  private device?: Device;
  private socket?: MercurySocket;
  private stopped = true;
  private attempt = 0;
  private pingTimer?: ReturnType<typeof setInterval>;
  private pongTimer?: ReturnType<typeof setTimeout>;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private firstConnect?: { resolve: () => void; reject: (e: unknown) => void };

  constructor(options: MercuryOptions) {
    this.o = options;
    this.http = options.fetch ?? fetch;
  }

  get connected() {
    return this.socket?.readyState === 1;
  }

  /** Registers the device and connects. Resolves once the first connection is authorized. */
  start(): Promise<void> {
    if (!this.stopped) return Promise.resolve();
    this.stopped = false;
    const ready = new Promise<void>((resolve, reject) => (this.firstConnect = { resolve, reject }));
    void this.connect();
    return ready;
  }

  /** Closes the socket and removes the device from Webex. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    this.stopTimers();
    const s = this.socket;
    this.socket = undefined;
    if (s && s.readyState <= 1) s.close(1000, "bye");
    const device = this.device;
    this.device = undefined;
    if (device) await this.http(device.url, { method: "DELETE", headers: this.headers() }).catch(() => undefined);
  }

  private headers() {
    return { Authorization: `Bearer ${this.o.token}`, "Content-Type": "application/json" };
  }

  private async register(): Promise<Device> {
    const res = await this.http(this.o.devicesUrl ?? DEFAULT_DEVICES_URL, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        deviceName: this.o.deviceName ?? "chat-sdk-webex",
        deviceType: "DESKTOP",
        localizedModel: "nodeJS",
        model: "nodeJS",
        name: this.o.deviceName ?? "chat-sdk-webex",
        systemName: "chat-sdk",
        systemVersion: "1.0",
      }),
    });
    if (!res.ok) {
      const err = new Error(`Webex device registration failed (${res.status})`);
      (err as Error & { status?: number }).status = res.status;
      throw err;
    }
    const d = (await res.json()) as Partial<Device>;
    if (!d.url || !d.webSocketUrl) throw new Error("Webex device registration returned no websocket URL");
    return { url: d.url, webSocketUrl: d.webSocketUrl };
  }

  private async connect() {
    if (this.stopped) return;
    try {
      this.device ??= await this.register();
    } catch (e) {
      const status = (e as { status?: number }).status;
      // A bad token never gets better: fail the start instead of retrying forever.
      if (status === 401 || status === 403) {
        this.stopped = true;
        this.firstConnect?.reject(e);
        this.firstConnect = undefined;
        return;
      }
      this.o.logger.warn("Webex websocket: device registration failed", { error: e });
      return this.retry();
    }
    const create = this.o.createSocket ?? ((url: string) => new WebSocket(url) as unknown as MercurySocket);
    let socket: MercurySocket;
    try {
      socket = create(this.device.webSocketUrl);
    } catch (e) {
      this.o.logger.warn("Webex websocket: could not open", { error: e });
      return this.retry();
    }
    this.socket = socket;
    socket.addEventListener("open", () => {
      socket.send(JSON.stringify({ id: randomUUID(), type: "authorization", data: { token: `Bearer ${this.o.token}` } }));
      this.startTimers(socket);
    });
    socket.addEventListener("message", (ev) => void this.onMessage(socket, ev.data));
    socket.addEventListener("error", (ev) => this.o.logger.warn("Webex websocket error", { error: ev }));
    socket.addEventListener("close", (ev) => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.stopTimers();
      if (this.stopped) return;
      // 4400–4403: the device or its authorization was refused; register a fresh device.
      if (ev.code && ev.code >= 4400 && ev.code < 4500) this.device = undefined;
      this.o.logger.info("Webex websocket closed, reconnecting", { code: ev.code, reason: ev.reason });
      this.retry();
    });
  }

  private retry() {
    if (this.stopped) return;
    const delay = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** this.attempt++);
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => void this.connect(), delay);
    (this.retryTimer as { unref?: () => void }).unref?.();
  }

  private startTimers(socket: MercurySocket) {
    this.stopTimers();
    this.pingTimer = setInterval(() => {
      if (socket.readyState !== 1) return;
      socket.send(JSON.stringify({ id: randomUUID(), type: "ping" }));
      clearTimeout(this.pongTimer);
      this.pongTimer = setTimeout(() => socket.close(4000, "pong timeout"), PONG_TIMEOUT_MS);
    }, PING_MS);
    (this.pingTimer as { unref?: () => void }).unref?.();
  }

  private stopTimers() {
    clearInterval(this.pingTimer);
    clearTimeout(this.pongTimer);
  }

  private async onMessage(socket: MercurySocket, data: unknown) {
    let msg: { id?: string; type?: string; data?: { eventType?: string; activity?: Activity } };
    try {
      msg = JSON.parse(typeof data === "string" ? data : Buffer.from(data as ArrayBuffer).toString("utf8"));
    } catch {
      return;
    }
    if (msg.type === "pong") {
      clearTimeout(this.pongTimer);
      return;
    }
    // Any traffic shows the connection is alive and authorized.
    if (this.firstConnect) {
      this.attempt = 0;
      this.firstConnect.resolve();
      this.firstConnect = undefined;
      this.o.logger.info("Webex websocket connected");
    }
    if (msg.id && socket.readyState === 1) socket.send(JSON.stringify({ type: "ack", messageId: msg.id }));
    const activity = msg.data?.eventType === "conversation.activity" ? msg.data.activity : undefined;
    if (!activity?.id) return;
    const resource = activity.verb === "post" || activity.verb === "share" ? "messages" : activity.verb === "cardAction" ? "attachmentActions" : undefined;
    if (!resource) return;
    const self = this.o.selfUuid?.();
    if (self && activity.actor?.entryUUID?.toLowerCase() === self.toLowerCase()) return;
    try {
      const id = await this.resolveId(activity, resource);
      await this.o.onEvent({
        resource,
        id,
        roomId: activity.target?.id ? restId("ROOM", activity.target.id) : undefined,
        actorId: activity.actor?.entryUUID ? restId("PEOPLE", activity.actor.entryUUID) : undefined,
      });
    } catch (e) {
      this.o.logger.error("Webex websocket: event failed", { verb: activity.verb, error: e });
    }
  }

  /**
   * The REST id of the activity. Webex answers on the conversation's own URL with the REST object,
   * which also gets the cluster right outside the US; the computed `us` id is the fallback.
   */
  private async resolveId(activity: Activity, resource: MercuryEvent["resource"]): Promise<string> {
    const id = activity.id!;
    const type = resource === "messages" ? "MESSAGE" : "ATTACHMENT_ACTION";
    const { url, id: target } = activity.target ?? {};
    if (url && target && url.includes(`conversations/${target}`)) {
      try {
        const res = await this.http(url.replace(`conversations/${target}`, `${resource === "messages" ? "messages" : "attachment/actions"}/${id}`), { headers: this.headers() });
        if (res.ok) {
          const body = (await res.json()) as { id?: string };
          if (body.id) return body.id;
        }
      } catch {
        /* the fallback below */
      }
    }
    return restId(type, id);
  }
}
