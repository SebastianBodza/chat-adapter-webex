/**
 * Minimal client for the real Webex REST API. The e2e suite uses it for setup
 * (spaces, memberships, webhooks) and to act as the human user. The bot side
 * always goes through the adapter.
 */
export const WEBEX_API = "https://webexapis.com/v1";

export interface WebexPersonInfo {
  displayName: string;
  emails: string[];
  id: string;
  nickName?: string;
  orgId?: string;
  type?: string;
}

export interface WebexMessageInfo {
  attachments?: Array<{ content: Record<string, unknown>; contentType: string }>;
  created: string;
  files?: string[];
  html?: string;
  id: string;
  markdown?: string;
  mentionedPeople?: string[];
  parentId?: string;
  personId: string;
  roomId: string;
  roomType?: "direct" | "group";
  text?: string;
  updated?: string;
}

export class WebexApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly trackingId?: string
  ) {
    super(`Webex ${status}: ${message}${trackingId ? ` (trackingId ${trackingId})` : ""}`);
    this.name = "WebexApiError";
  }
}

export class WebexClient {
  constructor(private readonly token: string) {}

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const isForm = body instanceof FormData;
    const response = await fetch(`${WEBEX_API}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        ...(body === undefined || isForm ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
    });
    const text = await response.text();
    let parsed: Record<string, unknown> | undefined;
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
    } catch {
      if (response.ok) throw new Error(`Webex ${response.status} returned non-JSON for ${method} ${path}`);
    }
    if (!response.ok) {
      throw new WebexApiError(
        response.status,
        String(parsed?.message ?? response.statusText),
        response.headers.get("trackingid") ?? undefined
      );
    }
    return parsed as T;
  }

  me(): Promise<WebexPersonInfo> {
    return this.request("GET", "/people/me");
  }

  getMessage(id: string): Promise<WebexMessageInfo> {
    return this.request("GET", `/messages/${encodeURIComponent(id)}`);
  }

  /** Returns `undefined` once Webex no longer has the message. */
  async findMessage(id: string): Promise<WebexMessageInfo | undefined> {
    try {
      return await this.getMessage(id);
    } catch (error) {
      if (error instanceof WebexApiError && error.status === 404) {
        return undefined;
      }
      throw error;
    }
  }

  async listMessages(query: Record<string, string>): Promise<WebexMessageInfo[]> {
    const params = new URLSearchParams(query);
    const result = await this.request<{ items: WebexMessageInfo[] }>("GET", `/messages?${params}`);
    return result.items;
  }

  sendMessage(body: Record<string, unknown> | FormData): Promise<WebexMessageInfo> {
    return this.request("POST", "/messages", body);
  }

  async deleteMessage(id: string): Promise<void> {
    await this.request("DELETE", `/messages/${encodeURIComponent(id)}`);
  }

  /** Submits an Adaptive Card the way a Webex client does when a person presses a submit button. */
  submitCard(messageId: string, inputs: Record<string, string>): Promise<{ id: string }> {
    return this.request("POST", "/attachment/actions", { type: "submit", messageId, inputs });
  }

  /**
   * The bot's websocket devices (Webex's WDM service, on the host its service catalog lists for
   * the org). Not part of the documented REST API; the websocket tests use it to check cleanup.
   */
  async listDevices(): Promise<Array<{ name?: string; url: string }>> {
    const me = await this.me();
    const org = Buffer.from(String(me.orgId), "base64").toString("utf8").split("/").pop() ?? "";
    const headers = { authorization: `Bearer ${this.token}` };
    const catalog = await fetch(
      `https://u2c.wbx2.com/u2c/api/v1/limited/catalog?format=hostmap&orgId=${encodeURIComponent(org)}`,
      { headers }
    );
    const wdm = ((await catalog.json()) as { serviceLinks?: { wdm?: string } }).serviceLinks?.wdm;
    if (!wdm) throw new Error(`Webex's service catalog lists no WDM host (${catalog.status})`);
    const response = await fetch(`${wdm}/devices`, { headers });
    // WDM answers 404 when the bot has no devices.
    if (response.status === 404) return [];
    if (!response.ok) throw new WebexApiError(response.status, "listing devices failed");
    return ((await response.json()) as { devices?: Array<{ name?: string; url: string }> }).devices ?? [];
  }

  async deleteDevice(url: string): Promise<void> {
    const response = await fetch(url, { method: "DELETE", headers: { authorization: `Bearer ${this.token}` } });
    // 404: already gone.
    if (!response.ok && response.status !== 404) throw new WebexApiError(response.status, "deleting device failed");
  }

  async download(url: string): Promise<{ bytes: Uint8Array; contentType: string | null; disposition: string | null }> {
    const response = await fetch(url, { headers: { authorization: `Bearer ${this.token}` } });
    if (!response.ok) {
      throw new WebexApiError(response.status, `download of ${url} failed`);
    }
    return {
      bytes: new Uint8Array(await response.arrayBuffer()),
      contentType: response.headers.get("content-type"),
      disposition: response.headers.get("content-disposition"),
    };
  }
}

/** Waits until `check` returns a value (not `undefined`), polling every `intervalMs`. */
export async function eventually<T>(
  check: () => Promise<T | undefined>,
  { timeoutMs, intervalMs = 1000, what }: { intervalMs?: number; timeoutMs: number; what: string }
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value !== undefined) {
        return value;
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs} ms waiting for ${what}${lastError ? `: ${String(lastError)}` : ""}`);
}
