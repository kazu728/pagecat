import type { CDPSession } from "puppeteer-core";
import { retryThroughHandover } from "./handover.ts";
import type { Scroll } from "./page.ts";

const FORMAT = { format: "png" } as const;
const STALL_MS = 1000;

export interface ScreencastHandlers {
  frame(pngBase64: string, scroll: Scroll): Promise<void>;
  fits(pngBase64: string): boolean;
  stalled(): void;
}

/**
 * Chrome now and then stops sending frames of the viewport's size while the page goes on drawing:
 * it sends none at all, or, after a new window, frames of the headless window's own size. Nothing
 * tells the first from a page that has not changed, so a stall is reported when no frame that fits
 * comes within STALL_MS of something pagecat did to the page, or of a frame that did not fit.
 */
export class Screencast {
  private readonly session: CDPSession;
  private readonly handlers: ScreencastHandlers;
  private handling = 0;
  private awaited = false;
  private check: ReturnType<typeof setTimeout> | null = null;
  private turn: Promise<void> = Promise.resolve();

  constructor(session: CDPSession, handlers: ScreencastHandlers) {
    this.session = session;
    this.handlers = handlers;
    session.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
      this.handling++;
      this.awaited = !handlers.fits(data);
      if (!this.awaited) this.cancelCheck();
      const done = () => {
        this.handling--;
        session.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
        if (this.awaited) this.scheduleCheck();
      };
      handlers.frame(data, { x: metadata.scrollOffsetX, y: metadata.scrollOffsetY }).then(done, done);
    });
  }

  start(): Promise<void> {
    return this.restart(async () => {});
  }

  restart(between: () => Promise<void>): Promise<void> {
    return this.inTurn(async () => {
      await this.session.send("Page.stopScreencast");
      try {
        await between();
      } finally {
        await this.begin();
      }
    });
  }

  expectFrame(): void {
    this.awaited = true;
    this.scheduleCheck();
  }

  private scheduleCheck(): void {
    if (this.handling > 0) return;
    this.check ??= setTimeout(() => {
      this.check = null;
      this.awaited = false;
      this.handlers.stalled();
    }, STALL_MS).unref();
  }

  private cancelCheck(): void {
    if (this.check) clearTimeout(this.check);
    this.check = null;
  }

  private async begin(): Promise<void> {
    await retryThroughHandover(this.session, () => this.session.send("Page.startScreencast", FORMAT));
  }

  private inTurn(step: () => Promise<void>): Promise<void> {
    const run = this.turn.then(step);
    this.turn = run.catch(() => {});
    return run;
  }
}
