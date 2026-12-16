import type { ScreenAskMode } from '@/common/types/screenAsk';

/**
 * Geometry of the screen ask selection, in page pixels (CSS pixels of the overlay window, which covers exactly one
 * display), and the crop of the marked part out of the display's screenshot (physical pixels).
 */

export type Point = { x: number; y: number };
export type Box = { x: number; y: number; width: number; height: number };

/** What the user marked: a rectangle, or a closed freehand loop (the last point joins the first). */
export type Selection = { mode: 'rect'; rect: Box } | { mode: 'freehand'; points: Point[] };

/** A rectangle narrower or lower than this is a click, not a selection. */
export const MIN_RECT_SIDE = 6;
/** A loop needs this many points, this much area and this size each way to count as a selection. */
export const MIN_LOOP_POINTS = 6;
export const MIN_LOOP_AREA = 256;
export const MIN_LOOP_SIDE = 8;
/** A freehand point closer than this to the previous one is not kept (keeps paths small). */
export const LOOP_STEP = 2;

/** The rectangle spanned by two corners, in any order. */
export function boxFromCorners(a: Point, b: Point): Box {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x),
    height: Math.abs(a.y - b.y),
  };
}

/** The smallest rectangle around the points. */
export function boundsOf(points: Point[]): Box {
  if (!points.length) return { x: 0, y: 0, width: 0, height: 0 };
  let minX = points[0].x;
  let minY = points[0].y;
  let maxX = minX;
  let maxY = minY;
  for (const point of points) {
    minX = Math.min(minX, point.x);
    minY = Math.min(minY, point.y);
    maxX = Math.max(maxX, point.x);
    maxY = Math.max(maxY, point.y);
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/** Area enclosed by a closed loop (shoelace formula; the sign of the winding is dropped). */
export function loopArea(points: Point[]): number {
  let twice = 0;
  for (let at = 0; at < points.length; at++) {
    const a = points[at];
    const b = points[(at + 1) % points.length];
    twice += a.x * b.y - b.x * a.y;
  }
  return Math.abs(twice) / 2;
}

/** Adds a point to a loop being drawn, unless it is too close to the previous one. */
export function addLoopPoint(points: Point[], point: Point): Point[] {
  const last = points[points.length - 1];
  if (last && Math.hypot(point.x - last.x, point.y - last.y) < LOOP_STEP) return points;
  return [...points, point];
}

/** The selection's bounding box. */
export const selectionBox = (selection: Selection): Box =>
  selection.mode === 'rect' ? selection.rect : boundsOf(selection.points);

/** Whether a finished drawing counts as a selection (too small or too few points: nothing was marked). */
export function isUsableSelection(selection: Selection): boolean {
  if (selection.mode === 'rect') return selection.rect.width >= MIN_RECT_SIDE && selection.rect.height >= MIN_RECT_SIDE;
  const box = boundsOf(selection.points);
  return (
    selection.points.length >= MIN_LOOP_POINTS &&
    box.width >= MIN_LOOP_SIDE &&
    box.height >= MIN_LOOP_SIDE &&
    loopArea(selection.points) >= MIN_LOOP_AREA
  );
}

/** SVG path of the selection's outline (a freehand loop closed, or an open line while it is drawn). */
export function selectionPath(selection: Selection, closed = true): string {
  if (selection.mode === 'rect') {
    const { x, y, width, height } = selection.rect;
    return `M${x} ${y}H${x + width}V${y + height}H${x}Z`;
  }
  if (!selection.points.length) return '';
  const [first, ...rest] = selection.points;
  return `M${first.x} ${first.y}${rest.map((point) => `L${point.x} ${point.y}`).join('')}${closed ? 'Z' : ''}`;
}

/**
 * The selection's bounding box on screen (DIP). The overlay covers `bounds`, so page (0, 0) is its corner; one page
 * pixel is `dipPerPx` screen DIP (not always 1: the page inherits the app's interface zoom, so it is
 * `bounds.width / window.innerWidth`).
 */
export function screenRectOf(selection: Selection, bounds: Box, dipPerPx = 1): Box {
  const box = selectionBox(selection);
  return {
    x: bounds.x + box.x * dipPerPx,
    y: bounds.y + box.y * dipPerPx,
    width: box.width * dipPerPx,
    height: box.height * dipPerPx,
  };
}

/** Where in the screenshot to crop, in physical pixels, and the loop to keep (relative to the crop's corner). */
export type CropPlan = { sx: number; sy: number; sw: number; sh: number; loop?: Point[] };

/**
 * The crop of a selection out of a screenshot of `imageWidth` × `imageHeight` physical pixels, where one page pixel
 * is `ratio` physical pixels (`shot.width / window.innerWidth`: the page may be zoomed, so not `bounds.width`). The box is widened to whole pixels and kept inside
 * the image; a freehand loop is given in the crop's own pixels.
 */
export function cropPlan(selection: Selection, ratio: number, imageWidth: number, imageHeight: number): CropPlan {
  const box = selectionBox(selection);
  const sx = Math.max(0, Math.min(imageWidth, Math.floor(box.x * ratio)));
  const sy = Math.max(0, Math.min(imageHeight, Math.floor(box.y * ratio)));
  const ex = Math.max(sx, Math.min(imageWidth, Math.ceil((box.x + box.width) * ratio)));
  const ey = Math.max(sy, Math.min(imageHeight, Math.ceil((box.y + box.height) * ratio)));
  const plan: CropPlan = { sx, sy, sw: Math.max(1, ex - sx), sh: Math.max(1, ey - sy) };
  if (selection.mode === 'freehand')
    plan.loop = selection.points.map((point) => ({ x: point.x * ratio - sx, y: point.y * ratio - sy }));
  return plan;
}

/** What outside a freehand loop is painted with in the cropped image. */
const OUTSIDE_LOOP = '#ffffff';

/**
 * Crops the selection out of the screenshot as a PNG data URL: the bounding box, and for a freehand loop everything
 * outside the loop painted white.
 */
export function cropSelection(
  image: CanvasImageSource,
  selection: Selection,
  ratio: number,
  imageWidth: number,
  imageHeight: number,
  makeCanvas: () => HTMLCanvasElement = () => document.createElement('canvas')
): string {
  const plan = cropPlan(selection, ratio, imageWidth, imageHeight);
  const canvas = makeCanvas();
  canvas.width = plan.sw;
  canvas.height = plan.sh;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Canvas 2D is unavailable.');
  if (plan.loop?.length) {
    context.fillStyle = OUTSIDE_LOOP;
    context.fillRect(0, 0, plan.sw, plan.sh);
    context.save();
    context.beginPath();
    plan.loop.forEach((point, index) => {
      if (index === 0) context.moveTo(point.x, point.y);
      else context.lineTo(point.x, point.y);
    });
    context.closePath();
    context.clip();
  }
  context.drawImage(image, plan.sx, plan.sy, plan.sw, plan.sh, 0, 0, plan.sw, plan.sh);
  if (plan.loop?.length) context.restore();
  return canvas.toDataURL('image/png');
}

export type Size = { width: number; height: number };

/** Space kept between the selection and the card, and between the card and the window's edge. */
export const CARD_GAP = 8;

/**
 * Where the question card goes: below the selection when it fits, else above, else to the right, else to the left,
 * else over the selection's lower part; always inside the window.
 */
export function placeCard(box: Box, card: Size, view: Size): Point {
  const clampX = (x: number): number => Math.max(CARD_GAP, Math.min(view.width - card.width - CARD_GAP, x));
  const clampY = (y: number): number => Math.max(CARD_GAP, Math.min(view.height - card.height - CARD_GAP, y));
  const below = box.y + box.height + CARD_GAP;
  if (below + card.height + CARD_GAP <= view.height) return { x: clampX(box.x), y: below };
  const above = box.y - CARD_GAP - card.height;
  if (above >= CARD_GAP) return { x: clampX(box.x), y: above };
  const right = box.x + box.width + CARD_GAP;
  if (right + card.width + CARD_GAP <= view.width) return { x: right, y: clampY(box.y) };
  const left = box.x - CARD_GAP - card.width;
  if (left >= CARD_GAP) return { x: left, y: clampY(box.y) };
  return { x: clampX(box.x + box.width - card.width), y: clampY(box.y + box.height - card.height) };
}

/** The other selection mode. */
export const otherMode = (mode: ScreenAskMode): ScreenAskMode => (mode === 'rect' ? 'freehand' : 'rect');
