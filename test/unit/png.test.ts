import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { encodePng } from "../support/png.ts";
import { leftEdgeColor, type Rgb } from "../../src/png.ts";

const NAVY: Rgb = [29, 43, 79];
const WHITE: Rgb = [255, 255, 255];
const BAND: Rgb = [200, 30, 30];

describe("leftEdgeColor", () => {
  for (const channels of [3, 4]) {
    for (const filter of [0, 1, 2, 3, 4]) {
      test(`reads the left edge of rows with filter ${filter}, ${channels} bytes a pixel`, async () => {
        const png = encodePng(5, 9, (x, y) => (x === 0 ? (y >= 3 ? NAVY : [y * 20, 250 - y, y]) : [x * 40, y * 25, 7]), {
          channels,
          filters: [filter],
        });
        assert.deepEqual(await leftEdgeColor(png), NAVY);
      });
    }
  }

  test("reads rows of mixed filters, the most of the edge over a band and a letter across it", async () => {
    const png = encodePng(4, 30, (x, y) => (y < 8 ? BAND : y === 15 && x === 0 ? [0, 0, 0] : x === 0 ? NAVY : WHITE), {
      filters: [0, 1, 2, 3, 4],
    });
    assert.deepEqual(await leftEdgeColor(png), NAVY);
  });

  test("reads a frame as large as Herdr allows, whose rows are split across many inflated chunks", async () => {
    const png = encodePng(2114, 1984, (x, y) => (y < 900 ? WHITE : x < 2 ? NAVY : [x & 0xff, y & 0xff, 0]), { filters: [4] });
    assert.deepEqual(await leftEdgeColor(png), NAVY);
  });

  for (const [name, options] of [
    ["16 bits a channel", { depth: 16 }],
    ["a palette", { colorType: 3 }],
    ["gray", { colorType: 0 }],
    ["interlace", { interlace: 1 }],
  ] as const) {
    test(`is null for a PNG with ${name}`, async () => {
      assert.equal(await leftEdgeColor(encodePng(3, 3, () => NAVY, options)), null);
    });
  }

  test("is null for what is not a whole PNG", async () => {
    const png = Buffer.from(encodePng(300, 300, (x, y) => [x & 0xff, y & 0xff, (x * y) & 0xff]), "base64");
    const cut = (bytes: number) => png.subarray(0, bytes).toString("base64");
    const taller = Buffer.from(png);
    taller.writeUInt32BE(301, 20);
    for (const broken of ["", "Zm9v", cut(40), cut(png.length >> 1), cut(png.length - 20), taller.toString("base64")]) {
      assert.equal(await leftEdgeColor(broken), null, `${broken.length} chars`);
    }
  });
});
