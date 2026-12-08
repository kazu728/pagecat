import assert from "node:assert/strict";
import { describe, mock, test } from "node:test";
import { fakePng } from "../support/fake-png.ts";
import { encodePng } from "../support/png.ts";
import { FakeTerminal } from "../support/fake-terminal.ts";
import { HERDR_FILE_TRANSFER_BYTES, resolveFrameGeometry, type FrameGeometry, type ScreenSize } from "../../src/geometry.ts";
import type { KeyEvent, MouseEvent } from "../../src/input.ts";
import type { PageEvents } from "../../src/page.ts";
import { frameEscape, marginsEscape, Terminal } from "../../src/terminal.ts";
import type { Rgb } from "../../src/png.ts";
import { FrameGate, Viewer, type ViewedPage } from "../../src/viewer.ts";

const ESC = "\x1b";
const CELL = { cellWpx: 14, cellHpx: 31 };
const PATH = "/tmp/out/page.html";
const TOP = { x: 0, y: 0 };

const G = resolveFrameGeometry({ cols: 104, rows: 33 }, CELL, 2, null);
const SMALLER = resolveFrameGeometry({ cols: 80, rows: 25 }, CELL, 2, null);

describe("FrameGate", () => {
  test("sends only frames the size of the image, and never the same frame twice in a row", () => {
    const gate = new FrameGate(G);
    const a = fakePng(G.widthPx, G.heightPx, "a");
    const b = fakePng(G.widthPx, G.heightPx, "b");
    assert.equal(gate.accept(fakePng(G.widthPx, G.heightPx - 1, "a")), false);
    assert.equal(gate.accept(fakePng(G.widthPx / 2, G.heightPx / 2, "a")), false);
    assert.equal(gate.accept(a), true);
    assert.equal(gate.accept(a), false);
    assert.equal(gate.accept(b), true);
    assert.equal(gate.accept(a), true);
  });

  test("after a resize, frames of the old size are dropped and the first new one is sent even if it repeats", () => {
    const gate = new FrameGate(G);
    const old = fakePng(G.widthPx, G.heightPx, "a");
    assert.equal(gate.accept(old), true);
    gate.expect(SMALLER);
    assert.equal(gate.accept(old), false);
    const fresh = fakePng(SMALLER.widthPx, SMALLER.heightPx, "a");
    assert.equal(gate.accept(fresh), true);
    assert.equal(gate.accept(fresh), false);
    gate.expect(SMALLER);
    assert.equal(gate.accept(fresh), true);
  });
});

class Deferred<T> {
  resolve!: (value: T) => void;
  reject!: (error: unknown) => void;
  readonly promise = new Promise<T>((resolve, reject) => {
    this.resolve = resolve;
    this.reject = reject;
  });
}

async function until(check: () => boolean): Promise<void> {
  const end = performance.now() + 5000;
  while (!check()) {
    if (performance.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

function setup({
  screen = { cols: 104, rows: 33 } as ScreenSize,
  path = PATH,
  quitKeys = "\x03",
  frameBytes = null,
  tiles = false,
}: { screen?: ScreenSize; path?: string; quitKeys?: string; frameBytes?: number | null; tiles?: boolean } = {}) {
  const state = { screen, shuttingDown: false };
  const writes: string[] = [];
  const frames: string[] = [];
  const opened = new Deferred<ViewedPage>();
  const resizes: { geometry: FrameGeometry; done: Deferred<void> }[] = [];
  const input: (MouseEvent | KeyEvent)[] = [];
  const reloads: Deferred<void>[] = [];
  const failures: unknown[] = [];
  let events: PageEvents | null = null;
  let openedAt: FrameGeometry | null = null;
  const viewer = new Viewer({
    terminal: {
      quitKeys,
      size: () => state.screen,
      write: (s) => void writes.push(s),
      writeAndWait: async (s) => void frames.push(s),
      roundTrip: async () => {},
    },
    cell: CELL,
    path,
    frameBytes,
    tiles,
    open: (geometry, e) => {
      openedAt = geometry;
      events = e;
      return opened.promise;
    },
    isShuttingDown: () => state.shuttingDown,
    fail: (e) => {
      failures.push(e);
      return new Promise<never>(() => {});
    },
  });
  const page: ViewedPage = {
    resize: (geometry) => {
      const done = new Deferred<void>();
      resizes.push({ geometry, done });
      return done.promise;
    },
    mouse: async (event) => void input.push(event),
    key: async (event) => void input.push(event),
    reload: () => {
      const done = new Deferred<void>();
      reloads.push(done);
      return done.promise;
    },
  };
  const settle = () => new Promise((r) => setTimeout(r, 0));
  const resize = (next: ScreenSize) => {
    state.screen = next;
    viewer.resize(CELL);
  };
  const type = (s: string) => {
    const fake = new FakeTerminal();
    const terminal = new Terminal(quitKeys, fake.stdin, fake.stdout);
    terminal.enableInput();
    terminal.onInput((input) => viewer.input(input));
    fake.type(s);
  };
  return {
    viewer,
    state,
    writes,
    frames,
    opened,
    page,
    resizes,
    input,
    reloads,
    failures,
    settle,
    resize,
    type,
    events: () => events!,
    openedAt: () => openedAt!,
  };
}

describe("Viewer", () => {
  test("opens the page at the measured size and shows the file name on the last row", () => {
    const t = setup();
    assert.deepEqual(t.openedAt(), resolveFrameGeometry({ cols: 104, rows: 33 }, CELL, 2, null));
    assert.ok(t.writes.join("").includes(`${ESC}[33;1H${ESC}[7mpage.html`));
  });

  test("a frame reaches the terminal only if it fits and is new, and every frame is released back", async () => {
    const t = setup();
    const g = t.openedAt();
    const fits = fakePng(g.widthPx, g.heightPx, "a");
    await t.events().frame(fakePng(g.widthPx + 2, g.heightPx, "a"), TOP);
    await t.events().frame(fits, TOP);
    await t.events().frame(fits, TOP);
    await t.events().frame(fakePng(g.widthPx, g.heightPx, "b"), TOP);
    assert.equal(t.frames.length, 2);
    t.state.shuttingDown = true;
    await t.events().frame(fakePng(g.widthPx, g.heightPx, "c"), TOP);
    assert.equal(t.frames.length, 2);
  });

  test("a stopped navigation is named on the status line, a file by its path from the one on display", () => {
    const t = setup();
    for (const [url, name] of [
      ["https://example.com/", "https://example.com/"],
      ["file:///tmp/out/a%20b.txt?x#y", "a b.txt"],
      ["file:///tmp/other.txt", "../other.txt"],
      ["file:///tmp/out/", "."],
      ["file://otherhost/x", "file://otherhost/x"],
    ] as const) {
      t.events().blocked(url);
      assert.ok(t.writes.at(-1)!.includes(`page.html  blocked ${name} `), name);
    }
  });

  test("the status line names every key that quits", () => {
    for (const [quitKeys, hint] of [
      ["\x03", " Ctrl-C:quit"],
      ["\x03q", " Ctrl-C/q:quit"],
    ] as const) {
      assert.ok(setup({ quitKeys }).writes.at(-1)!.endsWith(`${hint}${ESC}[0m`));
    }
  });

  test("a dialog is named on the status line by its type and its text, on one line and without control characters", () => {
    const t = setup();
    t.events().dialog("confirm", `Delete\n\t${ESC}[31mall\u009b2J?\r\n`);
    const line = t.writes.at(-1)!;
    assert.ok(line.includes(`${ESC}[7mpage.html  confirm: Delete ?[31mall?2J? `));
    assert.doesNotMatch(line, /[\t\n\r\u0080-\u009f]|\x1b\[31m/);
    t.events().dialog("beforeunload", "");
    assert.ok(t.writes.at(-1)!.includes(`${ESC}[7mpage.html  beforeunload `));
  });

  test("a long dialog text is cut at the width of the pane", () => {
    const t = setup({ screen: { cols: 30, rows: 33 } });
    t.events().dialog("alert", "x".repeat(100));
    assert.ok(t.writes.at(-1)!.endsWith(`${ESC}[7mpage.html  alert: ${"x".repeat(12)}${ESC}[0m`));
  });

  test("the status line names the file on display once the page moves to another", () => {
    const t = setup();
    t.events().navigated("file:///tmp/out/next%20step.html");
    assert.ok(t.writes.at(-1)!.includes(`${ESC}[7mnext step.html `));
    t.events().navigated("about:blank");
    assert.ok(t.writes.at(-1)!.includes(`${ESC}[7mabout:blank `));
  });

  test("resizes made while the page opens are applied once, at the latest size", async () => {
    const t = setup();
    t.resize({ cols: 90, rows: 30 });
    t.resize({ cols: 80, rows: 25 });
    assert.ok(t.writes.at(-1)!.startsWith(`${ESC}[2J${ESC}[25;1H`));
    t.opened.resolve(t.page);
    await t.settle();
    assert.deepEqual(t.resizes.map((r) => [r.geometry.cols, r.geometry.rows]), [[80, 24]]);
  });

  test("a resize during a restart is applied after it, even back to the size before", async () => {
    const t = setup();
    t.opened.resolve(t.page);
    const first = t.openedAt();
    t.resize({ cols: 80, rows: 25 });
    await t.settle();
    t.resize({ cols: 104, rows: 33 });
    t.resizes[0]!.done.resolve();
    await t.settle();
    assert.deepEqual(t.resizes.map((r) => r.geometry), [resolveFrameGeometry({ cols: 80, rows: 25 }, CELL, 2, null), first]);
    await t.events().frame(fakePng(first.widthPx, first.heightPx, "a"), TOP);
    assert.equal(t.frames.length, 1);
  });

  test("a resize that keeps the image's size restarts nothing and only moves the status line", async () => {
    const t = setup({ screen: { cols: 104, rows: 33 } });
    t.opened.resolve(t.page);
    t.resize({ cols: 104, rows: 34 });
    await t.settle();
    assert.deepEqual(t.resizes, []);
    assert.ok(t.writes.at(-1)!.startsWith(`${ESC}[33;1H${ESC}[J${ESC}[34;1H${ESC}[7mpage.html`));
  });

  const WHITE: Rgb = [255, 255, 255];
  const DARK: Rgb = [13, 17, 23];
  const FULL_SCREEN = { screen: { cols: 209, rows: 65 }, frameBytes: HERDR_FILE_TRANSFER_BYTES };
  const margins = (cols: number, background: Rgb) =>
    marginsEscape(resolveFrameGeometry({ cols, rows: 65 }, CELL, 2, HERDR_FILE_TRANSFER_BYTES), background);

  const solid = ({ widthPx, heightPx }: FrameGeometry, color: Rgb) => encodePng(widthPx, heightPx, () => color);

  test("a frame comes with margins in the color of its left edge", async () => {
    const t = setup(FULL_SCREEN);
    await t.events().frame(solid(t.openedAt(), WHITE), TOP);
    assert.ok(t.frames.at(-1)!.includes(margins(209, WHITE)));
    await t.events().frame(solid(t.openedAt(), DARK), TOP);
    assert.ok(t.frames.at(-1)!.includes(margins(209, DARK)));
  });

  test("frames are drawn in the order they come, however long their colors take to read", async () => {
    const t = setup(FULL_SCREEN);
    const g = t.openedAt();
    const noisy = encodePng(g.widthPx, g.heightPx, (x, y) => [(x * 7919 + y * 104729) & 0xff, (x * y) & 0xff, (x ^ y) & 0xff]);
    const plain = solid(g, DARK);
    await Promise.all([t.events().frame(noisy, TOP), t.events().frame(plain, TOP)]);
    assert.deepEqual(t.frames.map((frame) => frame === frameEscape(plain, g, DARK)), [false, true]);
  });

  test("a resize that keeps the image's size and place repaints the margins, without drawing it again", async () => {
    const t = setup(FULL_SCREEN);
    t.opened.resolve(t.page);
    await t.events().frame(solid(t.openedAt(), DARK), TOP);
    t.resize({ cols: 210, rows: 65 });
    await t.settle();
    assert.ok(t.writes.at(-1)!.includes(margins(210, DARK)));
    assert.deepEqual([t.frames.length, t.resizes.length], [1, 0]);
  });

  test("a resize that only moves the image draws the last frame in its new place, without the page", async () => {
    const t = setup(FULL_SCREEN);
    t.opened.resolve(t.page);
    const dark = solid(t.openedAt(), DARK);
    await t.events().frame(dark, TOP);
    t.resize({ cols: 211, rows: 65 });
    await until(() => t.frames.length === 2);
    assert.ok(!t.writes.at(-1)!.includes(`${ESC}[2J`));
    assert.equal(t.resizes.length, 0);
    const moved = resolveFrameGeometry({ cols: 211, rows: 65 }, CELL, 2, HERDR_FILE_TRANSFER_BYTES);
    assert.equal(t.frames.at(-1), frameEscape(dark, moved, DARK));
  });

  test("a resize that only moves the image, while a frame waits to be drawn, ends on that frame", async () => {
    const t = setup(FULL_SCREEN);
    t.opened.resolve(t.page);
    await t.events().frame(solid(t.openedAt(), DARK), TOP);
    const white = solid(t.openedAt(), WHITE);
    void t.events().frame(white, TOP);
    t.resize({ cols: 211, rows: 65 });
    await until(() => t.frames.length === 3);
    const moved = resolveFrameGeometry({ cols: 211, rows: 65 }, CELL, 2, HERDR_FILE_TRANSFER_BYTES);
    assert.equal(t.frames.at(-1), frameEscape(white, moved, WHITE));
  });

  test("a resize that leaves margins where there were none draws the last frame again with their color", async () => {
    const t = setup();
    t.opened.resolve(t.page);
    const dark = solid(t.openedAt(), DARK);
    await t.events().frame(dark, TOP);
    assert.ok(!t.frames.at(-1)!.includes(`${ESC}[48;2;`));
    t.resize({ cols: 104, rows: 34 });
    await until(() => t.frames.length === 2);
    assert.equal(t.resizes.length, 0);
    assert.equal(t.frames.at(-1), frameEscape(dark, resolveFrameGeometry({ cols: 104, rows: 34 }, CELL, 2, null), DARK));
  });

  test("a resize that changes the image's size clears it and asks the page for a frame of the new size", async () => {
    const t = setup(FULL_SCREEN);
    t.opened.resolve(t.page);
    await t.events().frame(solid(t.openedAt(), DARK), TOP);
    t.resize({ cols: 209, rows: 67 });
    await t.settle();
    assert.ok(t.writes.at(-1)!.startsWith(`${ESC}[2J`));
    assert.equal(t.resizes.length, 1);
  });

  test("keys and clicks go to the page once it is open, the click in CSS px", async () => {
    const t = setup();
    t.type(`a${ESC}[<0;100;60M`);
    t.opened.resolve(t.page);
    await t.settle();
    t.type(`b\r${ESC}[<0;100;60M${ESC}[<0;100;60m`);
    assert.deepEqual(t.input, [
      { type: "keyDown", key: "b", text: "b" },
      { type: "keyUp", key: "b" },
      { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
      { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 },
      { type: "mousePressed", x: 50, y: 30, button: "left", buttons: 1, clickCount: 1 },
      { type: "mouseMoved", x: 50, y: 30, button: "left", buttons: 1 },
      { type: "mouseReleased", x: 50, y: 30, button: "left", buttons: 0, clickCount: 1 },
    ]);
  });

  test("with tiles, a notch moves the page on the screen at once and still reaches the page, and no frame is drawn whole", async () => {
    const t = setup({ screen: { cols: 20, rows: 8 }, tiles: true });
    t.opened.resolve(t.page);
    await t.settle();
    const { widthPx, heightPx } = t.openedAt();
    t.events().layout!({ x: 0, y: 0, maxScrollY: 1000, layers: [], layersMove: false, scrollers: [], generation: "a" });
    await t.events().frame(encodePng(widthPx, heightPx, (x, y) => [x % 256, y % 256, 0]), TOP);
    await until(() => t.writes.some((data) => data.includes("_Ga=p,")));
    const placed = t.writes.length;
    t.type(`${ESC}[<65;40;30M`);
    assert.ok(t.writes.slice(placed).some((data) => data.includes("_Ga=p,")));
    await until(() => t.input.some((event) => event.type === "mouseWheel"));
    assert.deepEqual(t.frames, []);
  });

  test("without tiles, the page is not asked for its layout", () => {
    assert.equal(setup().events().layout, undefined);
  });

  test("the status line says follow while the page follows the end, until the page moves to another document", () => {
    const t = setup({ path: "/tmp/docs/README.md" });
    t.events().following(true);
    assert.ok(t.writes.at(-1)!.includes(`${ESC}[7mREADME.md  follow `));
    t.events().following(false);
    assert.ok(t.writes.at(-1)!.includes(`${ESC}[7mREADME.md `));
    assert.ok(!t.writes.at(-1)!.includes("follow"));
    t.events().following(true);
    t.events().navigated("file:///tmp/docs/guide.html");
    assert.ok(t.writes.at(-1)!.includes(`${ESC}[7mguide.html `));
    assert.ok(!t.writes.at(-1)!.includes("follow"));
  });

  test("the wheel scrolls by the cell size of the latest resize", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const t = setup();
      t.opened.resolve(t.page);
      await Promise.resolve();
      t.viewer.resize({ cellWpx: 10, cellHpx: 20 });
      t.type(`${ESC}[<65;10;10M`);
      mock.timers.tick(16);
      assert.deepEqual(t.input, [{ type: "mouseWheel", x: 5, y: 5, deltaX: 0, deltaY: 10 }]);
    } finally {
      mock.timers.reset();
    }
  });

  test("saves made while the page opens reload it once it has opened", async () => {
    const t = setup();
    t.viewer.fileChanged();
    t.viewer.fileChanged();
    await t.settle();
    assert.equal(t.reloads.length, 0);
    t.opened.resolve(t.page);
    await t.settle();
    assert.equal(t.reloads.length, 1);
  });

  test("saves made during a reload reload the page once more after it", async () => {
    const t = setup();
    t.opened.resolve(t.page);
    t.viewer.fileChanged();
    await t.settle();
    t.viewer.fileChanged();
    t.viewer.fileChanged();
    await t.settle();
    assert.equal(t.reloads.length, 1);
    t.reloads[0]!.resolve();
    await t.settle();
    assert.equal(t.reloads.length, 2);
  });

  test("a save waits for a resize in progress", async () => {
    const t = setup();
    t.opened.resolve(t.page);
    t.resize({ cols: 80, rows: 25 });
    await t.settle();
    t.viewer.fileChanged();
    await t.settle();
    assert.equal(t.reloads.length, 0);
    t.resizes[0]!.done.resolve();
    await t.settle();
    assert.equal(t.reloads.length, 1);
  });

  test("a save reloads the page only while it shows the watched file", async () => {
    const t = setup();
    t.opened.resolve(t.page);
    t.events().navigated("file:///tmp/out/next.html");
    t.viewer.fileChanged();
    await t.settle();
    t.events().navigated("file:///tmp/other/page.html");
    t.viewer.fileChanged();
    await t.settle();
    assert.equal(t.reloads.length, 0);
    t.events().navigated("file:///tmp/out/page.html?step=2");
    t.viewer.fileChanged();
    await t.settle();
    assert.equal(t.reloads.length, 1);
  });

  test("a page that fails to open or resize ends the session", async () => {
    const t = setup();
    t.opened.reject(new Error("net::ERR_FILE_NOT_FOUND"));
    await t.settle();
    assert.deepEqual(t.failures, [new Error("net::ERR_FILE_NOT_FOUND")]);
  });
});
