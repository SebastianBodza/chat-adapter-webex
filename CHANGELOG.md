# @bitbasti/chat-adapter-webex

## 0.4.0

### Minor Changes

- Websocket mode, so a bot needs no public URL: with `mode: "websocket"`, the bot receives messages and card actions over a websocket it opens to Webex instead of webhooks, like Slack's socket mode. `initialize()` registers a device and connects, and `chat.shutdown()` (the adapter's `disconnect()`) closes the socket, deletes the device and waits up to 10 seconds for handlers still running. Each event is looked up through Webex by id and handled exactly like a webhook. The connection pings every 15 seconds, reconnects with backoff, and registers a new device when Webex refuses the old one. If Webex refuses the bot token on a reconnect, it logs an error and stops. In websocket mode `handleWebhook` answers `405` to plain webhooks. Webex doesn't document this path for bots: it is the device (WDM) and websocket (Mercury) path the Webex apps and SDKs use internally. See "Websocket mode" in the README.
- For serverless functions, `startWebSocketListener(options, durationMs, abortSignal, webhookUrl)` listens for `durationMs` under `options.waitUntil`, acks each event and forwards it to `webhookUrl` with the `x-webex-websocket-token` header, like Slack's `startSocketModeListener` and Discord's `startGatewayListener`. `handleWebhook` accepts forwarded events whose header matches `webSocketForwardingSecret` (`WEBEX_WEBSOCKET_FORWARDING_SECRET`, default: the bot token), in either mode. Events from overlapping listeners are handled once when the webhook route's instances share Chat state (such as Redis); a failed event is released so a redelivery can try again. Failed forwards (network errors, 429, 5xx) are retried, and the listener finishes in-flight events before it stops.
- New options `mode`, `webSocketForwardingSecret`, `devicesUrl`, `deviceName` and `createSocket`; new types `WebexAdapterMode`, `WebexForwardedWebSocketEvent`, `MercuryEvent`, `MercurySocket` and `MercurySocketFactory`.

## 0.3.0

### Minor Changes

- A DM now has one thread ID, whether the bot opened it with `openDM()` or the person wrote first. Incoming DMs, card actions and modals in a DM, and the bot's own DM messages all use the person-based ID that `openDM(personId)` returns. So thread state and subscriptions set on an `openDM()` thread now apply to the person's replies, and the reverse (#28). (The `chat` SDK still sends DMs to `onDirectMessage` handlers when any are registered, before it checks subscriptions.) An incoming DM also stores the person's DM room in Chat state, so editing in that DM works right away; the stored mapping is refreshed daily while the DM is active, and a failed state write is logged without dropping the message. `listThreads` on a DM channel returns that one DM thread instead of one thread per message. See "Direct messages" in the README.

  **Migration:** incoming DMs used to be threaded by the Webex room ID, and their channel ID came from that room too. Thread and channel state stored under those IDs, such as subscriptions to a DM, isn't found under the new IDs; subscribe again from the next message. Room-based DM thread IDs you saved still work for posting, editing and history. DM thread IDs now name the person, so bots that share one state store need separate `keyPrefix`es, as Chat's own subscription, lock and dedupe keys already require.

### Patch Changes

- Streamed replies (`thread.post(asyncIterable)`) no longer end truncated with a `ValidationError` once they stream for more than about five seconds. Chat's built-in post+edit fallback edits every 500 ms, but Webex allows only 10 edits per message. The adapter now implements `stream()`: interim edits come at a doubling interval (from `updateIntervalMs`), at most 8 of them, so the final text always fits. Aborting the stream's `signal` stops it right away, even while the source is waiting for its next chunk, and the message keeps the text received so far. A stream with no text posts nothing and returns a message without an `id`, like the Teams adapter (#33).
- Files in messages handled through Chat's `queue`, `debounce` or `burst` concurrency strategies can be downloaded again. Chat keeps those messages in state as JSON, which drops `fetchData`; the adapter now implements `rehydrateAttachment` to restore it, like the Slack, Teams, Google Chat and Discord adapters (#34).
- People looked up for message authors are now cached in Chat state for 7 days (`webex:person:<id>`), like Slack's and Google Chat's user caches, so new instances and serverless cold starts don't ask `/people` again. The in-memory cache expires entries after the same 7 days and keeps at most 1,000 people. New `getUser(personId)` returns the person's name, email, avatar and bot flag, or `null` when Webex doesn't know the person or the lookup fails (logged as a warning), like Slack's and Google Chat's `getUser`; call it on the adapter (`chat.getAdapter("webex").getUser(id)`), because `chat.getUser()` can't route Webex person IDs (#35).
- `thread.channelVisibility` is no longer always `"unknown"`: the adapter implements `getChannelVisibility`. Non-public spaces and DMs are `"private"`, public spaces (Webex's `isPublic`) `"workspace"`, and a space or DM where someone from another organization than the bot's has posted `"external"`. Incoming webhooks look the room up once before they reach handlers and cache it in Chat state for a day (`webex:room:<id>`); after that the value is `"unknown"` until the room is looked up again. The `"external"` mark is kept for 30 days (`webex:room-external:<id>`). A failed lookup only logs a warning (#36).
- A DM's history, thread info and edits no longer depend on the room being in Chat state. When the stored entry is missing (expired, a new state store, or a DM from before this release), the adapter asks Webex for the person's DM room (`GET /messages/direct`) and stores it (#30).
- A DM where only the bot has written now gets the person-based thread ID from `listThreads` on an instance that hasn't seen it, too: the adapter reads the room's memberships to find the person (#31). The sync `parseMessage` still uses only what is cached.
- If the bot's `/people/me` lookup failed at startup, the adapter never asked again, so it couldn't recognize its own messages until it restarted (Webex sends webhooks for them too) and could answer itself. Webhooks now retry the lookup, at most once a minute and with one request shared by concurrent webhooks. Until it succeeds, DMs keep their room-based thread IDs instead of being filed under the bot.

## 0.2.0

### Minor Changes

- The adapter no longer depends on `@chat-adapter/shared`. Every release of that package pins an exact `chat` version, so apps on any other `chat` version got a second, nested copy of `chat`. The error classes are now exported from this package with the same names, codes and fields: `AdapterError`, `AdapterRateLimitError`, `AuthenticationError`, `NetworkError`, `PermissionError`, `ResourceNotFoundError` and `ValidationError` (#11, #26).
- When a modal submit returns `{ action: "update" }`, the updated form is now posted as a new card in the same thread (same `viewId`) and the old card is deleted. Webex clients send no submit from a card that was edited in place (#9, #24).

### Patch Changes

- `editMessage` now sends the `roomId` that Webex requires on `PUT /messages/{id}`. A 400 on an edit becomes a `ValidationError` that keeps Webex's reason, such as the 10-edit limit (#8, #23).
- Message authors now get their display name and bot flag from Webex's `/people` API (cached per person). Webex message objects carry neither, so `author.fullName` used to be the email and `author.isBot` was `false` even for the bot's own messages.
- New real-Webex end-to-end suite (`npm run test:e2e`) that runs the built package against webexapis.com, including a full conversation journey across mentions, cards, modals, streaming, subscriptions, history, DMs and files.
- Development: TypeScript 6, plus updated vitest, eslint and typescript-eslint.

## 0.1.0

### Minor Changes

- Initial Webex adapter release.
