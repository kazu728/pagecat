import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, test } from "node:test";
import { KittyScreen } from "../support/kitty.ts";
import { encodePng } from "../support/png.ts";
import { resolveFrameGeometry, type FrameGeometry } from "../../src/geometry.ts";
import type { Box, PageLayout } from "../../src/page.ts";
import type { Rgb } from "../../src/png.ts";
import { backgroundEscape } from "../../src/terminal.ts";
import { compose, layerRects, openSpans, placesTiles, TileView } from "../../src/tiles.ts";

const CELL = { cellWpx: 4, cellHpx: 8 };
const G = resolveFrameGeometry({ cols: 22, rows: 11 }, CELL, 1, null);
const PAGE_HEIGHT = 400;
const PAPER: Rgb = [250, 250, 245];
const HEADER: Rgb = [20, 40, 200];
const SIDE: Rgb = [200, 30, 30];
const MARGIN_PX = 8;
const page = (x: number, y: number): Rgb => (x < MARGIN_PX ? PAPER : [(x * 2) % 256, y % 256, 10 + 60 * Math.floor(y / 256)]);
const NOT_SETTLED_MS = 350;

type Cover = (x: number, y: number) => Rgb | null;
const shot = (top: number, cover: Cover = () => null, paint = page, g = G) =>
  encodePng(g.widthPx, g.heightPx, (x, y) => cover(x, y) ?? paint(x, top + y));

function layout(y: number, more: Partial<PageLayout> = {}): PageLayout {
  return { x: 0, y, maxScrollY: PAGE_HEIGHT - G.heightPx, layers: [], layersMove: false, scrollers: [], generation: "a", ...more };
}

function rows(screen: Rgb[][], fromX = 0, paint = page): (number | string)[] {
  const named: [string, Rgb][] = [["paper", PAPER], ["header", HEADER], ["side", SIDE]];
  return screen.map((line) => {
    const part = line.slice(fromX);
    for (const [name, color] of named) if (part.every((c) => c.join() === color.join())) return name;
    const [, green, blue] = part[MARGIN_PX - fromX > 0 ? MARGIN_PX - fromX : 0]!;
    const y = ((blue - 10) / 60) * 256 + green;
    return part.every((c, i) => c.join() === paint(fromX + i, y).join()) ? y : "mixed";
  });
}

const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);

function setup(geometry: FrameGeometry = G) {
  const screen = new KittyScreen();
  const written: string[] = [];
  const held: (() => void)[] = [];
  let holding = false;
  const view = new TileView(
    {
      write: (data) => {
        written.push(data);
        screen.feed(data);
      },
      roundTrip: () => (holding ? new Promise<void>((resolve) => held.push(resolve)) : Promise.resolve()),
    },
    geometry,
  );
  const quiet = async () => {
    for (let count = -1; count !== written.length; ) {
      count = written.length;
      await sleep(30);
    }
  };
  const showAt = async (top: number, cover?: Cover, more: Partial<PageLayout> = {}, paint = page) => {
    view.showLayout(layout(top, more));
    await view.show(shot(top, cover, paint, geometry), { x: 0, y: top });
    await quiet();
  };
  return {
    view,
    screen,
    written,
    quiet,
    showAt,
    hold: (on: boolean) => (holding = on),
    release: () => held.splice(0).forEach((resolve) => resolve()),
    shown: (fromX?: number, paint?: typeof page) => rows(screen.render(geometry), fromX, paint),
  };
}

describe("compose", () => {
  test("places the part of each band the view crosses, at its row and pixel offset, and the layers above them", () => {
    const bands = [
      { index: 0, imageId: 10 },
      { index: 1, imageId: 11 },
      { index: 2, imageId: 12 },
      { index: 3, imageId: 13 },
      { index: 4, imageId: null },
    ];
    const layers = [{ rect: { x: 10, y: 20, width: 30, height: 5 }, imageId: 20 }];
    const placements = compose({ geometry: G, top: 50, bandHeight: 64, bands, layers });
    assert.deepEqual(
      placements.map(({ id, source, row, col, offsetX, offsetY, z }) => [id, source.y, source.height, row, col, offsetX, offsetY, z]),
      [
        [10, 50, 14, 0, 0, 0, 0, 0],
        [11, 0, 64, 1, 0, 0, 6, 0],
        [12, 0, 2, 9, 0, 0, 6, 0],
        [20, 0, 5, 2, 2, 2, 4, 1],
      ],
    );
  });
});

describe("layerRects", () => {
  test("joins the touching cells of a header row, keeps a side bar apart from a header, and keeps to the frame", () => {
    const boxes: Box[] = [
      [0, 0, 88, 16],
      [0, 16, 8, 64],
      [8, 16, 20, 8],
      [28, 16, 30, 8],
      [58, 16, 30, 8],
      [80, 70, 20, 20],
    ];
    assert.deepEqual(layerRects(boxes, G), [
      { x: 0, y: 0, width: 88, height: 16 },
      { x: 0, y: 16, width: 8, height: 64 },
      { x: 8, y: 16, width: 80, height: 8 },
      { x: 80, y: 70, width: 8, height: 10 },
    ]);
  });

  test("turns CSS px into device px, widened to whole cells across, so a layer is placed at the left of a cell", () => {
    const g = resolveFrameGeometry({ cols: 22, rows: 11 }, { cellWpx: 8, cellHpx: 16 }, 2, null);
    const rects = layerRects([[1, 2.5, 3, 4]], g);
    assert.deepEqual(rects, [{ x: 0, y: 5, width: 8, height: 8 }]);
    const placed = compose({ geometry: g, top: 0, bandHeight: 128, bands: [], layers: rects.map((rect) => ({ rect, imageId: 1 })) });
    assert.deepEqual(placed.map((p) => p.offsetX), [0]);
  });
});

describe("openSpans", () => {
  test("gives the parts of a row that no rect covers", () => {
    const rects = [
      { x: 0, y: 0, width: 8, height: 80 },
      { x: 40, y: 10, width: 10, height: 5 },
      { x: 45, y: 10, width: 10, height: 5 },
    ];
    assert.deepEqual(openSpans(rects, 12, 88), [
      [8, 40],
      [55, 88],
    ]);
    assert.deepEqual(openSpans(rects, 0, 88), [[8, 88]]);
    assert.deepEqual(openSpans([{ x: 0, y: 0, width: 88, height: 4 }], 2, 88), []);
  });
});

describe("TileView", () => {
  test("shows the frame Chrome drew, and a notch moves the page before Chrome scrolls, rows Chrome has not shown in the page's background", async () => {
    const t = setup();
    await t.showAt(0);
    assert.deepEqual(t.shown(), range(0, 80));
    const sent = t.screen.transmitted.length;
    t.view.wheel(1, 40, 40);
    assert.deepEqual(t.shown(), [...range(8, 80), ...Array(8).fill("paper")]);
    assert.equal(t.screen.transmitted.length, sent);
  });

  test("a frame further down sends again only the band that came into view", async () => {
    const t = setup();
    await t.showAt(0);
    const sent = t.screen.transmitted.length;
    t.view.wheel(1, 40, 40);
    await t.showAt(8);
    assert.deepEqual(t.shown(), range(8, 88));
    assert.equal(t.screen.transmitted.length, sent + 1);
  });

  test("a sticky header stays put while the page moves under it, and what it covers never enters the bands", async () => {
    const t = setup();
    const header: Cover = (_, y) => (y < 16 ? HEADER : null);
    const stuck = { layers: [[0, 0, 88, 16]] as Box[], layersMove: true };
    await t.showAt(0, header, stuck);
    t.view.wheel(1, 40, 40);
    assert.deepEqual(t.shown(), [...Array(16).fill("header"), ...range(24, 80), ...Array(8).fill("paper")]);
    for (let i = 0; i < 3; i++) t.view.wheel(1, 40, 40);
    await t.showAt(32, header, stuck);
    for (let i = 0; i < 4; i++) t.view.wheel(-1, 40, 40);
    assert.deepEqual(t.shown(), [...Array(16).fill("header"), ...range(16, 80)]);
  });

  test("a narrow layer down the whole height still lets the page beside it into the bands", async () => {
    const t = setup();
    await t.showAt(0, (x) => (x < 12 ? SIDE : null), { layers: [[0, 0, 12, 80]] });
    t.view.wheel(1, 40, 40);
    assert.deepEqual(t.shown(12).slice(0, 72), range(8, 80));
    assert.ok(t.screen.render(G).every((line) => line.slice(0, 12).every((c) => c.join() === SIDE.join())));
  });

  test("with sticky elements, a frame waits for the layout seen at its own scroll position", async () => {
    const t = setup();
    t.view.showLayout(layout(0, { layersMove: true }));
    await t.view.show(shot(16), { x: 0, y: 16 });
    await t.quiet();
    assert.equal(t.screen.transmitted.length, 0);
    t.view.showLayout(layout(16, { layersMove: true }));
    await t.quiet();
    assert.deepEqual(t.shown(), range(16, 96));
  });

  test("a frame waits for its layout only so long", async () => {
    const t = setup();
    t.view.showLayout(layout(0, { layersMove: true }));
    await t.view.show(shot(16), { x: 0, y: 16 });
    await sleep(NOT_SETTLED_MS);
    await t.quiet();
    assert.deepEqual(t.shown(), range(16, 96));
  });

  test("without sticky elements, a frame is taken with the latest layout at once", async () => {
    const t = setup();
    t.view.showLayout(layout(0));
    await t.view.show(shot(16), { x: 0, y: 16 });
    await t.quiet();
    assert.deepEqual(t.shown(), range(16, 96));
  });

  test("once the wheel stops, the view goes to where Chrome is if Chrome did not follow", async () => {
    const t = setup();
    await t.showAt(0);
    t.view.wheel(1, 40, 40);
    assert.equal(t.shown()[0], 8);
    await sleep(NOT_SETTLED_MS);
    assert.deepEqual(t.shown(), range(0, 80));
  });

  test("the view keeps to the wheel while Chrome's frames catch up, and stays once Chrome gets there", async () => {
    const t = setup();
    await t.showAt(0);
    for (let i = 0; i < 3; i++) t.view.wheel(1, 40, 40);
    await t.showAt(8);
    assert.equal(t.shown()[0], 24);
    await t.showAt(24);
    await sleep(NOT_SETTLED_MS);
    assert.deepEqual(t.shown(), range(24, 104));
  });

  test("the wheel over a box that scrolls by itself leaves the view alone", async () => {
    const t = setup();
    await t.showAt(0, undefined, { scrollers: [[8, 40, 80, 40]] });
    const count = t.written.length;
    t.view.wheel(1, 50, 60);
    assert.equal(t.written.length, count);
    t.view.wheel(1, 50, 10);
    assert.equal(t.shown()[0], 8);
  });

  test("the view stops at the end of the page", async () => {
    const t = setup();
    await t.showAt(0, undefined, { maxScrollY: 16 });
    for (let i = 0; i < 5; i++) t.view.wheel(1, 40, 40);
    assert.equal(t.shown()[0], 16);
  });

  test("a band that changes while it is sent is sent again, and the screen ends on the latest frame", async () => {
    const t = setup();
    const repainted = (x: number, y: number): Rgb => (y >= 20 && y < 30 && x >= MARGIN_PX ? [x % 256, y, 99] : page(x, y));
    t.hold(true);
    t.view.showLayout(layout(0));
    await t.view.show(shot(0), { x: 0, y: 0 });
    await t.quiet();
    await t.view.show(shot(0, undefined, repainted), { x: 0, y: 0 });
    t.hold(false);
    t.release();
    await t.quiet();
    const screen = t.screen.render(G);
    assert.ok(screen.every((line, y) => line.every((c, x) => c.join() === repainted(x, y).join())));
  });

  test("the margins and every cell without an image get the page's background", async () => {
    const t = setup();
    await t.showAt(0);
    assert.ok(t.written.some((data) => data.includes(backgroundEscape(G, PAPER))));
  });

  const limited = (cols: number) => resolveFrameGeometry({ cols, rows: 11 }, CELL, 1, 4 * 80 * 4 * 20);

  test("a resize that keeps the image's size places every image again at the new margin, sending none", async () => {
    const before = limited(22);
    const t = setup(before);
    await t.showAt(0);
    const sent = t.screen.transmitted.length;
    const after = limited(24);
    assert.deepEqual([before.left, after.left, after.widthPx], [1, 2, before.widthPx]);
    t.screen.feed(t.view.resize(after, true));
    assert.deepEqual(rows(t.screen.render(after)), range(0, 80));
    assert.equal(t.screen.transmitted.length, sent);
  });

  test("a resize to another size lets go of every image", async () => {
    const t = setup();
    await t.showAt(0);
    t.screen.feed(t.view.resize(resolveFrameGeometry({ cols: 22, rows: 13 }, CELL, 1, null), false));
    assert.deepEqual([t.screen.images.size, t.screen.placements.size], [0, 0]);
  });
});

describe("placesTiles", () => {
  test("is on in Rex and Ghostty only, and not through Herdr", () => {
    for (const [env, on] of [
      [{ TERM_PROGRAM: "rex" }, true],
      [{ TERM_PROGRAM: "ghostty" }, true],
      [{ TERM_PROGRAM: "rex", HERDR_ENV: "1" }, false],
      [{ TERM_PROGRAM: "WezTerm" }, false],
      [{ TERM: "xterm-kitty" }, false],
      [{}, false],
    ] as const) {
      assert.equal(placesTiles(env), on, JSON.stringify(env));
    }
  });
});
