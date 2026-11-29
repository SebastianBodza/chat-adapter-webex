/**
 * Runs once per `npm run test:e2e`: checks both identities, opens a public
 * tunnel (unless WEBEX_E2E_PUBLIC_URL is set), prepares a group space with the
 * bot and the user, and registers real Webex webhooks that point at the tunnel.
 * Everything it creates is removed again in the teardown.
 *
 * The websocket suite (`global-setup-websocket.ts`) runs the same setup without
 * the tunnel and the webhooks: its bot connects out to Webex.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { TestProject } from "vitest/node";
import { readEnv } from "./env";
import { type WebexPersonInfo, WebexApiError, WebexClient } from "./webex-rest";

export interface E2EContext {
  bot: { email: string; id: string; name: string };
  keep: boolean;
  /** True when the suite created the space (it is deleted afterwards). */
  ownsRoom: boolean;
  port: number;
  /** The tunnel's URL; empty in the websocket suite, which needs none. */
  publicUrl: string;
  roomId: string;
  timeoutMs: number;
  user: { email: string; id: string; name: string };
  /** Empty in the websocket suite, which registers no webhooks. */
  webhookSecret: string;
}

declare module "vitest" {
  export interface ProvidedContext {
    e2e: E2EContext;
  }
}

const WEBHOOK_PREFIX = "chat-adapter-webex-e2e";
/** The websocket suite's device name, so a crashed run's devices can be found and removed. */
export const E2E_DEVICE_NAME = "chat-adapter-webex-e2e";

export default function setup(project: TestProject): Promise<() => Promise<void>> {
  return prepare(project, { webhooks: true });
}

export async function prepare(
  project: TestProject,
  { webhooks }: { webhooks: boolean }
): Promise<() => Promise<void>> {
  const env = readEnv();
  const bot = new WebexClient(env.botToken);
  const user = new WebexClient(env.userToken);
  const cleanups: Array<() => Promise<void>> = [];
  const teardown = async () => {
    for (const cleanup of cleanups.reverse()) {
      await cleanup().catch((error: unknown) => console.warn("[e2e] cleanup failed:", error));
    }
  };

  try {
    const [botMe, userMe] = await Promise.all([
      identity(bot, "WEBEX_BOT_TOKEN"),
      identity(user, "WEBEX_USER_TOKEN"),
    ]);
    if (botMe.type !== "bot") {
      throw new Error(`WEBEX_BOT_TOKEN belongs to ${botMe.displayName} (type ${botMe.type}), not a bot.`);
    }
    if (userMe.type === "bot" || userMe.id === botMe.id) {
      throw new Error("WEBEX_USER_TOKEN must belong to a real Webex user, not the bot.");
    }

    // Either transport alone: a stale webhook would deliver each event a second time.
    await deleteStaleWebhooks(bot);
    if (!webhooks) {
      await deleteStaleDevices(bot);
      cleanups.push(() => deleteStaleDevices(bot));
    }

    const publicUrl = webhooks ? (env.publicUrl ?? (await startNgrok(env.port, cleanups))) : "";
    const roomId = env.roomId ?? (await createSpace(bot, userMe, env.keep, cleanups));
    if (env.roomId) {
      await assertMember(user, env.roomId);
      await assertMember(bot, env.roomId);
    }

    const webhookSecret = webhooks ? randomBytes(24).toString("hex") : "";
    for (const resource of webhooks ? ["messages", "attachmentActions"] : []) {
      const webhook = await bot.request<{ id: string }>("POST", "/webhooks", {
        name: `${WEBHOOK_PREFIX}-${resource}`,
        targetUrl: `${publicUrl}/api/webhooks/webex`,
        resource,
        event: "created",
        secret: webhookSecret,
      });
      cleanups.push(() => bot.request("DELETE", `/webhooks/${webhook.id}`));
    }

    const context: E2EContext = {
      bot: { id: botMe.id, name: botMe.displayName, email: botMe.emails[0] ?? "" },
      user: { id: userMe.id, name: userMe.displayName, email: userMe.emails[0] ?? "" },
      roomId,
      publicUrl,
      port: env.port,
      timeoutMs: env.timeoutMs,
      keep: env.keep,
      ownsRoom: !env.roomId,
      webhookSecret,
    };
    project.provide("e2e", context);
    console.log(
      `[e2e] bot ${botMe.displayName}, user ${userMe.displayName}, ${webhooks ? `webhooks → ${publicUrl}` : "websocket"}`
    );
  } catch (error) {
    await teardown();
    throw error;
  }

  return teardown;
}

async function identity(client: WebexClient, variable: string): Promise<WebexPersonInfo> {
  try {
    return await client.me();
  } catch (error) {
    if (error instanceof WebexApiError && error.status === 401) {
      throw new Error(`${variable} was rejected by Webex (401). Is it expired?`, { cause: error });
    }
    throw error;
  }
}

async function deleteStaleWebhooks(bot: WebexClient): Promise<void> {
  const { items } = await bot.request<{ items: Array<{ id: string; name: string }> }>("GET", "/webhooks?max=100");
  for (const webhook of items.filter((candidate) => candidate.name.startsWith(WEBHOOK_PREFIX))) {
    await bot.request("DELETE", `/webhooks/${webhook.id}`);
  }
}

async function deleteStaleDevices(bot: WebexClient): Promise<void> {
  for (const device of await bot.listDevices()) {
    if (device.name === E2E_DEVICE_NAME) await bot.deleteDevice(device.url);
  }
}

async function createSpace(
  bot: WebexClient,
  user: WebexPersonInfo,
  keep: boolean,
  cleanups: Array<() => Promise<void>>
): Promise<string> {
  const room = await bot.request<{ id: string }>("POST", "/rooms", {
    title: `chat-adapter-webex e2e ${new Date().toISOString().slice(0, 16)}`,
  });
  if (!keep) {
    cleanups.push(() => bot.request("DELETE", `/rooms/${room.id}`));
  }
  await bot.request("POST", "/memberships", { roomId: room.id, personId: user.id });
  return room.id;
}

async function assertMember(client: WebexClient, roomId: string): Promise<void> {
  try {
    await client.request("GET", `/rooms/${encodeURIComponent(roomId)}`);
  } catch (error) {
    throw new Error(`Both the bot and the user must be members of WEBEX_E2E_ROOM_ID: ${String(error)}`, {
      cause: error,
    });
  }
}

async function startNgrok(port: number, cleanups: Array<() => Promise<void>>): Promise<string> {
  let child: ChildProcess;
  try {
    child = spawn("ngrok", ["http", String(port), "--log", "stdout"], { stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    throw new Error(`Could not start ngrok (${String(error)}). Install it or set WEBEX_E2E_PUBLIC_URL.`, {
      cause: error,
    });
  }
  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const exited = new Promise<never>((_, reject) => {
    child.once("error", (error) => reject(new Error(`Could not start ngrok: ${error.message}. Install it or set WEBEX_E2E_PUBLIC_URL.`)));
    child.once("exit", (code) => reject(new Error(`ngrok exited with ${code}:\n${output.slice(-2000)}`)));
  });
  exited.catch(() => {});
  cleanups.push(async () => {
    child.kill();
  });

  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const url = await Promise.race([findTunnel(port), exited]);
    if (url) {
      return url;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`ngrok did not open a tunnel to port ${port} within 20 s:\n${output.slice(-2000)}`);
}

async function findTunnel(port: number): Promise<string | undefined> {
  try {
    const response = await fetch("http://127.0.0.1:4040/api/tunnels");
    const { tunnels } = (await response.json()) as { tunnels: Array<{ config: { addr: string }; public_url: string }> };
    return tunnels.find((tunnel) => tunnel.public_url.startsWith("https://") && tunnel.config.addr.endsWith(`:${port}`))
      ?.public_url;
  } catch {
    return undefined;
  }
}
