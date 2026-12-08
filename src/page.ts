import { fileURLToPath, pathToFileURL } from "node:url";
import type { CDPSession, Dialog, Page as BrowserPage, Protocol } from "puppeteer-core";
import type { FrameGeometry } from "./geometry.ts";
import { retryThroughHandover } from "./handover.ts";
import type { KeyEvent, MouseEvent } from "./input.ts";
import { reportLayout, restoreScroll, stepSelectByArrows, stopBounce, takeThemeKey } from "./page-scripts.ts";
import { pngFits } from "./png.ts";
import { Screencast } from "./screencast.ts";

const WORLD = "pagecat";
const RESTORE_QUIET_MS = 3000;
const THEME_KEY_BINDING = "__pagecatThemeKey";
const LAYOUT_BINDING = "__pagecatLayout";
const LAYOUT_RESCAN_MS = 100;
// Chrome on macOS draws its scrollbar over the page's right edge, 15 CSS px wide with the pointer on it.
const OVERLAY_SCROLLBAR_CSS = 16;

type Theme = "light" | "dark";

export type DialogType = Protocol.Page.DialogType;

const ACCEPTED_DIALOGS: ReadonlySet<DialogType> = new Set(["alert", "beforeunload"]);

export interface Scroll {
  readonly x: number;
  readonly y: number;
}

export type Box = readonly [x: number, y: number, width: number, height: number];

export interface PageLayout extends Scroll {
  readonly maxScrollY: number;
  readonly layers: readonly Box[];
  readonly layersMove: boolean;
  readonly scrollers: readonly Box[];
  readonly generation: string;
}

export interface PageEvents {
  frame(pngBase64: string, scroll: Scroll): Promise<void>;
  layout?(layout: PageLayout): void;
  blocked(url: string): void;
  navigated(url: string): void;
  dialog(type: DialogType, message: string): void;
  following(on: boolean): void;
}

const isFile = (url: string) => url.startsWith("file:");

export function filePath(url: string): string | null {
  try {
    return fileURLToPath(url);
  } catch {
    return null;
  }
}

export interface Shell {
  html: string;
  contentSecurityPolicy: string;
  followingBinding: string;
  fill(page: BrowserPage): Promise<boolean>;
}

function fulfillment({ html, contentSecurityPolicy }: Shell): Omit<Protocol.Fetch.FulfillRequestRequest, "requestId"> {
  return {
    responseCode: 200,
    responseHeaders: [
      { name: "Content-Type", value: "text/html; charset=utf-8" },
      { name: "Content-Security-Policy", value: contentSecurityPolicy },
    ],
    body: Buffer.from(html).toString("base64"),
  };
}

async function guardNavigation(
  page: BrowserPage,
  session: CDPSession,
  shows: (url: string) => boolean,
  shell: Shell | null,
  blocked: (url: string) => void,
  closed: () => void,
): Promise<void> {
  const browser = await page.browser().target().createCDPSession();
  const { targetInfo } = await session.send("Target.getTargetInfo");
  const { frameTree } = await session.send("Page.getFrameTree");
  const mainFrameId = frameTree.frame.id;
  const popups = new Set<string>();
  let served = false;

  browser.on("Fetch.requestPaused", ({ requestId, frameId, request }) => {
    const main = frameId === mainFrameId;
    const allowed = main ? shows(request.url) && !served : !popups.has(frameId);
    const reply = () => {
      if (!allowed) return browser.send("Fetch.failRequest", { requestId, errorReason: "Aborted" });
      if (!main || !shell) return browser.send("Fetch.continueRequest", { requestId });
      served = true;
      return browser.send("Fetch.fulfillRequest", { requestId, ...fulfillment(shell) });
    };
    if (main && !allowed) blocked(request.url);
    reply().catch(() => {});
  });

  browser.on("Target.targetCreated", ({ targetInfo: opened }) => {
    if (opened.openerId !== targetInfo.targetId) return;
    popups.add(opened.targetId);
    closePopup(browser, opened.targetId).catch(() => {}).then(closed);
  });

  session.on("Page.windowOpen", ({ url }) => {
    if (shows(url)) session.send("Page.navigate", { url }).catch(() => {});
    else blocked(url);
  });

  await browser.send("Fetch.enable", { patterns: [{ urlPattern: "*", resourceType: "Document" }] });
  await browser.send("Target.setDiscoverTargets", { discover: true });
}

async function closePopup(browser: CDPSession, targetId: string): Promise<void> {
  // Puppeteer holds every new page until it has set it up. Closing a popup it still holds leaves
  // the page that opened it frozen, so release it first.
  const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
  await browser.connection()?.session(sessionId)?.send("Runtime.runIfWaitingForDebugger");
  await browser.send("Target.closeTarget", { targetId });
}

function closeDialog(dialog: Dialog, events: PageEvents): void {
  const reply = ACCEPTED_DIALOGS.has(dialog.type()) ? dialog.accept() : dialog.dismiss();
  reply.catch(() => {});
  events.dialog(dialog.type(), dialog.message());
}

export class Page {
  private readonly page: BrowserPage;
  private readonly session: CDPSession;
  private readonly shell: Shell | null;
  private geometry: FrameGeometry;
  private theme: Theme = "light";
  private document = "";
  private kept: { path: string; script: Promise<string | null> } | null = null;
  private readonly screencast: Screencast;

  private constructor(
    page: BrowserPage,
    session: CDPSession,
    shell: Shell | null,
    geometry: FrameGeometry,
    frame: PageEvents["frame"],
  ) {
    this.page = page;
    this.session = session;
    this.shell = shell;
    this.geometry = geometry;
    this.screencast = new Screencast(session, {
      frame,
      fits: (png) => pngFits(png, this.geometry),
      stalled: () => void this.refresh().catch(() => {}),
    });
  }

  static async open(
    browserPage: BrowserPage,
    path: string,
    shell: Shell | null,
    geometry: FrameGeometry,
    events: PageEvents,
  ): Promise<Page> {
    const session = await browserPage.createCDPSession();
    const page = new Page(browserPage, session, shell, geometry, (png, scroll) => events.frame(png, scroll));
    session.on("Page.frameNavigated", ({ frame }) => {
      if (frame.parentId) return;
      page.document = frame.unreachableUrl ?? frame.url;
      events.navigated(page.document);
    });
    browserPage.on("dialog", (dialog) => closeDialog(dialog, events));
    await session.send("Page.enable");
    const shows = shell ? (url: string) => filePath(url) === path : isFile;
    await guardNavigation(browserPage, session, shows, shell, (url) => events.blocked(url), () => void page.refresh().catch(() => {}));
    session.on("Runtime.bindingCalled", ({ name, payload }) => {
      if (name === THEME_KEY_BINDING) page.setTheme(page.theme === "light" ? "dark" : "light").catch(() => {});
      if (name === LAYOUT_BINDING) events.layout?.(JSON.parse(payload) as PageLayout);
    });
    await session.send("Runtime.enable");
    const scripts = [`(${takeThemeKey})("${THEME_KEY_BINDING}")`, `(${stepSelectByArrows})()`, `(${stopBounce})()`];
    await session.send("Runtime.addBinding", { name: THEME_KEY_BINDING, executionContextName: WORLD });
    if (events.layout) {
      await session.send("Runtime.addBinding", { name: LAYOUT_BINDING, executionContextName: WORLD });
      scripts.push(`(${reportLayout})("${LAYOUT_BINDING}", ${LAYOUT_RESCAN_MS}, ${OVERLAY_SCROLLBAR_CSS})`);
    }
    for (const source of scripts) {
      await session.send("Page.addScriptToEvaluateOnNewDocument", { source, worldName: WORLD });
    }
    if (shell) await browserPage.exposeFunction(shell.followingBinding, (on: boolean) => events.following(on));
    await page.setViewport();
    await page.emulateTheme();
    const { errorText } = await session.send("Page.navigate", { url: pathToFileURL(path).href });
    if (errorText) throw new Error(errorText);
    await page.screencast.start();
    if (shell) await page.fill(shell);
    return page;
  }

  async resize(geometry: FrameGeometry): Promise<void> {
    this.geometry = geometry;
    await this.refresh();
  }

  async setTheme(theme: Theme): Promise<void> {
    this.theme = theme;
    await this.emulateTheme();
    this.screencast.expectFrame();
  }

  async mouse(event: MouseEvent): Promise<void> {
    if (event.type === "mousePressed" || event.type === "mouseWheel") this.forgetScroll();
    await this.session.send("Input.dispatchMouseEvent", event).catch(() => {});
    if (event.type !== "mouseMoved") this.screencast.expectFrame();
  }

  async key(event: KeyEvent): Promise<void> {
    if (event.type !== "keyUp") this.forgetScroll();
    await this.session.send("Input.dispatchKeyEvent", event).catch(() => {});
    this.screencast.expectFrame();
  }

  reload(): Promise<void> {
    return this.shell ? this.fill(this.shell) : this.reloadDocument();
  }

  private async fill(shell: Shell): Promise<void> {
    if (await shell.fill(this.page)) this.screencast.expectFrame();
  }

  private async reloadDocument(): Promise<void> {
    const path = new URL(this.document).pathname;
    let kept = this.kept;
    if (kept?.path !== path) {
      this.forgetScroll();
      kept = this.kept = { path, script: retryThroughHandover(this.session, () => this.keepScroll(path)) };
    }
    await kept.script;
    await retryThroughHandover(this.session, () => this.session.send("Page.reload"));
    this.screencast.expectFrame();
  }

  /** The screencast is restarted because it does not reliably send a frame for a new viewport. */
  private refresh(): Promise<void> {
    return this.screencast.restart(() => this.setViewport());
  }

  private async setViewport(): Promise<void> {
    const { widthCss, heightCss } = this.geometry;
    await this.page.setViewport({ width: widthCss, height: heightCss, deviceScaleFactor: 0 });
  }

  private async emulateTheme(): Promise<void> {
    await this.page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: this.theme }]);
  }

  private async keepScroll(path: string): Promise<string> {
    const { cssLayoutViewport } = await this.session.send("Page.getLayoutMetrics");
    const args = [path, cssLayoutViewport.pageX, cssLayoutViewport.pageY, RESTORE_QUIET_MS].map((a) => JSON.stringify(a));
    const source = `(${restoreScroll})(${args.join()})`;
    const { identifier } = await this.session.send("Page.addScriptToEvaluateOnNewDocument", { source, worldName: WORLD });
    return identifier;
  }

  private forgetScroll(): void {
    const script = this.kept?.script;
    this.kept = null;
    void script?.then((identifier) => {
      if (identifier !== null) this.session.send("Page.removeScriptToEvaluateOnNewDocument", { identifier }).catch(() => {});
    });
  }
}
