/**
 * Global setup for the websocket suite (`vitest.e2e-websocket.config.ts`): the
 * same identities and space as the webhook suite, but no tunnel and no
 * webhooks, since the bot connects out to Webex.
 */
import type { TestProject } from "vitest/node";
import { prepare } from "./global-setup";

export default function setup(project: TestProject): Promise<() => Promise<void>> {
  return prepare(project, { webhooks: false });
}
