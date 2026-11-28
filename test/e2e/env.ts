/**
 * Reads the e2e settings from the environment and `.env` (see `.env.example`).
 */
import { existsSync } from "node:fs";

export interface E2EEnv {
  botToken: string;
  keep: boolean;
  port: number;
  publicUrl?: string;
  roomId?: string;
  timeoutMs: number;
  userToken: string;
}

let loaded = false;

export function readEnv(): E2EEnv {
  const envFile = new URL("../../.env", import.meta.url);
  if (!loaded && existsSync(envFile)) {
    process.loadEnvFile(envFile);
  }
  loaded = true;

  const missing = ["WEBEX_BOT_TOKEN", "WEBEX_USER_TOKEN"].filter((name) => !process.env[name]);
  if (missing.length > 0) {
    throw new Error(
      `Missing ${missing.join(" and ")}. Copy .env.example to .env and fill it in (see the README, "End-to-end tests").`
    );
  }

  return {
    botToken: process.env.WEBEX_BOT_TOKEN as string,
    userToken: process.env.WEBEX_USER_TOKEN as string,
    roomId: process.env.WEBEX_E2E_ROOM_ID || undefined,
    publicUrl: process.env.WEBEX_E2E_PUBLIC_URL?.replace(/\/+$/, "") || undefined,
    port: Number(process.env.WEBEX_E2E_PORT || 8787),
    timeoutMs: Number(process.env.WEBEX_E2E_TIMEOUT_MS || 60_000),
    keep: process.env.WEBEX_E2E_KEEP === "1",
  };
}
