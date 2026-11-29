# @bitbasti/chat-adapter-webex

[![npm version](https://img.shields.io/npm/v/@bitbasti/chat-adapter-webex)](https://www.npmjs.com/package/@bitbasti/chat-adapter-webex)
[![npm downloads](https://img.shields.io/npm/dm/@bitbasti/chat-adapter-webex)](https://www.npmjs.com/package/@bitbasti/chat-adapter-webex)
[![CI](https://github.com/SebastianBodza/chat-adapter-webex/actions/workflows/ci.yml/badge.svg)](https://github.com/SebastianBodza/chat-adapter-webex/actions/workflows/ci.yml)

Community Webex adapter for [Chat SDK](https://chat-sdk.dev/docs).

## Installation

```bash
npm install chat @bitbasti/chat-adapter-webex
```

## Usage

```ts
import { Chat } from "chat";
import { createWebexAdapter } from "@bitbasti/chat-adapter-webex";

const bot = new Chat({
  userName: "mybot",
  adapters: {
    webex: createWebexAdapter({
      botToken: process.env.WEBEX_BOT_TOKEN!,
      webhookSecret: process.env.WEBEX_WEBHOOK_SECRET,
    }),
  },
});

bot.onNewMention(async (thread, message) => {
  await thread.post(`Hello from Webex! You said: ${message.text}`);
});
```

## Environment variables

| Variable | Required | Description |
|----------|----------|-------------|
| `WEBEX_BOT_TOKEN` | Yes | Bot access token from the Webex Developer Portal |
| `WEBEX_WEBHOOK_SECRET` | Recommended | Shared secret for webhook signature verification |
| `WEBEX_BASE_URL` | No | Override the Webex API base URL (default: `https://webexapis.com/v1`) |
| `WEBEX_BOT_USERNAME` | No | Override the bot display name |
| `WEBEX_WEBSOCKET_FORWARDING_SECRET` | No | Authenticates events the serverless websocket listener forwards (default: the bot token) |

## Configuration

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `botToken` | `string` | `WEBEX_BOT_TOKEN` | Bot access token |
| `webhookSecret` | `string` | `WEBEX_WEBHOOK_SECRET` | Shared secret for verifying webhook signatures |
| `baseUrl` | `string` | `"https://webexapis.com/v1"` | Webex API base URL |
| `userName` | `string` | `"webex-bot"` | Bot display name (overridden by the bot's Webex profile on initialization) |
| `botUserId` | `string` | Auto-detected via `/people/me` | Webex person ID of the bot (skips the `/people/me` call if provided). If the lookup fails at startup, webhooks retry it at most once a minute |
| `logger` | `Logger` | `ConsoleLogger` | Custom logger instance |
| `mode` | `"webhook" \| "websocket"` | `"webhook"` | How events arrive: webhooks, or a websocket the bot opens to Webex (see [Websocket mode](#websocket-mode-no-public-url)) |
| `webSocketForwardingSecret` | `string` | `WEBEX_WEBSOCKET_FORWARDING_SECRET`, else the bot token | Shared secret for events the websocket listener forwards to `handleWebhook` |
| `devicesUrl` | `string` | `<wdm>/devices` on the WDM host Webex's service catalog lists for the bot's org | Websocket: the full device-registration URL, including `/devices` |
| `deviceName` | `string` | `"chat-sdk-<userName>"` | Websocket: the device name Webex lists |
| `createSocket` | `(url) => WebSocket` | global `WebSocket` | Websocket: opens the socket (tests, proxies) |

## Platform setup

1. Go to the [Webex Developer Portal](https://developer.webex.com/) and sign in.
2. Navigate to **My Webex Apps** → **Create a New App** → **Create a Bot**.
3. Fill in the bot name, username, and icon, then click **Add Bot**.
4. Copy the **Bot Access Token** — this is your `WEBEX_BOT_TOKEN`. Store it securely; it is only shown once.
5. Create a webhook pointing to your server:
   - **Target URL:** `https://your-domain.com/api/webhooks/webex`
   - **Resource:** `messages` | **Event:** `created`
   - **Resource:** `attachmentActions` | **Event:** `created`
   - **Secret:** a random string — this is your `WEBEX_WEBHOOK_SECRET`
6. Add the bot to a Webex space and mention it to verify the integration.

> See the [Webex Webhooks Guide](https://developer.webex.com/messaging/docs/api/guides/webhooks) for details on webhook registration.

## Websocket mode (no public URL)

A bot that can't be reached from the internet (a laptop, a server behind a firewall) can receive messages and card actions over a websocket instead of webhooks. The bot connects out to Webex, so it needs only its token: no public URL and no webhook.

The example keeps Chat's state in memory, so it also needs the memory state adapter:

```bash
npm install chat @bitbasti/chat-adapter-webex @chat-adapter/state-memory
```

> **Not a documented Webex API.** Webex documents webhooks as the way bots receive events. This mode uses Webex's internal device registration (WDM) and event websocket (Mercury), the same path the Webex apps, the [webex-js-sdk](https://github.com/webex/webex-js-sdk) and the [`webex_bot`](https://github.com/fbradyirl/webex_bot) Python library use. It works with bot tokens today, but Webex can change it without notice. Use webhooks where you can expose a URL.

```ts
import { Chat } from "chat";
import { createMemoryState } from "@chat-adapter/state-memory";
import { createWebexAdapter } from "@bitbasti/chat-adapter-webex";

const bot = new Chat({
  userName: "mybot",
  adapters: {
    webex: createWebexAdapter({ botToken: process.env.WEBEX_BOT_TOKEN!, mode: "websocket" }),
  },
  state: createMemoryState(),
});

bot.onDirectMessage(async (thread, message) => {
  await thread.post(`You said: ${message.text}`);
});

await bot.initialize(); // connects; rejects if Webex refuses the token
// on shutdown:
await bot.shutdown(); // closes the socket and deletes the device
```

- `initialize()` registers a device and connects; `chat.shutdown()` calls the adapter's `disconnect()`, which closes the socket and deletes the device. In websocket mode `handleWebhook` answers `405` to plain webhooks, as Slack's socket mode does.
- Events on the socket are encrypted, so the adapter uses only their ids: it looks each message or card action up through Webex and handles it exactly like a webhook. Handlers, thread IDs, cards and modals are the same as with webhooks.
- `disconnect()` finishes the events Webex already delivered, and waits up to 10 seconds for handlers still running on them, so Chat doesn't close its state under them. A handler that calls `chat.shutdown()` itself waits out those 10 seconds; one that runs longer is left running, with a warning.
- If Webex later refuses the bot token (revoked, or the bot deleted), the connection stops and logs an error instead of retrying.
- The device is registered on the host Webex's service catalog lists for the bot's org (a device on another region's host connects but receives nothing). Set `devicesUrl` to override it.
- Pings every 15 seconds keep the connection alive; a dropped connection reconnects with backoff (up to 30 s), and a device Webex no longer accepts is registered again.
- Every connected device gets every event, so run one connection per bot token, and don't also register a webhook for the bot, or each message arrives twice.
- Needs a runtime with a global `WebSocket` (Node.js 22+), or pass `createSocket`.

### Websocket mode on serverless (Vercel)

A serverless function can't hold a connection open, so the adapter provides a transient listener, like Slack's `startSocketModeListener` and Discord's `startGatewayListener`:

1. A cron job starts the listener every few minutes.
2. The listener connects for `durationMs`, acks each event, and forwards it to your webhook route with the `x-webex-websocket-token` header.
3. Your webhook route hands it to `handleWebhook` as usual, which checks the header against `webSocketForwardingSecret` and handles the event.

Leave `mode` at `"webhook"` for this, so `initialize()` doesn't open a second, long-lived connection. Register no Webex webhook.

```ts
// app/api/webex/websocket/route.ts
import { after } from "next/server";
import { bot } from "@/lib/bot";

export const maxDuration = 800;

export async function GET(request: Request) {
  if (request.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`) {
    return new Response("Unauthorized", { status: 401 });
  }

  await bot.initialize();
  const webex = bot.getAdapter("webex");

  return webex.startWebSocketListener(
    { waitUntil: (task: Promise<unknown>) => after(() => task) },
    600_000, // 10 minutes
    undefined, // optional AbortSignal
    `https://${process.env.VERCEL_URL}/api/webhooks/webex`
  );
}
```

```json
// vercel.json
{
  "crons": [{ "path": "/api/webex/websocket", "schedule": "*/9 * * * *" }]
}
```

The 9-minute schedule overlaps the 10-minute listener, so there is no gap. While two listeners overlap, both get each event. The adapter handles each message and card action once by claiming its id in Chat state for 10 minutes; that works only when the webhook route's instances share a state adapter such as Redis (an in-memory state per instance doesn't deduplicate). A forward that fails with a network error, 429 or 5xx is retried twice, and the listener finishes its forwards before it stops. Set `WEBEX_WEBSOCKET_FORWARDING_SECRET` to a random string; without it the bot token is the shared secret. Without `webhookUrl` the listener handles events itself, in the function that runs it.

## Features

- Mentions and DMs
- Rich text (bold, italic, code, links) via Markdown
- Adaptive Cards (buttons, selects, radio selects, fields, sections)
- Modals (form cards with submit/close actions)
- File uploads (single file per message)
- Thread support (parentId-based threading)
- Streaming replies within Webex's 10-edit limit
- `getUser(personId)` (call it on the adapter: `chat.getUser()` can't route Webex IDs)
- Attachments survive Chat's `queue` / `debounce` / `burst` concurrency strategies
- `thread.channelVisibility` (see "Channel visibility" below)
- Webhook signature verification (HMAC-SHA1)

### Direct messages

A 1:1 conversation has one thread ID: the one `openDM(personId)` returns. Incoming DMs, card actions and modals in a DM, and the bot's own DM messages all use it, so thread state and subscriptions set on an `openDM()` thread apply to the person's replies. The `chat` SDK sends DMs to `onDirectMessage` handlers when you register any, even in a subscribed thread; otherwise they arrive as `onSubscribedMessage` or `onNewMention`.

Webex needs the DM's room ID for edits and history. The adapter stores it in Chat state for every instance to read (`webex:dm-room:<personId>`, kept for 30 days after the DM was last active), and asks Webex for it when the entry is missing. As with Chat's own keys, if several bots share one state store, give each its own `keyPrefix`.

### Channel visibility

`thread.channelVisibility` (Chat's `adapter.getChannelVisibility(threadId)`) tells handlers who can read a conversation:

| Value | When |
| --- | --- |
| `"external"` | Someone from another Webex organization than the bot's has posted or clicked a card there (checked first) |
| `"private"` | A DM with someone from the bot's organization, or a group space that isn't public |
| `"workspace"` | A public space: anyone in its organization can find and join it (Webex's `isPublic`) |
| `"unknown"` | The adapter hasn't seen the room, or last looked it up more than a day ago |

Before an incoming message or card action reaches your handlers, the adapter looks the room up once (`GET /rooms/{id}`) and caches its type and `isPublic` in Chat state for a day (`webex:room:<roomId>`). `fetchThread` and `fetchChannelInfo` refresh it. If the lookup fails, the event is still delivered and the value is `"unknown"`. A room is marked `"external"` under its own key (`webex:room-external:<roomId>`) for 30 days after the bot last saw someone from another organization there, so refreshing the room's info doesn't clear it. `"external"` only reflects people the bot has seen: a space someone from another organization joined but hasn't written in yet still reads as `"private"` or `"workspace"`.

### Errors

Webex API and validation failures throw the adapter's error classes, exported from this package: `ValidationError`, `AuthenticationError`, `PermissionError`, `ResourceNotFoundError`, `AdapterRateLimitError` (with `retryAfter`) and `NetworkError`. They extend `AdapterError` and carry the same `name` and `code` values as the classes in `@chat-adapter/shared`. Branch on `error.code` (for example `"RATE_LIMITED"`) if you mix adapters. Unsupported features (`addReaction`, `removeReaction`) throw `chat`'s `NotImplementedError` instead.

### Limitations

- Reactions are not supported by Webex bot tokens — `addReaction` / `removeReaction` throw `NotImplementedError`
- Typing indicators are not available in the Webex Messaging API
- Only one file upload per message is supported
- Cards and file uploads cannot be combined in the same message
- Messages with files can't be edited, and Webex allows at most 10 edits per message. When Webex rejects an edit with a `400`, `editMessage` throws `ValidationError` with Webex's reason. Text and card messages can be edited (including text ⇄ card), but Webex clients don't send button or form submits from a card that was edited (see #9), so post interactive cards as new messages
- Modal `{ action: "update" }` responses post the updated form as a new card in the same thread (same `viewId`) and then delete the old one, so the form stays submittable

## Development

```bash
npm ci
npm run ci              # lint, typecheck, tests with coverage, build, publint
npm run test:unit       # fast unit tests in src/
npm run test:integration
scripts/consumer-compat.sh minimum   # packed package + chat@<peer minimum>, npm resolves the rest
scripts/consumer-compat.sh latest    # same against the newest chat on npm
```

Integration tests in `test/integration/` run the real `Chat` runtime and adapter
against a stateful in-memory fake of the Webex REST API (`fake-webex-api.ts`),
installed as the global `fetch`. Webhooks are signed exactly like Webex signs
them, so the tests cover signature checks, message hydration, threading, DMs,
cards, modals, file uploads, pagination and error mapping without network access.

The fake is kept honest by recordings of the real Webex API in
`test/integration/fixtures/webex/`: `webex-recorded.test.ts` replays every
recorded request against the fake (same status and error message as real Webex)
and feeds the recorded webhooks through the adapter. The recordings hold no
tokens or signatures, and IDs and emails are replaced by placeholders. To
record them again with a test bot and a test space:

```bash
WEBEX_BOT_TOKEN=… WEBEX_ROOM_ID=… node scripts/record-webex-fixtures.mjs
```

Add `--webhooks <public URL>` (for example an ngrok tunnel to `--port`, default
8787) to also record the interactive scenarios, which ask a person in the space
to act in a Webex client: mention the bot (`webhook-mention`), submit a card
(`webhook-card-submit`), then press Send on the edited card and on its
replacement (`edited-card-submit`).

`consumer-compat.sh` installs the packed tarball into an empty project like a
user would and runs the same integration suite against the built package. The
`Compat` workflow runs it weekly, on dependency changes and on demand, and opens
an issue when a scheduled run fails, so new `chat` releases are noticed early
without making unrelated PRs fail.

### End-to-end tests against real Webex

`npm run test:e2e` checks the released behaviour end to end before a release.
Nothing is mocked: it builds the package, runs the built `dist/` inside a real
`Chat`, registers real webhooks that reach a local server through a public
tunnel, and plays the human side with a real Webex user. It then runs the
websocket suite (`npm run test:e2e:websocket` runs only that), which needs no
tunnel and registers no webhooks.

```bash
cp .env.example .env    # fill in WEBEX_BOT_TOKEN and WEBEX_USER_TOKEN
npm run test:e2e
```

You need:

- a test bot token (`WEBEX_BOT_TOKEN`);
- a token of a real Webex user who is not the bot (`WEBEX_USER_TOKEN`); a
  personal access token from
  [developer.webex.com](https://developer.webex.com/docs/getting-started)
  works for 12 hours;
- a public URL: either [ngrok](https://ngrok.com/download) installed and
  authenticated (the suite starts it), or `WEBEX_E2E_PUBLIC_URL` pointing at
  `WEBEX_E2E_PORT` on this machine.

The suite creates a group space with the bot and the user (or uses
`WEBEX_E2E_ROOM_ID`), registers `messages` and `attachmentActions` webhooks
with a random secret, and removes the webhooks afterwards. A space it created
is deleted. An existing `WEBEX_E2E_ROOM_ID` space is never deleted; instead the
suite deletes the messages the bot or the user posted there (or in their DM)
since the run started, so use a space nobody else posts in as either account.
It looks at the newest 200 messages of the space and one page of the DM, so a
very long run can leave older messages behind. `WEBEX_E2E_KEEP=1` keeps the messages
(and a created space) for inspection.

| File | Covers |
| --- | --- |
| `messaging.e2e.ts` | identity discovery, mentions, thread replies, subscriptions, own-message filtering, markdown / emoji / AST / card posts, edits (text ↔ card, thread replies, the 10-edit limit), deletes, streaming, typing, reactions |
| `direct-messages.e2e.ts` | DMs to the bot, replies, `openDM`, editing and deleting in a DM, DM history |
| `cards-and-modals.e2e.ts` | button and select actions, modal open / submit / validation errors / update / cancel |
| `files.e2e.ts` | bot uploads, user uploads fetched by the bot, edit and multi-file rejections |
| `history.e2e.ts` | `fetchMessage`, thread and channel pages in both directions, `listThreads`, `fetchThread`, `fetchChannelInfo` |
| `errors-security.e2e.ts` | webhook signature checks on the public endpoint, auth and not-found errors |
| `websocket.e2e.ts` | websocket mode and the serverless listener: mentions, DMs, card actions, ids matching webhook deliveries, own messages skipped, `405` for plain webhooks, forwarding, device cleanup (own suite, `vitest.e2e-websocket.config.ts`) |
| `full-journey.e2e.ts` | one conversation end to end: formatted mention, subscribe, card, button, modal (errors, submit), streamed reply, subscribed follow-up, edit, history, unsubscribe, DM hand-off with a file, delete |

In group spaces, a bot receives only the messages that mention it and can
list only those, so every message the user writes there mentions the bot.

## License

MIT
