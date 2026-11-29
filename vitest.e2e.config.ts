import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/**
 * Real-Webex end-to-end suite (`npm run test:e2e`, see `.env.example`).
 *
 * Tests import `@bitbasti/chat-adapter-webex`, which resolves to the built
 * `dist/`, so the run verifies the package that would be published.
 */
export default defineConfig({
  resolve: {
    alias: {
      "@bitbasti/chat-adapter-webex": fileURLToPath(new URL("./dist/index.js", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    include: ["test/e2e/**/*.e2e.ts"],
    // Websocket mode has its own suite and setup (`vitest.e2e-websocket.config.ts`).
    exclude: ["test/e2e/websocket.e2e.ts"],
    globalSetup: ["test/e2e/global-setup.ts"],
    // One webhook server, one tunnel and one space: run files one after another.
    fileParallelism: false,
    sequence: { concurrent: false },
    testTimeout: 180_000,
    hookTimeout: 180_000,
    retry: 0,
  },
});
