import { createInflate } from "node:zlib";
import type { FrameGeometry } from "./geometry.ts";

export type Rgb = readonly [red: number, green: number, blue: number];

const SIGNATURE_BYTES = 8;
const CHUNK_OVERHEAD_BYTES = 12;
const IHDR_BASE64_CHARS = 32;
const IHDR_WIDTH_OFFSET = 16;
const IHDR_HEIGHT_OFFSET = 20;
const IHDR_BIT_DEPTH_OFFSET = 24;
const IHDR_COLOR_TYPE_OFFSET = 25;
const IHDR_INTERLACE_OFFSET = 28;
const CHANNELS_BY_COLOR_TYPE: Record<number, number> = { 2: 3, 6: 4 };
const FILTER_UP = 2;
const FILTER_AVERAGE = 3;
const FILTER_PAETH = 4;
const RGB_BYTES = 3;
const INFLATE_CHUNK_BYTES = 1 << 20;

export function pngFits(pngBase64: string, geometry: FrameGeometry): boolean {
  const head = Buffer.from(pngBase64.slice(0, IHDR_BASE64_CHARS), "base64");
  return head.readUInt32BE(IHDR_WIDTH_OFFSET) === geometry.widthPx && head.readUInt32BE(IHDR_HEIGHT_OFFSET) === geometry.heightPx;
}

function idat(png: Buffer): Buffer {
  const data: Buffer[] = [];
  for (let at = SIGNATURE_BYTES; at < png.length; at += png.readUInt32BE(at) + CHUNK_OVERHEAD_BYTES) {
    if (png.toString("latin1", at + 4, at + 8) === "IDAT") data.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
  }
  return Buffer.concat(data);
}

function unfilter(filter: number, raw: number, above: number): number {
  if (filter === FILTER_UP || filter === FILTER_PAETH) return (raw + above) & 0xff;
  if (filter === FILTER_AVERAGE) return (raw + (above >> 1)) & 0xff;
  return raw;
}

export async function leftEdgeColor(pngBase64: string): Promise<Rgb | null> {
  try {
    const png = Buffer.from(pngBase64, "base64");
    const channels = CHANNELS_BY_COLOR_TYPE[png[IHDR_COLOR_TYPE_OFFSET]!];
    if (!channels || png[IHDR_BIT_DEPTH_OFFSET] !== 8 || png[IHDR_INTERLACE_OFFSET] !== 0) return null;
    const height = png.readUInt32BE(IHDR_HEIGHT_OFFSET);
    const stride = 1 + png.readUInt32BE(IHDR_WIDTH_OFFSET) * channels;
    const counts = new Map<number, number>();
    const head = Buffer.alloc(1 + RGB_BYTES);
    const pixel = [0, 0, 0];
    let y = 0;
    let filled = 0;
    let chunkStart = 0;
    const inflate = createInflate({ chunkSize: INFLATE_CHUNK_BYTES });
    inflate.end(idat(png));
    for await (const chunk of inflate as AsyncIterable<Buffer>) {
      for (let at = y * stride + filled - chunkStart; y < height && at < chunk.length; at = y * stride + filled - chunkStart) {
        head[filled++] = chunk[at]!;
        if (filled < head.length) continue;
        for (let i = 0; i < RGB_BYTES; i++) pixel[i] = unfilter(head[0]!, head[1 + i]!, pixel[i]!);
        const key = (pixel[0]! << 16) | (pixel[1]! << 8) | pixel[2]!;
        counts.set(key, (counts.get(key) ?? 0) + 1);
        y++;
        filled = 0;
      }
      chunkStart += chunk.length;
    }
    if (y < height || counts.size === 0) return null;
    const [key] = [...counts].reduce((most, entry) => (entry[1] > most[1] ? entry : most));
    return [key >> 16, (key >> 8) & 0xff, key & 0xff];
  } catch {
    return null;
  }
}
