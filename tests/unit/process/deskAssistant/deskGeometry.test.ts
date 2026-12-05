import { describe, expect, it } from 'vitest';
import {
  BALL_SIZE,
  clampRect,
  defaultBallPosition,
  deskSizes,
  EDGE_MARGIN,
  expandedBounds,
  PANEL_GAP,
  PANEL_MAX_HEIGHT,
  PANEL_SIZE,
  panelHeightFor,
  resolveBallPosition,
  SHADOW_MARGIN,
  type Rect,
} from '@process/deskAssistant/deskGeometry';

/** A 1920×1080 screen with a 40 px taskbar at the bottom. */
const WORK: Rect = { x: 0, y: 0, width: 1920, height: 1040 };
/** A second monitor to the left of the first one. */
const LEFT: Rect = { x: -1280, y: 0, width: 1280, height: 984 };

/** The window that holds the panel, its shadow room, the gap and the ball. */
const FULL_WIDTH = SHADOW_MARGIN + PANEL_SIZE.width + SHADOW_MARGIN;
const FULL_HEIGHT = SHADOW_MARGIN + PANEL_SIZE.height + PANEL_GAP + BALL_SIZE;

const ballAt = (x: number, y: number): Rect => ({ x, y, width: BALL_SIZE, height: BALL_SIZE });
const inside = (rect: Rect, area: Rect): boolean =>
  rect.x >= area.x &&
  rect.y >= area.y &&
  rect.x + rect.width <= area.x + area.width &&
  rect.y + rect.height <= area.y + area.height;
/** The corner of `bounds` named by `anchor`, as [x, y]. */
const corner = (bounds: Rect, anchor: { horizontal: string; vertical: string }): [number, number] => [
  anchor.horizontal === 'right' ? bounds.x + bounds.width : bounds.x,
  anchor.vertical === 'bottom' ? bounds.y + bounds.height : bounds.y,
];

describe('where the ball starts', () => {
  it('sits in the bottom-right corner of the work area, above the taskbar', () => {
    expect(defaultBallPosition(WORK)).toEqual({
      x: 1920 - BALL_SIZE - EDGE_MARGIN,
      y: 1040 - BALL_SIZE - EDGE_MARGIN,
    });
  });

  it('uses the corner of the screen it is given, also one with negative coordinates', () => {
    expect(resolveBallPosition(undefined, LEFT)).toEqual({
      x: -BALL_SIZE - EDGE_MARGIN,
      y: 984 - BALL_SIZE - EDGE_MARGIN,
    });
  });
});

describe('keeping the ball on a screen', () => {
  it('keeps a saved place that is still fully visible', () => {
    expect(resolveBallPosition({ x: 300, y: 400 }, WORK)).toEqual({ x: 300, y: 400 });
  });

  it('pulls the ball back after the resolution got smaller', () => {
    const small: Rect = { x: 0, y: 0, width: 1280, height: 680 };
    expect(resolveBallPosition({ x: 1800, y: 950 }, small)).toEqual({ x: 1280 - BALL_SIZE, y: 680 - BALL_SIZE });
  });

  it('pulls the ball back from a monitor that is gone', () => {
    expect(resolveBallPosition({ x: -900, y: -50 }, WORK)).toEqual({ x: 0, y: 0 });
  });

  it('falls back to the default corner when the saved place is not a number', () => {
    expect(resolveBallPosition({ x: Number.NaN, y: 10 }, WORK)).toEqual(defaultBallPosition(WORK));
  });

  it('shrinks a rectangle that is larger than the work area instead of letting it stick out', () => {
    const tiny: Rect = { x: 0, y: 0, width: 300, height: 200 };
    expect(clampRect({ x: -50, y: 500, width: 380, height: 584 }, tiny)).toEqual(tiny);
  });
});

describe('the panel that grows out of the ball', () => {
  it('is 400 × 480 with room for its shadow on every side that has no ball', () => {
    const ball = ballAt(1920 - BALL_SIZE - EDGE_MARGIN, 1040 - BALL_SIZE - EDGE_MARGIN);
    const { bounds } = expandedBounds(ball, WORK);
    expect([bounds.width, bounds.height]).toEqual([400 + 2 * 16, 16 + 480 + 8 + 64]);
  });

  it('opens up and to the left of a ball in the bottom-right corner, and the ball keeps its corner', () => {
    const ball = ballAt(1920 - BALL_SIZE - EDGE_MARGIN, 1040 - BALL_SIZE - EDGE_MARGIN);
    const { bounds, anchor } = expandedBounds(ball, WORK);
    expect(anchor).toEqual({ horizontal: 'right', vertical: 'bottom' });
    expect(corner(bounds, anchor)).toEqual(corner(ball, anchor));
  });

  it('opens down and to the right of a ball in the top-left corner', () => {
    const { bounds, anchor } = expandedBounds(ballAt(10, 10), WORK);
    expect(anchor).toEqual({ horizontal: 'left', vertical: 'top' });
    expect(bounds).toEqual({ x: 10, y: 10, width: FULL_WIDTH, height: FULL_HEIGHT });
  });

  it.each([
    ['bottom-right', 1920 - BALL_SIZE, 1040 - BALL_SIZE],
    ['bottom-left', 0, 1040 - BALL_SIZE],
    ['top-right', 1920 - BALL_SIZE, 0],
    ['top-left', 0, 0],
    ['middle', 930, 500],
    ['left of the middle', 900, 300],
  ])('never leaves the screen and never moves the ball, with the ball at the %s', (_name, x, y) => {
    const ball = ballAt(x, y);
    const { bounds, anchor } = expandedBounds(ball, WORK);
    expect([inside(bounds, WORK), corner(bounds, anchor)]).toEqual([true, corner(ball, anchor)]);
  });

  it('gets shorter, not moved, when there is less room above the ball than the panel is tall', () => {
    // In the middle of the screen: 500 px from the top of the work area to the ball's top edge.
    const ball = ballAt(1500, 500);
    const { bounds, anchor } = expandedBounds(ball, WORK);
    expect(anchor.vertical).toBe('bottom');
    expect([bounds.y, bounds.height, bounds.y + bounds.height]).toEqual([0, 500 + BALL_SIZE, 500 + BALL_SIZE]);
  });

  it('stays on a second monitor with negative coordinates', () => {
    const ball = ballAt(-100, 900);
    const { bounds, anchor } = expandedBounds(ball, LEFT);
    expect([inside(bounds, LEFT), anchor]).toEqual([true, { horizontal: 'right', vertical: 'bottom' }]);
    expect(corner(bounds, anchor)).toEqual(corner(ball, anchor));
  });

  it('fits a screen smaller than the panel by getting smaller, not by sticking out', () => {
    const tiny: Rect = { x: 0, y: 0, width: 320, height: 400 };
    const ball = ballAt(200, 300);
    const { bounds, anchor } = expandedBounds(ball, tiny);
    expect([inside(bounds, tiny), corner(bounds, anchor)]).toEqual([true, corner(ball, anchor)]);
    expect([bounds.width < FULL_WIDTH, bounds.height < FULL_HEIGHT]).toEqual([true, true]);
  });

  it('is never smaller than the ball itself', () => {
    const sliver: Rect = { x: 0, y: 0, width: 64, height: 64 };
    expect(expandedBounds(ballAt(0, 0), sliver).bounds).toEqual(sliver);
  });

  it('grows taller, upwards from the ball, when its content asks for more room', () => {
    const ball = ballAt(1836, 956);
    const normal = expandedBounds(ball, WORK, deskSizes(1)).bounds;
    const tall = expandedBounds(ball, WORK, deskSizes(1, 600)).bounds;
    expect([tall.height - normal.height, tall.y + tall.height]).toEqual([120, normal.y + normal.height]);
  });
});

describe('how tall the panel may be', () => {
  it('is 480 unless the content asks for more', () => {
    expect([panelHeightFor(), panelHeightFor(200), panelHeightFor(480)]).toEqual([480, 480, 480]);
  });

  it('follows the content up to 600 and no further', () => {
    expect([panelHeightFor(533.4), panelHeightFor(600), panelHeightFor(2000)]).toEqual([533, 600, PANEL_MAX_HEIGHT]);
  });

  it('falls back to the default for a height that is not a number', () => {
    expect([panelHeightFor(Number.NaN), panelHeightFor(Number.POSITIVE_INFINITY)]).toEqual([480, 480]);
  });
});

describe('sizes at a zoom factor', () => {
  it('grows the window with the zoom so the interface keeps its size', () => {
    expect(deskSizes(1.5)).toEqual({
      ball: BALL_SIZE * 1.5,
      panel: { width: PANEL_SIZE.width * 1.5, height: PANEL_SIZE.height * 1.5 },
      gap: PANEL_GAP * 1.5,
      margin: SHADOW_MARGIN * 1.5,
    });
  });

  it('scales a taller panel with the zoom as well', () => {
    expect(deskSizes(0.95, 600).panel).toEqual({ width: 380, height: 570 });
  });

  it('treats a missing or broken zoom factor as 1', () => {
    expect([deskSizes(0).ball, deskSizes(Number.NaN).ball]).toEqual([BALL_SIZE, BALL_SIZE]);
  });
});
