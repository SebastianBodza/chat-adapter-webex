import { randomUUID } from "node:crypto";
import type { Logger } from "chat";

/**
 * Webex's websocket ("Mercury"), so a bot receives messages without a public webhook URL.
 *
 * The bot registers a device with WDM, opens the device's websocket, authorizes it with its token
 * and acks every event. Message activities on the socket are encrypted, so only their ids are
 * used: each `post`, `share` or `cardAction` activity is resolved to its REST id and handed on,
 * and the adapter fetches it from the REST API as it does for a webhook. Pings keep the
 * connection alive; a dropped connection reconnects with backoff, and a rejected device is
 * registered again.
 *
 * Webex documents none of this for bots: it is what the Webex SDKs do internally, and what the
 * webex-js-sdk and the `webex_bot` Python library rely on.
 */
export const DEFAULT_DEVICES_URL = "https://wdm-a.wbx2.com/wdm/api/v1/devices";
const U2C_CATALOG_URL = "https://u2c.wbx2.com/u2c/api/v1/limited/catalog";
const PING_MS = 15_000;
const PONG_TIMEOUT_MS = 14_000;
const MAX_BACKOFF_MS = 30_000;

/** What the websocket reports: a new message, or a card's submit action, by REST id. */
export type MercuryEvent =
  | { resource: "messages"; id: string; roomId?: string; actorId?: string }
  | { resource: "attachmentActions"; id: string; roomId?: string; actorId?: string };

/** The parts of a WebSocket the client uses (Node 22+ and browsers have one built in). */
export interface MercurySocket {
  binaryType?: string;
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: "open" | "close" | "error" | "message",
    listener: (event: { data?: unknown; code?: number; reason?: string }) => void
  ): void;
}
export type MercurySocketFactory = (url: string) => MercurySocket;

export interface MercuryOptions {
  token: string;
  logger: Logger;
  onEvent: (event: MercuryEvent) => Promise<void> | void;
  /** WDM devices endpoint. Default: the one Webex's service catalog lists for the bot's org. */
  devicesUrl?: string;
  /** Device name shown in Webex's device list. */
  deviceName?: string;
  /** The bot's own Webex person UUID: its own activities are skipped. */
  selfUuid?: () => string | undefined;
  /** The bot's org UUID, to look up its WDM host in Webex's service catalog. */
  orgUuid?: () => string | undefined;
  fetch?: typeof fetch;
  createSocket?: MercurySocketFactory;
}

type Device = { url: string; webSocketUrl: string };
type Activity = {
  id?: string;
  verb?: string;
  actor?: { entryUUID?: string };
  target?: { id?: string; url?: string };
};

/** A REST id from an activity's UUID: base64 of `ciscospark://<cluster>/<TYPE>/<uuid>`, no padding. */
export function restId(type: "MESSAGE" | "ATTACHMENT_ACTION" | "ROOM" | "PEOPLE", uuid: string, cluster = "us") {
  return Buffer.from(`ciscospark://${cluster}/${type}/${uuid}`).toString("base64").replace(/=+$/, "");
}

/** The UUID inside a REST id (person, room, message …), or the id itself when it isn't one. */
export function uuidOf(id: string): string {
  try {
    const decoded = Buffer.from(id, "base64").toString("utf8");
    const m = /^ciscospark:\/\/.+\/[A-Z_]+\/([0-9a-f-]{36})$/i.exec(decoded);
    return m ? m[1].toLowerCase() : id;
  } catch {
    return id;
  }
}

/** The socket URL with the options Webex's own clients send: text frames and a buffer-state event. */
export function socketUrl(webSocketUrl: string): string {
  const url = new URL(webSocketUrl);
  url.searchParams.set("outboundWireFormat", "text");
  url.searchParams.set("bufferStates", "true");
  url.searchParams.set("aliasHttpStatus", "true");
  return url.toString();
}

function decode(data: unknown): string | undefined {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  return undefined;
}

export class WebexMercury {
  private readonly o: MercuryOptions;
  private readonly http: typeof fetch;
  private device?: Device;
  private devicesUrl?: string;
  private socket?: MercurySocket;
  private stopped = true;
  private attempt = 0;
  private pingTimer?: ReturnType<typeof setInterval>;
  private pongTimer?: ReturnType<typeof setTimeout>;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private firstConnect?: { resolve: () => void; reject: (e: unknown) => void };
  /** Whether the current socket has received anything yet (resets the backoff once it has). */
  private socketReady = false;
  /** Events being resolved and handed on; `stop()` waits for them. */
  private readonly inflight = new Set<Promise<void>>();

  constructor(options: MercuryOptions) {
    this.o = options;
    this.http = options.fetch ?? fetch;
  }

  get connected() {
    return this.socket?.readyState === 1;
  }

  /**
   * Registers the device and connects. Resolves once the first connection is ready, rejects if
   * Webex refuses the token or `stop()` is called first. Retries other failures with backoff.
   */
  start(): Promise<void> {
    if (!this.stopped) return Promise.resolve();
    this.stopped = false;
    const ready = new Promise<void>((resolve, reject) => (this.firstConnect = { resolve, reject }));
    void this.connect();
    return ready;
  }

  /** Closes the socket, waits for events already received, and removes the device from Webex. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    this.stopTimers();
    this.firstConnect?.reject(new Error("Webex websocket stopped before it connected"));
    this.firstConnect = undefined;
    const s = this.socket;
    this.socket = undefined;
    if (s && s.readyState <= 1) s.close(1000, "bye");
    // Received events are acked already, so finish handing them on before the caller moves on.
    await Promise.allSettled([...this.inflight]);
    const device = this.device;
    this.device = undefined;
    if (device) {
      await this.http(device.url, { method: "DELETE", headers: this.headers() }).catch((error: unknown) =>
        this.o.logger.warn("Webex websocket: could not delete the device", { error })
      );
    }
  }

  private headers() {
    return { Authorization: `Bearer ${this.o.token}`, "Content-Type": "application/json" };
  }

  /**
   * Where to register: the WDM host Webex's service catalog lists for the bot's org. Devices
   * registered elsewhere connect but never receive the org's events.
   */
  private async resolveDevicesUrl(): Promise<string> {
    if (this.o.devicesUrl) return this.o.devicesUrl;
    if (this.devicesUrl) return this.devicesUrl;
    const org = this.o.orgUuid?.();
    if (org) {
      try {
        const res = await this.http(`${U2C_CATALOG_URL}?format=hostmap&orgId=${encodeURIComponent(org)}`, {
          headers: this.headers(),
        });
        if (res.ok) {
          const body = (await res.json()) as { serviceLinks?: { wdm?: string } };
          const wdm = body.serviceLinks?.wdm;
          if (wdm) return (this.devicesUrl = `${wdm.replace(/\/+$/, "")}/devices`);
        }
        this.o.logger.warn("Webex websocket: service catalog lists no WDM host, using the default", {
          status: res.status,
        });
      } catch (error) {
        this.o.logger.warn("Webex websocket: service catalog lookup failed, using the default", { error });
      }
    }
    return DEFAULT_DEVICES_URL;
  }

  private async register(): Promise<Device> {
    const res = await this.http(await this.resolveDevicesUrl(), {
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
        if (this.firstConnect) {
          this.firstConnect.reject(e);
          this.firstConnect = undefined;
        } else {
          // Connected before, so nobody awaits the start: say why events stop arriving.
          this.o.logger.error("Webex websocket: Webex refused the bot token, not reconnecting", {
            status,
          });
        }
        return;
      }
      this.o.logger.warn("Webex websocket: device registration failed", { error: e });
      return this.retry();
    }
    // stop() may have run while the device was being registered.
    if (this.stopped) return void this.stop();
    const create = this.o.createSocket ?? ((url: string) => new WebSocket(url) as unknown as MercurySocket);
    let socket: MercurySocket;
    try {
      socket = create(socketUrl(this.device.webSocketUrl));
      socket.binaryType = "arraybuffer";
    } catch (e) {
      this.o.logger.warn("Webex websocket: could not open", { error: e });
      return this.retry();
    }
    this.socket = socket;
    this.socketReady = false;
    socket.addEventListener("open", () => {
      socket.send(JSON.stringify({ id: randomUUID(), type: "authorization", data: { token: `Bearer ${this.o.token}` } }));
      this.startTimers(socket);
    });
    socket.addEventListener("message", (ev) => {
      const task = this.onMessage(socket, ev.data).catch((error: unknown) =>
        this.o.logger.error("Webex websocket: could not handle a frame", { error })
      );
      this.inflight.add(task);
      void task.finally(() => this.inflight.delete(task));
    });
    socket.addEventListener("error", () => this.o.logger.warn("Webex websocket error"));
    socket.addEventListener("close", (ev) => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.stopTimers();
      if (this.stopped) return;
      // 4400–4499: the device or its authorization was refused; register a fresh device.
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
      const text = decode(data);
      if (text === undefined) return;
      msg = JSON.parse(text) as typeof msg;
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "pong") {
      clearTimeout(this.pongTimer);
    }
    // Webex answers the authorization with a buffer-state event; any traffic shows the socket is up.
    if (!this.socketReady) {
      this.socketReady = true;
      this.attempt = 0;
      this.o.logger.info("Webex websocket connected");
    }
    if (this.firstConnect) {
      this.firstConnect.resolve();
      this.firstConnect = undefined;
    }
    if (msg.type === "pong") return;
    if (msg.id && socket.readyState === 1) socket.send(JSON.stringify({ type: "ack", messageId: msg.id }));
    const activity = msg.data?.eventType === "conversation.activity" ? msg.data.activity : undefined;
    if (!activity?.id) return;
    const resource =
      activity.verb === "post" || activity.verb === "share"
        ? "messages"
        : activity.verb === "cardAction"
          ? "attachmentActions"
          : undefined;
    if (!resource) return;
    const self = this.o.selfUuid?.();
    if (self && activity.actor?.entryUUID?.toLowerCase() === self.toLowerCase()) return;
    try {
      const resolved = await this.resolve(activity, resource);
      await this.o.onEvent({
        resource,
        id: resolved.id,
        roomId: resolved.roomId,
        actorId: resolved.personId,
      });
    } catch (e) {
      this.o.logger.error("Webex websocket: event failed", { verb: activity.verb, error: e });
    }
  }

  /**
   * The REST ids for the activity. The conversation service answers on the activity's own host
   * with the REST object, which gets the cluster right (`urn:TEAM:…` outside the oldest US one);
   * the computed `us` id is only the fallback.
   */
  private async resolve(
    activity: Activity,
    resource: MercuryEvent["resource"]
  ): Promise<{ id: string; roomId?: string; personId?: string }> {
    const id = activity.id as string;
    const { url, id: target } = activity.target ?? {};
    if (url && target && url.includes(`conversations/${target}`)) {
      const path = resource === "messages" ? "messages" : "attachment/actions";
      try {
        const res = await this.http(url.replace(`conversations/${target}`, `${path}/${id}`), { headers: this.headers() });
        if (res.ok) {
          const body = (await res.json()) as { id?: string; roomId?: string; personId?: string };
          if (body.id) return { id: body.id, roomId: body.roomId, personId: body.personId };
        }
        this.o.logger.warn("Webex websocket: could not resolve the activity, using the computed id", {
          status: res.status,
        });
      } catch (error) {
        this.o.logger.warn("Webex websocket: could not resolve the activity, using the computed id", { error });
      }
    }
    return {
      id: restId(resource === "messages" ? "MESSAGE" : "ATTACHMENT_ACTION", id),
      roomId: target ? restId("ROOM", target) : undefined,
      personId: activity.actor?.entryUUID ? restId("PEOPLE", activity.actor.entryUUID) : undefined,
    };
  }
}
