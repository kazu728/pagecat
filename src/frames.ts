import { hasMargins, type FrameGeometry } from "./geometry.ts";
import { leftEdgeColor, pngFits, type Rgb } from "./png.ts";
import { frameEscape, resizeEscape } from "./terminal.ts";

export interface FrameViewDeps {
  writeAndWait(data: string): Promise<void>;
  isShuttingDown(): boolean;
  fail(error: unknown): Promise<never>;
}

export class FrameView {
  private readonly deps: FrameViewDeps;
  private geometry: FrameGeometry;
  private shown: string | null = null;
  private background: Rgb | null = null;
  private drawing: Promise<void> = Promise.resolve();

  constructor(deps: FrameViewDeps, geometry: FrameGeometry) {
    this.deps = deps;
    this.geometry = geometry;
  }

  show(pngBase64: string): Promise<void> {
    this.shown = pngBase64;
    return this.draw(pngBase64);
  }

  resize(geometry: FrameGeometry, kept: boolean): string {
    const previous = this.geometry;
    this.geometry = geometry;
    const escape = resizeEscape(geometry, kept, this.background);
    const redraw = kept && (previous.left !== geometry.left || (this.background === null && hasMargins(geometry)));
    if (this.shown && redraw) this.draw(this.shown).catch((e) => this.deps.fail(e));
    return escape;
  }

  private draw(pngBase64: string): Promise<void> {
    const drawn = this.drawing.then(async () => {
      this.background = hasMargins(this.geometry) ? await leftEdgeColor(pngBase64) : null;
      if (this.deps.isShuttingDown() || !pngFits(pngBase64, this.geometry)) return;
      await this.deps.writeAndWait(frameEscape(pngBase64, this.geometry, this.background));
    });
    this.drawing = drawn.catch(() => {});
    return drawn;
  }
}
