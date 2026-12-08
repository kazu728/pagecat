import { inflateSync } from "node:zlib";
import type { FrameGeometry } from "../../src/geometry.ts";
import type { Rgb } from "../../src/png.ts";

interface Stored {
  width: number;
  height: number;
  channels: number;
  data: Buffer;
}

interface Placed {
  col: number;
  row: number;
  x: number;
  y: number;
  w: number;
  h: number;
  X: number;
  Y: number;
  z: number;
}

const SEQUENCE = /\x1b_G([^;\x1b]*)(?:;([^\x1b]*))?\x1b\\|\x1b\[(\d+);(\d+)H|\x1b\[48;2;(\d+);(\d+);(\d+)m/g;

// Cells painted with a color are taken to be the whole screen, as pagecat paints them all when it shows kept images.
export class KittyScreen {
  readonly images = new Map<number, Stored>();
  readonly placements = new Map<number, Placed>();
  readonly transmitted: number[] = [];
  ground: Rgb = [0, 0, 0];
  private cursor = { row: 0, col: 0 };
  private pending: { keys: Map<string, string>; payload: string } | null = null;

  feed(data: string): void {
    for (const match of data.matchAll(SEQUENCE)) {
      if (match[5] !== undefined) {
        this.ground = [Number(match[5]), Number(match[6]), Number(match[7])];
        continue;
      }
      if (match[3] !== undefined) {
        this.cursor = { row: Number(match[3]) - 1, col: Number(match[4]) - 1 };
        continue;
      }
      const keys = new Map((match[1] ?? "").split(",").map((kv) => kv.split("=") as [string, string]));
      this.command(keys, match[2] ?? "");
    }
  }

  private command(keys: Map<string, string>, payload: string): void {
    if (this.pending) {
      this.pending.payload += payload;
      if (keys.get("m") === "1") return;
      [keys, payload] = [this.pending.keys, this.pending.payload];
      this.pending = null;
    } else if (keys.get("m") === "1") {
      this.pending = { keys, payload };
      return;
    }
    const n = (key: string) => Number(keys.get(key) ?? 0);
    const id = n("i");
    switch (keys.get("a")) {
      case "t": {
        const data = keys.get("o") === "z" ? inflateSync(Buffer.from(payload, "base64")) : Buffer.from(payload, "base64");
        this.images.set(id, { width: n("s"), height: n("v"), channels: n("f") / 8, data });
        this.transmitted.push(id);
        return;
      }
      case "p":
        if (!this.images.has(id)) throw new Error(`placed image ${id}, which the terminal does not hold`);
        this.placements.set(id, { ...this.cursor, x: n("x"), y: n("y"), w: n("w"), h: n("h"), X: n("X"), Y: n("Y"), z: n("z") });
        return;
      case "d":
        if (keys.get("d") === "i") this.placements.delete(id);
        if (keys.get("d") === "I") {
          this.placements.delete(id);
          this.images.delete(id);
        }
        return;
    }
  }

  render({ left, cell, widthPx, heightPx }: FrameGeometry): Rgb[][] {
    const screen = Array.from({ length: heightPx }, () => Array.from({ length: widthPx }, () => this.ground));
    const placed = [...this.placements].sort(([, a], [, b]) => a.z - b.z);
    for (const [id, p] of placed) {
      const image = this.images.get(id)!;
      const [originX, originY] = [(p.col - left) * cell.cellWpx + p.X, p.row * cell.cellHpx + p.Y];
      for (let dy = 0; dy < p.h; dy++) {
        for (let dx = 0; dx < p.w; dx++) {
          const [sx, sy] = [originX + dx, originY + dy];
          if (sx < 0 || sy < 0 || sx >= widthPx || sy >= heightPx) throw new Error(`image ${id} reaches outside the image area`);
          const at = ((p.y + dy) * image.width + p.x + dx) * image.channels;
          screen[sy]![sx] = [image.data[at]!, image.data[at + 1]!, image.data[at + 2]!];
        }
      }
    }
    return screen;
  }
}
