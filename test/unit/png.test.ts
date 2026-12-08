import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { encodePng } from "../support/png.ts";
import { decodePng, leftEdgeColor, type Rgb } from "../../src/png.ts";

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
});

describe("decodePng", () => {
  const color = (x: number, y: number): Rgb => [(x * 37 + y * 11) & 0xff, (x * y) & 0xff, ((x ^ y) * 5) & 0xff];
  for (const channels of [3, 4] as const) {
    for (const width of [7, 8]) {
      test(`gives back the pixels of rows of every filter, ${channels} bytes a pixel, ${width} pixels wide`, async () => {
        const height = 10;
        const pixels = await decodePng(encodePng(width, height, color, { channels, filters: [0, 1, 2, 3, 4, 2, 2] }));
        const expected = Buffer.alloc(width * height * channels, 0xff);
        for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) expected.set(color(x, y), (y * width + x) * channels);
        assert.deepEqual([pixels.width, pixels.height, pixels.channels], [width, height, channels]);
        assert.ok(pixels.data.equals(expected));
      });
    }
  }
});
