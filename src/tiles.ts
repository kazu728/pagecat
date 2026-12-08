import { insideHerdr, type FrameGeometry } from "./geometry.ts";
import type { Box, PageLayout, Scroll } from "./page.ts";
import { decodePng, edgeColor, zlibBase64, type Pixels, type Rgb } from "./png.ts";
import {
  backgroundEscape,
  CLEAR_SCREEN,
  freeEscape,
  placeEscape,
  synchronized,
  transmitEscape,
  unplaceEscape,
  type Placement,
} from "./terminal.ts";

const BAND_CELL_ROWS = 8;
// Rex keeps about 128 MiB of images in a pane and drops the oldest beyond that, which would leave holes.
const CACHE_BYTES = 64 * 2 ** 20;
const SETTLE_MS = 300;
const PAIR_MS = 300;
const KEPT_LAYOUTS = 16;
const CONTENT_Z = 0;
const LAYER_Z = 1;
const JOIN_SLACK = 1.1;
// Showing a part of a kept image at a pixel offset has been seen to work in these, and not tried through Herdr.
const TILE_TERMINALS = new Set(["rex", "ghostty"]);

export function placesTiles(env: NodeJS.ProcessEnv = process.env): boolean {
  return !insideHerdr(env) && TILE_TERMINALS.has(env.TERM_PROGRAM ?? "");
}

export interface TileTerminal {
  write(data: string): void;
  roundTrip(): Promise<void>;
}

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface Stored {
  readonly width: number;
  readonly height: number;
  readonly pixels: Buffer;
  imageId: number | null;
  changed: boolean;
}

interface Band extends Stored {
  readonly index: number;
}

interface Layer extends Stored {
  readonly rect: Rect;
}

export interface Scene {
  readonly geometry: FrameGeometry;
  readonly top: number;
  readonly bandHeight: number;
  readonly bands: Iterable<{ readonly index: number; readonly imageId: number | null }>;
  readonly layers: Iterable<{ readonly rect: Rect; readonly imageId: number | null }>;
}

function at(geometry: FrameGeometry, x: number, y: number) {
  const { cellWpx, cellHpx } = geometry.cell;
  return { col: geometry.left + Math.floor(x / cellWpx), row: Math.floor(y / cellHpx), offsetX: x % cellWpx, offsetY: y % cellHpx };
}

export function compose({ geometry, top, bandHeight, bands, layers }: Scene): Placement[] {
  const { widthPx, heightPx } = geometry;
  const placements: Placement[] = [];
  for (const { index, imageId } of bands) {
    const from = Math.max(top, index * bandHeight);
    const to = Math.min(top + heightPx, (index + 1) * bandHeight);
    if (imageId === null || from >= to) continue;
    const source = { x: 0, y: from - index * bandHeight, width: widthPx, height: to - from };
    placements.push({ id: imageId, source, ...at(geometry, 0, from - top), z: CONTENT_Z });
  }
  for (const { rect, imageId } of layers) {
    if (imageId === null) continue;
    const source = { x: 0, y: 0, width: rect.width, height: rect.height };
    placements.push({ id: imageId, source, ...at(geometry, rect.x, rect.y), z: LAYER_Z });
  }
  return placements;
}

const area = (r: Rect) => r.width * r.height;

function overlap(a: Rect, b: Rect): number {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return Math.max(0, width) * Math.max(0, height);
}

function touch(a: Rect, b: Rect): boolean {
  return a.x <= b.x + b.width && b.x <= a.x + a.width && a.y <= b.y + b.height && b.y <= a.y + a.height;
}

function bounds(a: Rect, b: Rect): Rect {
  const [x, y] = [Math.min(a.x, b.x), Math.min(a.y, b.y)];
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y };
}

// Rex has been seen to offset an image within a cell only downwards, so a layer is widened to whole
// cells across and starts at the left of a cell, as the bands do.
export function layerRects(boxes: readonly Box[], { scale, widthPx, heightPx, cell }: FrameGeometry): Rect[] {
  const rects: Rect[] = [];
  const { cellWpx } = cell;
  for (const [x, y, width, height] of boxes) {
    const left = Math.max(0, Math.floor((x * scale) / cellWpx) * cellWpx);
    const right = Math.min(widthPx, Math.ceil(((x + width) * scale) / cellWpx) * cellWpx);
    const [top, bottom] = [Math.max(0, Math.floor(y * scale)), Math.min(heightPx, Math.ceil((y + height) * scale))];
    if (left < right && top < bottom) rects.push({ x: left, y: top, width: right - left, height: bottom - top });
  }
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const [a, b] = [rects[i]!, rects[j]!];
      const joined = bounds(a, b);
      if (!touch(a, b) || area(joined) > (area(a) + area(b) - overlap(a, b)) * JOIN_SLACK) continue;
      rects[i] = joined;
      rects.splice(j, 1);
      j = i;
    }
  }
  return rects;
}

export function openSpans(rects: readonly Rect[], y: number, width: number): [from: number, to: number][] {
  const covered = rects.filter((r) => y >= r.y && y < r.y + r.height).sort((a, b) => a.x - b.x);
  const spans: [number, number][] = [];
  let x = 0;
  for (const r of covered) {
    if (r.x > x) spans.push([x, r.x]);
    x = Math.max(x, r.x + r.width);
  }
  if (x < width) spans.push([x, width]);
  return spans;
}

function crop({ width, channels, data }: Pixels, rect: Rect): Buffer {
  const out = Buffer.alloc(rect.width * rect.height * channels);
  for (let row = 0; row < rect.height; row++) {
    const from = ((rect.y + row) * width + rect.x) * channels;
    data.copy(out, row * rect.width * channels, from, from + rect.width * channels);
  }
  return out;
}

const sameRect = (a: Rect, b: Rect) => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
const sameColor = (a: Rgb, b: Rgb) => a.every((v, i) => v === b[i]);

// Rex takes tens of milliseconds to decode the PNG of a whole frame and none to move an image it
// keeps, so a notch of the wheel moves the kept images at once, before Chrome has scrolled.
export class TileView {
  private readonly terminal: TileTerminal;
  private geometry: FrameGeometry;
  private bandHeight: number;
  private channels: 3 | 4 = 3;
  private nextId = 1;
  private epoch = 0;
  private top = 0;
  private chromeTop: number | null = null;
  private predicting = false;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private layouts: PageLayout[] = [];
  private parked: { pixels: Pixels; scroll: Scroll } | null = null;
  private parkTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly bands = new Map<number, Band>();
  private layers: Layer[] = [];
  private placed = new Map<number, string>();
  private garbage: number[] = [];
  private background: Rgb | null = null;
  private repaint = false;
  private uploading = false;
  private decoding: Promise<void> = Promise.resolve();

  constructor(terminal: TileTerminal, geometry: FrameGeometry) {
    this.terminal = terminal;
    this.geometry = geometry;
    this.bandHeight = geometry.cell.cellHpx * BAND_CELL_ROWS;
  }

  show(pngBase64: string, scroll: Scroll): Promise<void> {
    const decoded = decodePng(pngBase64);
    const shown = this.decoding.then(async () => {
      const pixels = await decoded;
      if (pixels.width !== this.geometry.widthPx || pixels.height !== this.geometry.heightPx) return;
      this.parked = { pixels, scroll };
      if (this.layoutFor(scroll)) this.takeParked();
      else this.parkTimer ??= setTimeout(() => this.takeParked(), PAIR_MS).unref();
    });
    this.decoding = shown.catch(() => {});
    return shown;
  }

  showLayout(layout: PageLayout): void {
    const latest = this.layouts.at(-1);
    this.layouts.push(layout);
    if (this.layouts.length > KEPT_LAYOUTS) this.layouts.shift();
    if (latest && latest.generation !== layout.generation) this.dropUnseen();
    if (this.parked && this.layoutFor(this.parked.scroll)) this.takeParked();
  }

  wheel(notches: number, x: number, y: number): void {
    const layout = this.layouts.at(-1);
    if (!layout || this.overScroller(layout, x, y)) return;
    const { scale, cell } = this.geometry;
    const top = Math.min(Math.max(this.top + notches * cell.cellHpx, 0), Math.round(layout.maxScrollY * scale));
    this.predicting = true;
    this.armSettle();
    if (top === this.top) return;
    this.top = top;
    this.render();
  }

  resize(geometry: FrameGeometry, kept: boolean): string {
    this.geometry = geometry;
    if (!kept) {
      this.forgetImages();
      this.bandHeight = geometry.cell.cellHpx * BAND_CELL_ROWS;
      this.layouts = [];
      this.parked = null;
      this.chromeTop = null;
      this.top = 0;
      this.predicting = false;
    }
    // Every cell is painted over, so every placement is sent again.
    this.placed.clear();
    this.repaint = false;
    const ground = this.background ? backgroundEscape(geometry, this.background) : CLEAR_SCREEN;
    return synchronized(ground + this.placements());
  }

  private layoutFor(scroll: Scroll): PageLayout | null {
    const latest = this.layouts.at(-1);
    if (latest && !latest.layersMove) return latest;
    const px = (css: number) => Math.round(css * this.geometry.scale);
    return this.layouts.findLast((l) => px(l.y) === px(scroll.y) && px(l.x) === px(scroll.x)) ?? null;
  }

  private takeParked(): void {
    if (this.parkTimer) clearTimeout(this.parkTimer);
    this.parkTimer = null;
    const parked = this.parked;
    if (!parked) return;
    this.parked = null;
    this.take(parked.pixels, parked.scroll, this.layoutFor(parked.scroll) ?? this.layouts.at(-1) ?? null);
  }

  private take(pixels: Pixels, scroll: Scroll, layout: PageLayout | null): void {
    if (pixels.channels !== this.channels) {
      this.forgetImages();
      this.channels = pixels.channels;
    }
    const color = edgeColor(pixels);
    if (!this.background || !sameColor(color, this.background)) {
      this.background = color;
      this.repaint = true;
    }
    const top = Math.round(scroll.y * this.geometry.scale);
    const rects = layerRects(layout?.layers ?? [], this.geometry);
    this.absorb(pixels, top, rects);
    this.keepLayers(pixels, rects);
    this.chromeTop = top;
    // Chrome may round a notch to a device pixel either way.
    if (this.predicting && Math.abs(top - this.top) <= 1) this.predicting = false;
    if (!this.predicting) this.top = top;
    this.render();
    void this.upload();
  }

  private absorb(pixels: Pixels, top: number, rects: readonly Rect[]): void {
    const { widthPx, heightPx } = this.geometry;
    const channels = this.channels;
    const stride = widthPx * channels;
    for (let y = 0; y < heightPx; y++) {
      const spans = rects.length > 0 ? openSpans(rects, y, widthPx) : [[0, widthPx] as const];
      if (spans.length === 0) continue;
      const index = Math.floor((top + y) / this.bandHeight);
      const band = this.bands.get(index) ?? this.addBand(index);
      const row = (top + y - index * this.bandHeight) * stride;
      for (const [from, to] of spans) {
        const [start, end] = [y * stride + from * channels, y * stride + to * channels];
        if (pixels.data.compare(band.pixels, row + from * channels, row + to * channels, start, end) === 0) continue;
        pixels.data.copy(band.pixels, row + from * channels, start, end);
        band.changed = true;
      }
    }
    this.evict();
  }

  private addBand(index: number): Band {
    const { widthPx } = this.geometry;
    const [red, green, blue] = this.background ?? [255, 255, 255];
    const fill = Buffer.from(this.channels === 4 ? [red, green, blue, 255] : [red, green, blue]);
    const pixels = Buffer.alloc(widthPx * this.bandHeight * this.channels, fill);
    const band: Band = { index, width: widthPx, height: this.bandHeight, pixels, imageId: null, changed: false };
    this.bands.set(index, band);
    return band;
  }

  private keepLayers(pixels: Pixels, rects: readonly Rect[]): void {
    const next = rects.map((rect): Layer => {
      const kept = this.layers.find((layer) => sameRect(layer.rect, rect));
      const cropped = crop(pixels, rect);
      if (kept?.pixels.equals(cropped)) return kept;
      return { rect, width: rect.width, height: rect.height, pixels: cropped, imageId: kept?.imageId ?? null, changed: true };
    });
    const ids = new Set(next.map((layer) => layer.imageId));
    for (const layer of this.layers) if (layer.imageId !== null && !ids.has(layer.imageId)) this.garbage.push(layer.imageId);
    this.layers = next;
  }

  private evict(): void {
    const keep = Math.max(1, Math.floor(CACHE_BYTES / (this.geometry.widthPx * this.bandHeight * this.channels)));
    if (this.bands.size <= keep) return;
    const farthest = [...this.bands.values()].sort((a, b) => this.distance(b) - this.distance(a));
    for (const band of farthest.slice(0, this.bands.size - keep)) this.dropBand(band);
  }

  private dropBand(band: Band): void {
    if (band.imageId !== null) this.garbage.push(band.imageId);
    this.bands.delete(band.index);
  }

  private dropUnseen(): void {
    for (const band of [...this.bands.values()]) {
      if (!this.onScreen(band, this.top) && (this.chromeTop === null || !this.onScreen(band, this.chromeTop))) this.dropBand(band);
    }
  }

  private forgetImages(): void {
    this.epoch++;
    for (const band of [...this.bands.values()]) this.dropBand(band);
    for (const layer of this.layers) if (layer.imageId !== null) this.garbage.push(layer.imageId);
    this.layers = [];
  }

  // Chrome does not scroll as far as the wheel where the page takes the wheel or stops the scroll.
  private armSettle(): void {
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      this.predicting = false;
      if (this.chromeTop === null || this.chromeTop === this.top) return;
      this.top = this.chromeTop;
      this.render();
    }, SETTLE_MS).unref();
  }

  private overScroller(layout: PageLayout, x: number, y: number): boolean {
    const { scale } = this.geometry;
    const moved = this.top - Math.round(layout.y * scale);
    return layout.scrollers.some(([left, top, width, height]) => {
      if (x < left * scale || x >= (left + width) * scale) return false;
      return [top * scale, top * scale - moved].some((from) => y >= from && y < from + height * scale);
    });
  }

  private distance(band: Band): number {
    return Math.abs((band.index + 0.5) * this.bandHeight - (this.top + this.geometry.heightPx / 2));
  }

  private onScreen(band: Band, top: number): boolean {
    return band.index * this.bandHeight < top + this.geometry.heightPx && (band.index + 1) * this.bandHeight > top;
  }

  private nextBatch(): (Band | Layer)[] {
    const changed = [...this.bands.values()].filter((band) => band.changed);
    const seen = [...this.layers.filter((layer) => layer.changed), ...changed.filter((band) => this.onScreen(band, this.top))];
    if (seen.length > 0) return seen;
    return changed.sort((a, b) => this.distance(a) - this.distance(b)).slice(0, 1);
  }

  private holds(stored: Band | Layer): boolean {
    return "index" in stored ? this.bands.get(stored.index) === stored : this.layers.includes(stored);
  }

  // A move of the view waits behind whatever the terminal has yet to take in, so one batch is sent at a time.
  private async upload(): Promise<void> {
    if (this.uploading) return;
    const batch = this.nextBatch();
    if (batch.length === 0) return;
    this.uploading = true;
    const epoch = this.epoch;
    const channels = this.channels;
    try {
      for (const stored of batch) stored.changed = false;
      const compressed = await Promise.all(batch.map((stored) => zlibBase64(Buffer.from(stored.pixels))));
      const sending = batch.map((stored, i) => ({ stored, payload: compressed[i]!, id: this.nextId++ })).filter(({ stored }) => this.holds(stored));
      if (epoch !== this.epoch || sending.length === 0) return;
      this.terminal.write(sending.map(({ stored: s, payload, id }) => transmitEscape(id, s.width, s.height, channels, payload)).join(""));
      await this.terminal.roundTrip();
      sending.forEach(({ stored, id }) => {
        if (epoch !== this.epoch || !this.holds(stored)) return this.garbage.push(id);
        if (stored.imageId !== null) this.garbage.push(stored.imageId);
        stored.imageId = id;
      });
      this.render();
    } finally {
      this.uploading = false;
      void this.upload();
    }
  }

  private placements(): string {
    const now = new Map<number, string>();
    let out = "";
    const scene = { geometry: this.geometry, top: this.top, bandHeight: this.bandHeight, bands: this.bands.values(), layers: this.layers };
    for (const placement of compose(scene)) {
      const escape = placeEscape(placement);
      now.set(placement.id, escape);
      if (this.placed.get(placement.id) !== escape) out += escape;
    }
    for (const id of this.placed.keys()) if (!now.has(id)) out += unplaceEscape(id);
    for (const id of this.garbage) out += freeEscape(id);
    this.garbage = [];
    this.placed = now;
    return out;
  }

  private render(): void {
    let ground = "";
    if (this.repaint && this.background) {
      ground = backgroundEscape(this.geometry, this.background);
      this.placed.clear();
    }
    this.repaint = false;
    const out = synchronized(ground + this.placements());
    if (out) this.terminal.write(out);
  }
}
