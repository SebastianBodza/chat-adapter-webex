# @bitbasti/chat-adapter-webex

## Unreleased

### Minor Changes

- A DM now has one thread ID, whether the bot opened it with `openDM()` or the person wrote first. Incoming DMs, card actions and modals in a DM, and the bot's own DM messages all use the person-based ID that `openDM(personId)` returns. So thread state and subscriptions set on an `openDM()` thread now apply to the person's replies, and the reverse (#28). (The `chat` SDK still sends DMs to `onDirectMessage` handlers when any are registered, before it checks subscriptions.) An incoming DM also stores the person's DM room in Chat state, so editing in that DM works right away; the stored mapping is refreshed daily while the DM is active, and a failed state write is logged without dropping the message. `listThreads` on a DM channel returns that one DM thread instead of one thread per message. See "Direct messages" in the README.

  **Migration:** incoming DMs used to be threaded by the Webex room ID, and their channel ID came from that room too. Thread and channel state stored under those IDs, such as subscriptions to a DM, isn't found under the new IDs; subscribe again from the next message. Room-based DM thread IDs you saved still work for posting, editing and history. The stored DM rooms moved from `webex:dm-room:<personId>` to `webex:dm-room:<botId>:<personId>`; the old entries are no longer read and expire on their own, and nothing needs to be copied because the adapter asks Webex for a room it doesn't know.

### Patch Changes

- A DM's history, thread info and edits no longer depend on the room being in Chat state. When the stored entry is missing (expired, a new state store, or a DM from before this release), the adapter asks Webex for the person's DM room (`GET /messages/direct`) and stores it. The stored entry is now keyed by bot as well, so bots that share one state store no longer read each other's DM rooms (#30).
- A DM where only the bot has written now gets the person-based thread ID from `listThreads` and webhooks on an instance that hasn't seen it, too: the adapter reads the room's memberships to find the person (#31). The sync `parseMessage` still uses only what is cached.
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
