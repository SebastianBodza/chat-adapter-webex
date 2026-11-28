# @bitbasti/chat-adapter-webex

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
