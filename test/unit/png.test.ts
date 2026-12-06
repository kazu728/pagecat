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
});
