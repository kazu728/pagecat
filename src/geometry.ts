export interface CellSize {
  cellHpx: number;
  cellWpx: number;
}

export interface ScreenSize {
  cols: number;
  rows: number;
}

const RGBA_BYTES = 4;
const STATUS_ROWS = 1;
const CSS_PX_PER_CELL_HEIGHT = 16;
const SCALE_STEPS = 2;

export interface FrameGeometry {
  readonly screen: ScreenSize;
  readonly cell: CellSize;
  readonly scale: number;
  readonly left: number;
  readonly cols: number;
  readonly rows: number;
  readonly widthPx: number;
  readonly heightPx: number;
  readonly widthCss: number;
  readonly heightCss: number;
}

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

export function pageScale(cell: CellSize): number {
  return Math.max(1, Math.round((cell.cellHpx / CSS_PX_PER_CELL_HEIGHT) * SCALE_STEPS) / SCALE_STEPS);
}

function usableCells(cells: number, cellPx: number, scale: number): number {
  const scaleSteps = scale * SCALE_STEPS;
  const step = scaleSteps / gcd(scaleSteps, cellPx * SCALE_STEPS);
  return Math.max(step, cells - (cells % step));
}

export function resolveFrameGeometry(
  screen: ScreenSize,
  cell: CellSize,
  scale: number,
  maxFrameBytes: number | null,
): FrameGeometry {
  const rows = usableCells(screen.rows - STATUS_ROWS, cell.cellHpx, scale);
  const heightPx = rows * cell.cellHpx;
  const fittingCols =
    maxFrameBytes === null
      ? screen.cols
      : Math.min(screen.cols, Math.floor(maxFrameBytes / (RGBA_BYTES * heightPx * cell.cellWpx)));
  const cols = usableCells(fittingCols, cell.cellWpx, scale);
  const widthPx = cols * cell.cellWpx;
  return {
    screen,
    cell,
    scale,
    left: Math.max(0, Math.floor((screen.cols - cols) / 2)),
    cols,
    rows,
    widthPx,
    heightPx,
    widthCss: widthPx / scale,
    heightCss: heightPx / scale,
  };
}

export function sameImage(a: FrameGeometry, b: FrameGeometry): boolean {
  return a.cols === b.cols && a.rows === b.rows && a.widthPx === b.widthPx && a.heightPx === b.heightPx;
}

export function hasMargins({ screen, left, cols, rows }: FrameGeometry): boolean {
  return left > 0 || left + cols < screen.cols || rows < screen.rows - STATUS_ROWS;
}

export const HERDR_FILE_TRANSFER_BYTES = 16 * 1024 * 1024;

export function insideHerdr(env: NodeJS.ProcessEnv): boolean {
  const v = env.HERDR_ENV;
  return v !== undefined && v !== "" && v !== "0";
}

export function detectFileTransferBytes(env: NodeJS.ProcessEnv = process.env): number | null {
  return insideHerdr(env) ? HERDR_FILE_TRANSFER_BYTES : null;
}
