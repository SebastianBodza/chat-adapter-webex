import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/**
 * Real-Webex end-to-end suite for websocket mode (`npm run test:e2e:websocket`).
 * Like `vitest.e2e.config.ts`, but no tunnel and no webhooks: the bot connects
 * out to Webex, so it needs only the tokens.
 */
export default defineConfig({
  resolve: {
    alias: {
      "@bitbasti/chat-adapter-webex": fileURLToPath(new URL("./dist/index.js", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    include: ["test/e2e/websocket.e2e.ts"],
    globalSetup: ["test/e2e/global-setup-websocket.ts"],
    fileParallelism: false,
    sequence: { concurrent: false },
    testTimeout: 180_000,
    hookTimeout: 180_000,
    retry: 0,
  },
});
