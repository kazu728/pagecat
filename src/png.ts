import { promisify } from "node:util";
import { inflate } from "node:zlib";
import type { FrameGeometry } from "./geometry.ts";

export type Rgb = readonly [red: number, green: number, blue: number];

const SIGNATURE_BYTES = 8;
const CHUNK_OVERHEAD_BYTES = 12;
const IHDR_BASE64_CHARS = 32;
const IHDR_WIDTH_OFFSET = 16;
const IHDR_HEIGHT_OFFSET = 20;
const IHDR_COLOR_TYPE_OFFSET = 25;
const COLOR_TYPE_RGBA = 6;
const FILTER_UP = 2;
const FILTER_AVERAGE = 3;
const FILTER_PAETH = 4;
const INFLATE_CHUNK_BYTES = 1 << 20;

const inflateAsync = promisify(inflate);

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

export async function leftEdgeColor(pngBase64: string): Promise<Rgb> {
  const png = Buffer.from(pngBase64, "base64");
  const channels = png[IHDR_COLOR_TYPE_OFFSET] === COLOR_TYPE_RGBA ? 4 : 3;
  const stride = 1 + png.readUInt32BE(IHDR_WIDTH_OFFSET) * channels;
  const rows = await inflateAsync(idat(png), { chunkSize: INFLATE_CHUNK_BYTES });
  const counts = new Map<number, number>();
  let pixel = [0, 0, 0];
  for (let row = 0; row < rows.length; row += stride) {
    pixel = pixel.map((above, i) => unfilter(rows[row]!, rows[row + 1 + i]!, above));
    const key = (pixel[0]! << 16) | (pixel[1]! << 8) | pixel[2]!;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const [key] = [...counts].reduce((most, entry) => (entry[1] > most[1] ? entry : most));
  return [key >> 16, (key >> 8) & 0xff, key & 0xff];
}
