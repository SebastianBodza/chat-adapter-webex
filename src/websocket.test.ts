import { ConsoleLogger } from "chat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWebexAdapter } from "./index";
import { jsonResponse } from "./test-utils";
import { type MercuryEvent, type MercurySocket, restId, uuidOf, WebexMercury } from "./websocket";

type Listener = (event: { data?: unknown; code?: number; reason?: string }) => void;

class FakeSocket implements MercurySocket {
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  private listeners = new Map<string, Listener[]>();
  constructor(readonly url: string) {}
  addEventListener(type: string, l: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), l]);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(code = 1000, reason = "") {
    this.readyState = 3;
    this.emit("close", { code, reason });
  }
  emit(type: string, event: { data?: unknown; code?: number; reason?: string } = {}) {
    for (const l of this.listeners.get(type) ?? []) l(event);
  }
  open() {
    this.readyState = 1;
    this.emit("open");
  }
  receive(msg: unknown) {
    this.emit("message", { data: JSON.stringify(msg) });
  }
}

const logger = new ConsoleLogger("error");
const MSG_UUID = "11111111-2222-3333-4444-555555555555";
const ROOM_UUID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const BOT_UUID = "99999999-8888-7777-6666-555555555555";
const USER_UUID = "12345678-1234-1234-1234-123456789012";

function activity(verb: string, actor = USER_UUID) {
  return {
    id: "evt-1",
    data: {
      eventType: "conversation.activity",
      activity: {
        id: MSG_UUID,
        verb,
        actor: { entryUUID: actor },
        target: { id: ROOM_UUID, url: `https://conv-a.wbx2.com/conversation/api/v1/conversations/${ROOM_UUID}` },
      },
    },
  };
}

function setup(fetchImpl: (url: string, init?: RequestInit) => Promise<Response>) {
  const sockets: FakeSocket[] = [];
  const events: MercuryEvent[] = [];
  const fetchMock = vi.fn(fetchImpl);
  const m = new WebexMercury({
    token: "tok",
    logger,
    fetch: fetchMock as unknown as typeof fetch,
    createSocket: (url) => {
      const s = new FakeSocket(url);
      sockets.push(s);
      return s;
    },
    selfUuid: () => BOT_UUID,
    onEvent: (e) => {
      events.push(e);
    },
  });
  return { m, sockets, events, fetchMock };
}

const device = () => jsonResponse({ url: "https://wdm.example/devices/d1", webSocketUrl: "wss://mercury.example/ws" });
const flush = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => vi.useRealTimers());

describe("ids", () => {
  it("builds and reads REST ids", () => {
    const id = restId("MESSAGE", MSG_UUID);
    expect(Buffer.from(id, "base64").toString()).toBe(`ciscospark://us/MESSAGE/${MSG_UUID}`);
    expect(id.endsWith("=")).toBe(false);
    expect(uuidOf(restId("PEOPLE", BOT_UUID))).toBe(BOT_UUID);
    expect(uuidOf("not-an-id")).toBe("not-an-id");
  });
});

describe("WebexMercury", () => {
  it("registers a device, authorizes, acks and reports messages by REST id", async () => {
    const { m, sockets, events, fetchMock } = setup(async (url) => {
      if (url.includes("/devices")) return device();
      if (url.includes(`/messages/${MSG_UUID}`)) return jsonResponse({ id: "REST-MSG-ID" });
      return new Response("", { status: 404 });
    });
    const started = m.start();
    await flush();
    const s = sockets[0];
    expect(s.url).toBe("wss://mercury.example/ws");
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({ deviceType: "DESKTOP" });
    s.open();
    expect(s.sent[0]).toMatchObject({ type: "authorization", data: { token: "Bearer tok" } });
    s.receive(activity("post"));
    await started;
    await flush();
    expect(s.sent).toContainEqual({ type: "ack", messageId: "evt-1" });
    expect(fetchMock.mock.calls[1][0]).toBe(`https://conv-a.wbx2.com/conversation/api/v1/messages/${MSG_UUID}`);
    expect(events).toEqual([{ resource: "messages", id: "REST-MSG-ID", roomId: restId("ROOM", ROOM_UUID), actorId: restId("PEOPLE", USER_UUID) }]);
    expect(m.connected).toBe(true);
  });

  it("falls back to the computed id, maps card actions and skips its own and other activities", async () => {
    const { m, sockets, events } = setup(async (url) => (url.includes("/devices") ? device() : new Response("", { status: 500 })));
    void m.start();
    await flush();
    const s = sockets[0];
    s.open();
    s.receive(activity("cardAction"));
    s.receive(activity("post", BOT_UUID));
    s.receive(activity("acknowledge"));
    s.receive({ type: "pong" });
    await flush();
    await flush();
    expect(events).toEqual([{ resource: "attachmentActions", id: restId("ATTACHMENT_ACTION", MSG_UUID), roomId: restId("ROOM", ROOM_UUID), actorId: restId("PEOPLE", USER_UUID) }]);
  });

  it("rejects the start when Webex refuses the token", async () => {
    const { m, sockets } = setup(async () => new Response("", { status: 401 }));
    await expect(m.start()).rejects.toThrow(/401/);
    expect(sockets).toHaveLength(0);
  });

  it("reconnects after a drop and registers a new device when the old one is refused", async () => {
    vi.useFakeTimers();
    let registrations = 0;
    const { m, sockets } = setup(async (url) => {
      if (url.includes("/devices")) {
        registrations++;
        return device();
      }
      return new Response("", { status: 404 });
    });
    void m.start();
    await vi.advanceTimersByTimeAsync(0);
    sockets[0].open();
    sockets[0].close(1006, "network");
    await vi.advanceTimersByTimeAsync(1000);
    expect(sockets).toHaveLength(2);
    expect(registrations).toBe(1);
    sockets[1].open();
    sockets[1].close(4401, "device gone");
    await vi.advanceTimersByTimeAsync(2000);
    expect(sockets).toHaveLength(3);
    expect(registrations).toBe(2);
    await m.stop();
  });

  it("closes a connection that stops answering pings", async () => {
    vi.useFakeTimers();
    const { m, sockets } = setup(async (url) => (url.includes("/devices") ? device() : new Response("", { status: 404 })));
    void m.start();
    await vi.advanceTimersByTimeAsync(0);
    sockets[0].open();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(sockets[0].sent.at(-1)).toMatchObject({ type: "ping" });
    await vi.advanceTimersByTimeAsync(14_000);
    expect(sockets[0].readyState).toBe(3);
    await m.stop();
  });

  it("stop closes the socket and deletes the device", async () => {
    const { m, sockets, fetchMock } = setup(async (url) => (url.includes("/devices") ? device() : new Response("", { status: 204 })));
    void m.start();
    await flush();
    sockets[0].open();
    await m.stop();
    expect(sockets[0].readyState).toBe(3);
    expect(fetchMock).toHaveBeenLastCalledWith("https://wdm.example/devices/d1", expect.objectContaining({ method: "DELETE" }));
    await flush();
    expect(sockets).toHaveLength(1);
  });
});

describe("adapter websocket mode", () => {
  it("needs an initialized Chat instance", async () => {
    const adapter = createWebexAdapter({ botToken: "t", botUserId: restId("PEOPLE", BOT_UUID), logger });
    await expect(adapter.startWebSocket()).rejects.toThrow(/initialize/);
    expect(adapter.webSocketConnected).toBe(false);
  });

  it("hands websocket messages to Chat like webhooks", async () => {
    const sockets: FakeSocket[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/devices")) return device();
        if (url.includes(`/conversation/api/v1/messages/${MSG_UUID}`)) return jsonResponse({ id: "msg-1" });
        if (url.endsWith("/messages/msg-1"))
          return jsonResponse({ id: "msg-1", roomId: "room-1", roomType: "direct", personId: "user-1", personEmail: "u@example.com", text: "hi", created: "2026-11-29T00:00:00.000Z" });
        if (url.includes("/people/")) return jsonResponse({ id: "user-1", displayName: "User" });
        if (url.includes("/rooms/")) return jsonResponse({ id: "room-1", type: "direct" });
        return jsonResponse({});
      })
    );
    const adapter = createWebexAdapter({
      botToken: "t",
      botUserId: restId("PEOPLE", BOT_UUID),
      logger,
      createSocket: (url) => {
        const s = new FakeSocket(url);
        sockets.push(s);
        return s;
      },
    });
    const processMessage = vi.fn();
    const store = new Map<string, unknown>();
    const state = {
      get: async (k: string) => store.get(k) ?? null,
      set: async (k: string, v: unknown) => void store.set(k, v),
      delete: async (k: string) => void store.delete(k),
      setIfNotExists: async (k: string, v: unknown) => (store.has(k) ? false : (store.set(k, v), true)),
    };
    await adapter.initialize({ getState: () => state, getLogger: () => logger, processMessage } as never);
    const started = adapter.startWebSocket();
    await flush();
    sockets[0].open();
    sockets[0].receive(activity("post"));
    await started;
    await vi.waitFor(() => expect(processMessage).toHaveBeenCalledTimes(1));
    expect(processMessage.mock.calls[0][0]).toBe(adapter);
    expect(processMessage.mock.calls[0][2]).toMatchObject({ text: "hi" });
    expect(adapter.webSocketConnected).toBe(true);
    await adapter.stopWebSocket();
    vi.unstubAllGlobals();
  });
});
