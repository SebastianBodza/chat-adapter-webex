import { ConsoleLogger } from "chat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWebexAdapter } from "./index";
import { createInMemoryStateAdapter, jsonResponse } from "./test-utils";
import { type MercuryEvent, type MercurySocket, restId, socketUrl, uuidOf, WebexMercury } from "./websocket";

type Listener = (event: { data?: unknown; code?: number; reason?: string }) => void;

class FakeSocket implements MercurySocket {
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  private listeners = new Map<string, Listener[]>();
  binaryType = "blob";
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

function setup(
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response>,
  extra: Partial<ConstructorParameters<typeof WebexMercury>[0]> = {}
) {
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
    ...extra,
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
    expect(uuidOf(restId("MESSAGE", MSG_UUID, "urn:TEAM:us-west-2_r"))).toBe(MSG_UUID);
    expect(uuidOf("not-an-id")).toBe("not-an-id");
  });

  it("asks for text frames", () => {
    expect(socketUrl("wss://m.example/ws?x=1")).toBe("wss://m.example/ws?x=1&outboundWireFormat=text&bufferStates=true&aliasHttpStatus=true");
  });
});

describe("WebexMercury", () => {
  it("registers a device, authorizes, acks and reports messages by REST id", async () => {
    const { m, sockets, events, fetchMock } = setup(async (url) => {
      if (url.includes("/devices")) return device();
      if (url.includes(`/messages/${MSG_UUID}`)) return jsonResponse({ id: "REST-MSG-ID", roomId: "REST-ROOM", personId: "REST-PERSON" });
      return new Response("", { status: 404 });
    });
    const started = m.start();
    await flush();
    const s = sockets[0];
    expect(s.url).toBe("wss://mercury.example/ws?outboundWireFormat=text&bufferStates=true&aliasHttpStatus=true");
    expect(s.binaryType).toBe("arraybuffer");
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({ deviceType: "DESKTOP" });
    s.open();
    expect(s.sent[0]).toMatchObject({ type: "authorization", data: { token: "Bearer tok" } });
    s.receive(activity("post"));
    await started;
    await flush();
    expect(s.sent).toContainEqual({ type: "ack", messageId: "evt-1" });
    expect(fetchMock.mock.calls[1][0]).toBe(`https://conv-a.wbx2.com/conversation/api/v1/messages/${MSG_UUID}`);
    expect(events).toEqual([{ resource: "messages", id: "REST-MSG-ID", roomId: "REST-ROOM", actorId: "REST-PERSON" }]);
    expect(m.connected).toBe(true);
  });

  it("falls back to the computed id, maps card actions and skips its own and other activities", async () => {
    const { m, sockets, events } = setup(async (url) => (url.includes("/devices") ? device() : new Response("", { status: 500 })));
    m.start().catch(() => {});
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

  it("registers on the WDM host the service catalog lists for the org", async () => {
    const { m, sockets, fetchMock } = setup(
      async (url) => {
        if (url.startsWith("https://u2c.wbx2.com/")) return jsonResponse({ serviceLinks: { wdm: "https://wdm-r.example/wdm/api/v1" } });
        if (url.includes("/devices")) return device();
        return new Response("", { status: 404 });
      },
      { orgUuid: () => "org-uuid" }
    );
    m.start().catch(() => {});
    await flush();
    await flush();
    expect(fetchMock.mock.calls[0][0]).toBe("https://u2c.wbx2.com/u2c/api/v1/limited/catalog?format=hostmap&orgId=org-uuid");
    expect(fetchMock.mock.calls[1][0]).toBe("https://wdm-r.example/wdm/api/v1/devices");
    expect(sockets).toHaveLength(1);
    await m.stop();
  });

  it("falls back to the default WDM host when the catalog fails", async () => {
    const { m, fetchMock } = setup(
      async (url) => (url.includes("/devices") ? device() : new Response("", { status: 500 })),
      { orgUuid: () => "org-uuid" }
    );
    m.start().catch(() => {});
    await flush();
    await flush();
    expect(fetchMock.mock.calls[1][0]).toBe("https://wdm-a.wbx2.com/wdm/api/v1/devices");
    await m.stop();
  });

  it("reads binary frames and treats the buffer-state event as connected", async () => {
    const { m, sockets, events } = setup(async (url) => {
      if (url.includes("/devices")) return device();
      if (url.includes(`/messages/${MSG_UUID}`)) return jsonResponse({ id: "REST-MSG-ID" });
      return new Response("", { status: 404 });
    });
    const started = m.start();
    await flush();
    const s = sockets[0];
    s.open();
    s.emit("message", { data: new TextEncoder().encode(JSON.stringify({ id: "b1", data: { eventType: "mercury.buffer_state" } })).buffer });
    await started;
    s.emit("message", { data: new TextEncoder().encode(JSON.stringify(activity("share"))) });
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(s.sent).toContainEqual({ type: "ack", messageId: "b1" });
    await m.stop();
  });

  it("rejects a pending start when stopped first", async () => {
    const { m } = setup(async () => new Promise<Response>(() => {}));
    const started = m.start();
    await m.stop();
    await expect(started).rejects.toThrow(/stopped/);
  });

  it("ignores frames that aren't objects", async () => {
    const { m, sockets, events } = setup(async (url) => (url.includes("/devices") ? device() : new Response("", { status: 404 })));
    const started = m.start();
    await flush();
    sockets[0].open();
    sockets[0].receive(null);
    sockets[0].receive(42);
    sockets[0].receive({ id: "b1", data: { eventType: "mercury.buffer_state" } });
    await started;
    expect(events).toEqual([]);
    await m.stop();
  });

  it("stop waits for an event that is still being resolved", async () => {
    let release!: () => void;
    const { m, sockets, events } = setup(async (url) => {
      if (url.includes("/devices")) return device();
      if (url.includes(`/messages/${MSG_UUID}`)) {
        await new Promise<void>((r) => (release = r));
        return jsonResponse({ id: "REST-MSG-ID" });
      }
      return new Response(null, { status: 204 });
    });
    const started = m.start();
    await flush();
    sockets[0].open();
    sockets[0].receive(activity("post"));
    await started;
    await flush();
    const stopped = m.stop();
    await flush();
    expect(events).toEqual([]);
    release();
    await stopped;
    expect(events).toHaveLength(1);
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
    m.start().catch(() => {});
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

  it("logs and stops when Webex refuses the token on a reconnect", async () => {
    vi.useFakeTimers();
    let registrations = 0;
    const log = { ...logger, error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), child: () => log };
    const { m, sockets } = setup(
      async (url) => {
        if (url.includes("/devices")) {
          registrations++;
          return registrations === 1 ? device() : new Response("", { status: 401 });
        }
        return new Response("", { status: 404 });
      },
      { logger: log as never }
    );
    const started = m.start();
    await vi.advanceTimersByTimeAsync(0);
    sockets[0].open();
    sockets[0].receive({ id: "buf", data: { eventType: "mercury.buffer_state" } });
    await started;
    // Webex drops the device (e.g. the token was revoked); the new registration is refused.
    sockets[0].close(4401, "unauthorized");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(registrations).toBe(2);
    expect(sockets).toHaveLength(1);
    expect(log.error).toHaveBeenCalledWith(expect.stringMatching(/refused the bot token/), { status: 401 });
    await m.stop();
  });

  it("closes a connection that stops answering pings", async () => {
    vi.useFakeTimers();
    const { m, sockets } = setup(async (url) => (url.includes("/devices") ? device() : new Response("", { status: 404 })));
    m.start().catch(() => {});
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
    m.start().catch(() => {});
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
  const REST_MSG = { id: "msg-1", roomId: "room-1", roomType: "direct", personId: "user-1", personEmail: "u@example.com", text: "hi", created: "2026-11-29T00:00:00.000Z" };

  function stubWebex() {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.startsWith("https://u2c.wbx2.com/")) return jsonResponse({ serviceLinks: { wdm: "https://wdm.example/wdm/api/v1" } });
      if (url.endsWith("/devices")) return device();
      if (url.startsWith("https://wdm.example/devices/")) return new Response(null, { status: 204 });
      if (url.includes(`/conversation/api/v1/messages/${MSG_UUID}`)) return jsonResponse(REST_MSG);
      if (url.endsWith("/messages/msg-1")) return jsonResponse(REST_MSG);
      if (url.endsWith("/people/me")) return jsonResponse({ id: restId("PEOPLE", BOT_UUID), orgId: "org-1", displayName: "Bot" });
      if (url.includes("/people/")) return jsonResponse({ id: "user-1", displayName: "User", orgId: "org-1" });
      if (url.includes("/rooms/")) return jsonResponse({ id: "room-1", type: "direct", isPublic: false });
      if (url === "https://app.example/api/webhooks/webex") return new Response("ok");
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  async function makeAdapter(config: Parameters<typeof createWebexAdapter>[0] = {}) {
    const sockets: FakeSocket[] = [];
    const adapter = createWebexAdapter({
      botToken: "t",
      botUserId: restId("PEOPLE", BOT_UUID),
      logger,
      createSocket: (url) => {
        const s = new FakeSocket(url);
        sockets.push(s);
        // Webex confirms the authorization with a buffer-state event.
        queueMicrotask(() => {
          s.open();
          s.receive({ id: `buf-${sockets.length}`, data: { eventType: "mercury.buffer_state" } });
        });
        return s;
      },
      ...config,
    });
    const processMessage = vi.fn();
    const state = createInMemoryStateAdapter();
    await state.connect();
    const chat = { getState: () => state, getLogger: () => logger, processMessage };
    return { adapter, sockets, processMessage, chat };
  }

  const forwarded = (body: unknown, token = "t") =>
    new Request("https://app.example/api/webhooks/webex", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-webex-websocket-token": token },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  const event = { type: "websocket_event", event: { resource: "messages", id: "msg-1" }, timestamp: 1 };

  afterEach(() => vi.unstubAllGlobals());

  it("connects in initialize, hands events to Chat like webhooks, and disconnects", async () => {
    const fetchMock = stubWebex();
    const { adapter, sockets, processMessage, chat } = await makeAdapter({ mode: "websocket" });
    await adapter.initialize(chat as never);
    expect(sockets).toHaveLength(1);
    // botUserId was configured, so the org came from its own /people/me call.
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith("https://u2c.wbx2.com/") && String(url).endsWith("orgId=org-1"))).toBe(true);
    sockets[0].receive(activity("post"));
    await vi.waitFor(() => expect(processMessage).toHaveBeenCalledTimes(1));
    expect(processMessage.mock.calls[0][0]).toBe(adapter);
    expect(processMessage.mock.calls[0][2]).toMatchObject({ text: "hi" });

    // The same activity again (a redelivery) is handled once.
    sockets[0].receive({ ...activity("post"), id: "evt-2" });
    await flush();
    await flush();
    expect(processMessage).toHaveBeenCalledTimes(1);

    await adapter.disconnect();
    expect(sockets[0].readyState).toBe(3);
    expect(fetchMock).toHaveBeenCalledWith("https://wdm.example/devices/d1", expect.objectContaining({ method: "DELETE" }));
  });

  it("disconnect waits for handlers still running on websocket events", async () => {
    stubWebex();
    const { adapter, sockets, processMessage, chat } = await makeAdapter({ mode: "websocket" });
    let finish!: () => void;
    let handlerDone = false;
    processMessage.mockImplementation((_a, _t, _m, options?: { waitUntil?: (task: Promise<unknown>) => void }) => {
      const task = new Promise<void>((resolve) => (finish = resolve)).then(() => {
        handlerDone = true;
      });
      options?.waitUntil?.(task);
      return task;
    });
    await adapter.initialize(chat as never);
    sockets[0].receive(activity("post"));
    await vi.waitFor(() => expect(processMessage).toHaveBeenCalledTimes(1));

    let disconnected = false;
    const disconnecting = adapter.disconnect().then(() => (disconnected = true));
    await flush();
    await flush();
    expect(disconnected).toBe(false);
    finish();
    await disconnecting;
    expect(handlerDone).toBe(true);
  });

  it("disconnect stops waiting for a handler after 10 seconds", async () => {
    stubWebex();
    const { adapter, sockets, processMessage, chat } = await makeAdapter({ mode: "websocket" });
    processMessage.mockImplementation((_a, _t, _m, options?: { waitUntil?: (task: Promise<unknown>) => void }) => {
      // A handler that never finishes, e.g. one waiting on its own chat.shutdown().
      options?.waitUntil?.(new Promise(() => {}));
    });
    await adapter.initialize(chat as never);
    sockets[0].receive(activity("post"));
    await vi.waitFor(() => expect(processMessage).toHaveBeenCalledTimes(1));

    vi.useFakeTimers();
    try {
      let disconnected = false;
      const disconnecting = adapter.disconnect().then(() => (disconnected = true));
      await vi.advanceTimersByTimeAsync(9_000);
      expect(disconnected).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      await disconnecting;
      expect(disconnected).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses plain webhooks in websocket mode", async () => {
    stubWebex();
    const { adapter } = await makeAdapter({ mode: "websocket" });
    const res = await adapter.handleWebhook(new Request("https://app.example/", { method: "POST", body: "{}" }));
    expect(res.status).toBe(405);
  });

  it("doesn't connect in webhook mode, and disconnect is a no-op", async () => {
    stubWebex();
    const { adapter, sockets, chat } = await makeAdapter();
    await adapter.initialize(chat as never);
    expect(sockets).toHaveLength(0);
    await adapter.disconnect();
  });

  it("accepts forwarded events only with the forwarding secret", async () => {
    stubWebex();
    const { adapter, processMessage, chat } = await makeAdapter({ webSocketForwardingSecret: "s3cret" });
    await adapter.initialize(chat as never);
    expect((await adapter.handleWebhook(forwarded(event, "t"))).status).toBe(401);
    expect((await adapter.handleWebhook(forwarded("{", "s3cret"))).status).toBe(400);
    expect((await adapter.handleWebhook(forwarded({ ...event, event: { resource: "rooms", id: "x" } }, "s3cret"))).status).toBe(400);
    const tasks: Promise<unknown>[] = [];
    const res = await adapter.handleWebhook(forwarded(event, "s3cret"), { waitUntil: (t) => void tasks.push(t) });
    expect(res.status).toBe(200);
    await Promise.all(tasks);
    expect(processMessage).toHaveBeenCalledTimes(1);
    // An overlapping listener forwards the same event: handled once.
    await adapter.handleWebhook(forwarded(event, "s3cret"), { waitUntil: (t) => void tasks.push(t) });
    await Promise.all(tasks);
    expect(processMessage).toHaveBeenCalledTimes(1);
  });

  it("accepts forwarded events in websocket mode too, with the bot token by default", async () => {
    stubWebex();
    const { adapter, processMessage, chat } = await makeAdapter({ mode: "websocket" });
    await adapter.initialize(chat as never);
    const tasks: Promise<unknown>[] = [];
    expect((await adapter.handleWebhook(forwarded(event), { waitUntil: (t) => void tasks.push(t) })).status).toBe(200);
    await Promise.all(tasks);
    expect(processMessage).toHaveBeenCalledTimes(1);
    await adapter.disconnect();
  });

  it("lets a redelivery through when handling failed", async () => {
    let fail = true;
    const fetchMock = stubWebex();
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/messages/msg-1") && fail) return new Response("", { status: 503 });
      return base(url, init);
    });
    const { adapter, processMessage, chat } = await makeAdapter();
    await adapter.initialize(chat as never);
    const tasks: Promise<unknown>[] = [];
    const opts = { waitUntil: (t: Promise<unknown>) => void tasks.push(t) };
    await adapter.handleWebhook(forwarded(event), opts);
    await Promise.all(tasks);
    expect(processMessage).not.toHaveBeenCalled();
    fail = false;
    await adapter.handleWebhook(forwarded(event), opts);
    await Promise.all(tasks);
    expect(processMessage).toHaveBeenCalledTimes(1);
  });

  it("doesn't connect when disconnected during the start", async () => {
    stubWebex();
    const { adapter, sockets, chat } = await makeAdapter({ mode: "websocket" });
    const init = adapter.initialize(chat as never);
    await adapter.disconnect();
    await init;
    await flush();
    expect(sockets).toHaveLength(0);
  });

  it("listener retries a forward that fails with a server error", async () => {
    const fetchMock = stubWebex();
    const base = fetchMock.getMockImplementation()!;
    let forwards = 0;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "https://app.example/api/webhooks/webex") return ++forwards === 1 ? new Response("", { status: 502 }) : new Response("ok");
      return base(url, init);
    });
    const { adapter, sockets, chat } = await makeAdapter();
    await adapter.initialize(chat as never);
    const tasks: Promise<unknown>[] = [];
    const abort = new AbortController();
    await adapter.startWebSocketListener({ waitUntil: (t) => void tasks.push(t) }, 60_000, abort.signal, "https://app.example/api/webhooks/webex");
    await vi.waitFor(() => expect(sockets[0]?.readyState).toBe(1));
    sockets[0].receive(activity("post"));
    await vi.waitFor(() => expect(forwards).toBe(1));
    // The listener stops only after the retry went through.
    abort.abort();
    await Promise.all(tasks);
    expect(forwards).toBe(2);
  });

  it("listener needs waitUntil", async () => {
    stubWebex();
    const { adapter } = await makeAdapter();
    expect((await adapter.startWebSocketListener({}, 1000)).status).toBe(500);
  });

  it("listener forwards events to the webhook URL for its duration, then deletes its device", async () => {
    const fetchMock = stubWebex();
    const { adapter, sockets, processMessage, chat } = await makeAdapter({ webSocketForwardingSecret: "s3cret" });
    await adapter.initialize(chat as never);
    const tasks: Promise<unknown>[] = [];
    const res = await adapter.startWebSocketListener({ waitUntil: (t) => void tasks.push(t) }, 200, undefined, "https://app.example/api/webhooks/webex");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "listening", durationMs: 200 });
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    await vi.waitFor(() => expect(sockets[0].readyState).toBe(1));
    sockets[0].receive(activity("post"));
    await vi.waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "https://app.example/api/webhooks/webex",
        expect.objectContaining({ method: "POST", headers: expect.objectContaining({ "x-webex-websocket-token": "s3cret" }) })
      )
    );
    const call = fetchMock.mock.calls.find(([url]) => url === "https://app.example/api/webhooks/webex");
    expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({ type: "websocket_event", event: { resource: "messages", id: "msg-1" } });
    expect(processMessage).not.toHaveBeenCalled();
    await Promise.all(tasks);
    expect(sockets[0].readyState).toBe(3);
    expect(fetchMock).toHaveBeenCalledWith("https://wdm.example/devices/d1", expect.objectContaining({ method: "DELETE" }));
  });

  it("listener without a webhook URL handles events itself, and stops on abort", async () => {
    stubWebex();
    const { adapter, sockets, processMessage, chat } = await makeAdapter();
    await adapter.initialize(chat as never);
    const tasks: Promise<unknown>[] = [];
    const abort = new AbortController();
    await adapter.startWebSocketListener({ waitUntil: (t) => void tasks.push(t) }, 60_000, abort.signal);
    await vi.waitFor(() => expect(sockets[0]?.readyState).toBe(1));
    sockets[0].receive(activity("post"));
    await vi.waitFor(() => expect(processMessage).toHaveBeenCalledTimes(1));
    abort.abort();
    await Promise.all(tasks);
    expect(sockets[0].readyState).toBe(3);
  });

  it("listener stops when Webex refuses the token", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.endsWith("/devices") ? new Response("", { status: 401 }) : jsonResponse({ orgId: "org-1" }))));
    const { adapter, sockets } = await makeAdapter();
    const tasks: Promise<unknown>[] = [];
    await adapter.startWebSocketListener({ waitUntil: (t) => void tasks.push(t) }, 60_000);
    await Promise.all(tasks);
    expect(sockets).toHaveLength(0);
  });
});
