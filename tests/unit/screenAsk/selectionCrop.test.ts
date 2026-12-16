import { describe, expect, it, vi } from 'vitest';
import {
  addLoopPoint,
  boundsOf,
  boxFromCorners,
  CARD_GAP,
  cropPlan,
  cropSelection,
  isUsableSelection,
  loopArea,
  placeCard,
  screenRectOf,
  selectionPath,
  type Point,
  type Selection,
} from '@renderer/pages/screenAsk/selection';

const square = (x: number, y: number, side: number): Point[] => [
  { x, y },
  { x: x + side, y },
  { x: x + side, y: y + side / 2 },
  { x: x + side, y: y + side },
  { x, y: y + side },
  { x, y: y + side / 2 },
];

describe('screen ask selection geometry', () => {
  it('spans a rectangle from two corners in any order', () => {
    expect(boxFromCorners({ x: 50, y: 40 }, { x: 10, y: 90 })).toEqual({ x: 10, y: 40, width: 40, height: 50 });
  });

  it('measures the bounds and area of a loop', () => {
    const loop = square(10, 20, 30);
    expect(boundsOf(loop)).toEqual({ x: 10, y: 20, width: 30, height: 30 });
    expect(loopArea(loop)).toBe(900);
  });

  it('drops loop points closer than the step', () => {
    const start = [{ x: 0, y: 0 }];
    expect(addLoopPoint(start, { x: 1, y: 1 })).toBe(start);
    expect(addLoopPoint(start, { x: 5, y: 0 })).toHaveLength(2);
  });

  it('treats a click or a scribble as nothing marked', () => {
    expect(isUsableSelection({ mode: 'rect', rect: { x: 0, y: 0, width: 3, height: 40 } })).toBe(false);
    expect(isUsableSelection({ mode: 'rect', rect: { x: 0, y: 0, width: 40, height: 40 } })).toBe(true);
    expect(isUsableSelection({ mode: 'freehand', points: square(0, 0, 40).slice(0, 4) })).toBe(false);
    expect(isUsableSelection({ mode: 'freehand', points: square(0, 0, 10) })).toBe(false);
    expect(isUsableSelection({ mode: 'freehand', points: square(0, 0, 40) })).toBe(true);
  });

  it('draws a closed path, or an open line while a loop is drawn', () => {
    const loop: Selection = {
      mode: 'freehand',
      points: [
        { x: 1, y: 2 },
        { x: 3, y: 4 },
        { x: 5, y: 1 },
      ],
    };
    expect(selectionPath(loop)).toBe('M1 2L3 4L5 1Z');
    expect(selectionPath(loop, false)).toBe('M1 2L3 4L5 1');
    expect(selectionPath({ mode: 'rect', rect: { x: 1, y: 2, width: 3, height: 4 } })).toBe('M1 2H4V6H1Z');
  });

  it('converts page pixels to screen DIP with the page zoom', () => {
    const selection: Selection = { mode: 'rect', rect: { x: 95, y: 190, width: 190, height: 95 } };
    const bounds = { x: 1920, y: -100, width: 2000, height: 1000 };
    expect(screenRectOf(selection, bounds)).toEqual({ x: 2015, y: 90, width: 190, height: 95 });
    // Interface zoom 0.95: the window is 1900 page pixels wide for 2000 DIP.
    const zoomed = screenRectOf(selection, bounds, 2000 / 1900);
    expect(zoomed.x).toBeCloseTo(2020);
    expect(zoomed.y).toBeCloseTo(100);
    expect(zoomed.width).toBeCloseTo(200);
    expect(zoomed.height).toBeCloseTo(100);
  });
});

describe('screen ask crop', () => {
  it('crops a rectangle in physical pixels, widened to whole pixels and kept inside the image', () => {
    const plan = cropPlan({ mode: 'rect', rect: { x: 10.4, y: 20.6, width: 30, height: 1000 } }, 1.5, 3000, 600);
    expect(plan).toEqual({ sx: 15, sy: 30, sw: 46, sh: 570 });
    expect(plan.loop).toBeUndefined();
  });

  it('gives a freehand loop in the crop’s own pixels', () => {
    const plan = cropPlan({ mode: 'freehand', points: square(10, 20, 40) }, 2, 1000, 1000);
    expect(plan).toMatchObject({ sx: 20, sy: 40, sw: 80, sh: 80 });
    expect(plan.loop?.[0]).toEqual({ x: 0, y: 0 });
    expect(plan.loop?.[3]).toEqual({ x: 80, y: 80 });
  });

  const fakeCanvas = () => {
    const context = {
      fillStyle: '',
      fillRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      closePath: vi.fn(),
      clip: vi.fn(),
      drawImage: vi.fn(),
    };
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => context,
      toDataURL: vi.fn(() => 'data:image/png;base64,CROP'),
    };
    return { canvas, context };
  };

  it('draws only the box for a rectangle', () => {
    const { canvas, context } = fakeCanvas();
    const image = {} as CanvasImageSource;
    const url = cropSelection(
      image,
      { mode: 'rect', rect: { x: 10, y: 10, width: 20, height: 10 } },
      2,
      100,
      100,
      () => canvas as unknown as HTMLCanvasElement
    );
    expect(url).toBe('data:image/png;base64,CROP');
    expect(canvas.width).toBe(40);
    expect(canvas.height).toBe(20);
    expect(context.drawImage).toHaveBeenCalledWith(image, 20, 20, 40, 20, 0, 0, 40, 20);
    expect(context.clip).not.toHaveBeenCalled();
    expect(context.fillRect).not.toHaveBeenCalled();
  });

  it('paints outside a freehand loop white and clips to it', () => {
    const { canvas, context } = fakeCanvas();
    cropSelection(
      {} as CanvasImageSource,
      { mode: 'freehand', points: square(0, 0, 40) },
      1,
      100,
      100,
      () => canvas as unknown as HTMLCanvasElement
    );
    expect(context.fillStyle).toBe('#ffffff');
    expect(context.fillRect).toHaveBeenCalledWith(0, 0, 40, 40);
    expect(context.lineTo).toHaveBeenCalledTimes(5);
    expect(context.clip).toHaveBeenCalled();
    expect(context.restore).toHaveBeenCalled();
  });
});

describe('screen ask card placement', () => {
  const view = { width: 1000, height: 800 };
  const card = { width: 360, height: 150 };

  it('goes below the selection when there is room', () => {
    expect(placeCard({ x: 100, y: 100, width: 200, height: 100 }, card, view)).toEqual({ x: 100, y: 200 + CARD_GAP });
  });

  it('goes above when below does not fit', () => {
    expect(placeCard({ x: 100, y: 500, width: 200, height: 250 }, card, view)).toEqual({
      x: 100,
      y: 500 - CARD_GAP - 150,
    });
  });

  it('goes to the right when neither above nor below fits, and stays inside the window', () => {
    const spot = placeCard({ x: 50, y: 50, width: 300, height: 700 }, card, view);
    expect(spot).toEqual({ x: 350 + CARD_GAP, y: 50 });
    const edge = placeCard({ x: 900, y: 100, width: 80, height: 50 }, card, view);
    expect(edge.x + card.width).toBeLessThanOrEqual(view.width - CARD_GAP);
  });

  it('lies over the selection when it covers the whole window', () => {
    const spot = placeCard({ x: 0, y: 0, width: 1000, height: 800 }, card, view);
    expect(spot).toEqual({ x: 1000 - 360 - CARD_GAP, y: 800 - 150 - CARD_GAP });
  });
});
