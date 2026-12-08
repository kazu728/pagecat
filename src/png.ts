import { promisify } from "node:util";
import { deflate, inflate } from "node:zlib";
import type { FrameGeometry } from "./geometry.ts";

export type Rgb = readonly [red: number, green: number, blue: number];

export interface Pixels {
  readonly width: number;
  readonly height: number;
  readonly channels: 3 | 4;
  readonly data: Buffer;
}

const SIGNATURE_BYTES = 8;
const CHUNK_OVERHEAD_BYTES = 12;
const IHDR_BASE64_CHARS = 32;
const IHDR_WIDTH_OFFSET = 16;
const IHDR_HEIGHT_OFFSET = 20;
const IHDR_COLOR_TYPE_OFFSET = 25;
const COLOR_TYPE_RGBA = 6;
const FILTER_SUB = 1;
const FILTER_UP = 2;
const FILTER_AVERAGE = 3;
const FILTER_PAETH = 4;
const INFLATE_CHUNK_BYTES = 1 << 20;
const LOW_SEVEN_BITS = 0x7f7f7f7f;
const HIGH_BITS = 0x80808080;
const UPLOAD_ZLIB_LEVEL = 1;

const inflateAsync = promisify(inflate);
const deflateAsync = promisify(deflate);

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

function paeth(left: number, up: number, corner: number): number {
  const p = left + up - corner;
  const [toLeft, toUp, toCorner] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - corner)];
  return toLeft <= toUp && toLeft <= toCorner ? left : toUp <= toCorner ? up : corner;
}

// Chrome's screencast gives every row the Up filter, so Up adds four bytes at a time.
function unfilterRow(row: Uint8Array, above: Uint8Array, channels: number, filter: number): void {
  if (filter === FILTER_UP) {
    const words = new Uint32Array(row.buffer, row.byteOffset, row.length / 4);
    const prior = new Uint32Array(above.buffer, above.byteOffset, above.length / 4);
    for (let i = 0; i < words.length; i++) {
      const a = words[i]!;
      const b = prior[i]!;
      words[i] = ((a & LOW_SEVEN_BITS) + (b & LOW_SEVEN_BITS)) ^ ((a ^ b) & HIGH_BITS);
    }
    return;
  }
  for (let x = 0; x < row.length; x++) {
    const left = x >= channels ? row[x - channels]! : 0;
    const corner = x >= channels ? above[x - channels]! : 0;
    if (filter === FILTER_SUB) row[x] = row[x]! + left;
    else if (filter === FILTER_AVERAGE) row[x] = row[x]! + ((left + above[x]!) >> 1);
    else if (filter === FILTER_PAETH) row[x] = row[x]! + paeth(left, above[x]!, corner);
  }
}

export async function decodePng(pngBase64: string): Promise<Pixels> {
  const png = Buffer.from(pngBase64, "base64");
  const width = png.readUInt32BE(IHDR_WIDTH_OFFSET);
  const height = png.readUInt32BE(IHDR_HEIGHT_OFFSET);
  const channels = png[IHDR_COLOR_TYPE_OFFSET] === COLOR_TYPE_RGBA ? 4 : 3;
  const stride = width * channels;
  const rows = await inflateAsync(idat(png), { chunkSize: (stride + 1) * height + 64 });
  const data = Buffer.alloc(stride * height);
  const padded = Math.ceil(stride / 4) * 4;
  let [above, row] = [new Uint8Array(padded), new Uint8Array(padded)];
  for (let y = 0; y < height; y++) {
    const from = y * (stride + 1);
    row.set(rows.subarray(from + 1, from + 1 + stride));
    unfilterRow(row, above, channels, rows[from]!);
    data.set(row.subarray(0, stride), y * stride);
    [above, row] = [row, above];
  }
  return { width, height, channels, data };
}

function mostCommon(colors: readonly number[]): Rgb {
  const counts = new Map<number, number>();
  for (const color of colors) counts.set(color, (counts.get(color) ?? 0) + 1);
  const [color] = [...counts].reduce((most, entry) => (entry[1] > most[1] ? entry : most));
  return [color >> 16, (color >> 8) & 0xff, color & 0xff];
}

export function edgeColor({ width, height, channels, data }: Pixels): Rgb {
  const colors: number[] = [];
  for (let at = 0; at < height * width * channels; at += width * channels) colors.push((data[at]! << 16) | (data[at + 1]! << 8) | data[at + 2]!);
  return mostCommon(colors);
}

function unfilterLeftmost(filter: number, raw: number, above: number): number {
  if (filter === FILTER_UP || filter === FILTER_PAETH) return (raw + above) & 0xff;
  if (filter === FILTER_AVERAGE) return (raw + (above >> 1)) & 0xff;
  return raw;
}

// The frame display needs this for every frame, so only the left column is unfiltered.
export async function leftEdgeColor(pngBase64: string): Promise<Rgb> {
  const png = Buffer.from(pngBase64, "base64");
  const channels = png[IHDR_COLOR_TYPE_OFFSET] === COLOR_TYPE_RGBA ? 4 : 3;
  const stride = 1 + png.readUInt32BE(IHDR_WIDTH_OFFSET) * channels;
  const rows = await inflateAsync(idat(png), { chunkSize: INFLATE_CHUNK_BYTES });
  const colors: number[] = [];
  let pixel = [0, 0, 0];
  for (let row = 0; row < rows.length; row += stride) {
    pixel = pixel.map((above, i) => unfilterLeftmost(rows[row]!, rows[row + 1 + i]!, above));
    colors.push((pixel[0]! << 16) | (pixel[1]! << 8) | pixel[2]!);
  }
  return mostCommon(colors);
}

export async function zlibBase64(pixels: Buffer): Promise<string> {
  return (await deflateAsync(pixels, { level: UPLOAD_ZLIB_LEVEL })).toString("base64");
}
