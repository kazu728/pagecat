import { setTimeout as sleep } from "node:timers/promises";
import type { CDPSession } from "puppeteer-core";

const RETRY_MS = 10;
const RETRY_MAX_MS = 1000;

export async function retryThroughHandover<T>(session: CDPSession, send: () => Promise<T>): Promise<T | null> {
  for (let wait = RETRY_MS; !session.detached; wait = Math.min(2 * wait, RETRY_MAX_MS)) {
    try {
      return await send();
    } catch {
      await sleep(wait);
    }
  }
  return null;
}
