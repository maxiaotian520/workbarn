import { describe, expect, it } from 'vitest';
import {
  BALL_SIZE,
  CONVERSATION_MIN_SIZE,
  CONVERSATION_SIZE,
  conversationBounds,
  conversationBoundsAlone,
  conversationSizes,
  deskSizes,
  EDGE_MARGIN,
  expandedBounds,
  PANEL_GAP,
  PANEL_SIZE,
  panelRectOf,
  SHADOW_MARGIN,
  type DeskAnchor,
  type Rect,
} from '@process/deskAssistant/deskGeometry';

/** A 1920×1080 screen with a 40 px taskbar at the bottom. */
const WORK: Rect = { x: 0, y: 0, width: 1920, height: 1040 };
/** A second monitor to the left of the first one. */
const LEFT: Rect = { x: -1280, y: 0, width: 1280, height: 984 };

const SIZES = conversationSizes(1);
const ballAt = (x: number, y: number): Rect => ({ x, y, width: BALL_SIZE, height: BALL_SIZE });
const inside = (rect: Rect, area: Rect): boolean =>
  rect.x >= area.x &&
  rect.y >= area.y &&
  rect.x + rect.width <= area.x + area.width &&
  rect.y + rect.height <= area.y + area.height;
const overlap = (a: Rect, b: Rect): boolean =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/** The open panel for a ball on a screen: its visible rectangle and the ball's corner. */
function panelFor(ball: Rect, workArea: Rect, zoom = 1): { panel: Rect; anchor: DeskAnchor } {
  const sizes = deskSizes(zoom);
  const { bounds, anchor } = expandedBounds(ball, workArea, sizes);
  return { panel: panelRectOf(bounds, anchor, sizes), anchor };
}

/** The visible card inside the conversation window: the window without its shadow room. */
function cardOf(bounds: Rect, side: 'left' | 'right', sizes = SIZES): Rect {
  return {
    x: side === 'left' ? bounds.x + sizes.margin : bounds.x + sizes.gap,
    y: bounds.y + sizes.margin,
    width: bounds.width - sizes.margin - sizes.gap,
    height: bounds.height - 2 * sizes.margin,
  };
}

describe('the visible panel inside the expanded window', () => {
  it('is the window without the shadow room, the gap and the ball, for a ball below it', () => {
    const ball = ballAt(1836, 956);
    const { bounds, anchor } = expandedBounds(ball, WORK);
    expect(panelRectOf(bounds, anchor, deskSizes(1))).toEqual({
      x: bounds.x + SHADOW_MARGIN,
      y: bounds.y + SHADOW_MARGIN,
      width: PANEL_SIZE.width,
      height: PANEL_SIZE.height,
    });
  });

  it('starts below the ball and the gap when the ball is above it', () => {
    const { bounds, anchor } = expandedBounds(ballAt(10, 10), WORK);
    expect(panelRectOf(bounds, anchor, deskSizes(1))).toEqual({
      x: 10 + SHADOW_MARGIN,
      y: 10 + BALL_SIZE + PANEL_GAP,
      width: PANEL_SIZE.width,
      height: PANEL_SIZE.height,
    });
  });
});

describe('the conversation window beside the panel', () => {
  it('stands to the left of a panel in the bottom-right corner, 8 px away, as large as it likes', () => {
    const { panel, anchor } = panelFor(ballAt(1836, 956), WORK);
    const { bounds, side } = conversationBounds(panel, anchor, WORK, SIZES);
    const card = cardOf(bounds, side);
    expect(side).toBe('left');
    expect([card.width, card.height]).toEqual([CONVERSATION_SIZE.width, CONVERSATION_SIZE.height]);
    expect(panel.x - (card.x + card.width)).toBe(PANEL_GAP);
  });

  it('shares the bottom edge with a panel that hangs above the ball', () => {
    const { panel, anchor } = panelFor(ballAt(1836, 956), WORK);
    const { bounds, side } = conversationBounds(panel, anchor, WORK, SIZES);
    const card = cardOf(bounds, side);
    expect(card.y + card.height).toBe(panel.y + panel.height);
  });

  it('stands to the right of a panel on the left of the screen', () => {
    const { panel, anchor } = panelFor(ballAt(20, 956), WORK);
    const { bounds, side } = conversationBounds(panel, anchor, WORK, SIZES);
    const card = cardOf(bounds, side);
    expect(side).toBe('right');
    expect(card.x - (panel.x + panel.width)).toBe(PANEL_GAP);
  });

  it('shares the top edge with a panel that hangs below the ball, so it grows downwards', () => {
    const { panel, anchor } = panelFor(ballAt(1836, 20), WORK);
    const { bounds, side } = conversationBounds(panel, anchor, WORK, SIZES);
    expect(anchor.vertical).toBe('top');
    expect(cardOf(bounds, side).y).toBe(panel.y);
  });

  it('does not move when the panel gets taller (the shared edge is the one that stays)', () => {
    const ball = ballAt(1836, 956);
    const normal = panelFor(ball, WORK);
    const tallSizes = deskSizes(1, 600);
    const tallWindow = expandedBounds(ball, WORK, tallSizes);
    const tall = panelRectOf(tallWindow.bounds, tallWindow.anchor, tallSizes);
    expect(conversationBounds(tall, tallWindow.anchor, WORK, SIZES)).toEqual(
      conversationBounds(normal.panel, normal.anchor, WORK, SIZES)
    );
  });

  it('never lies over the panel: towards the panel the window ends where the panel begins', () => {
    for (const ball of [ballAt(1836, 956), ballAt(20, 956), ballAt(1836, 20), ballAt(20, 20)]) {
      const { panel, anchor } = panelFor(ball, WORK);
      const { bounds } = conversationBounds(panel, anchor, WORK, SIZES);
      expect(overlap(bounds, panel)).toBe(false);
    }
  });

  it.each([
    ['bottom-right', 1836, 956],
    ['bottom-left', 20, 956],
    ['top-right', 1836, 20],
    ['top-left', 20, 20],
    ['flush in the corner', 1920 - BALL_SIZE, 1040 - BALL_SIZE],
  ])('stays inside the work area with the ball at the %s', (_name, x, y) => {
    const { panel, anchor } = panelFor(ballAt(x, y), WORK);
    expect(inside(conversationBounds(panel, anchor, WORK, SIZES).bounds, WORK)).toBe(true);
  });

  it('gets narrower on a screen that has less room beside the panel, and still keeps its gap', () => {
    const small: Rect = { x: 0, y: 0, width: 1024, height: 728 };
    const { panel, anchor } = panelFor(ballAt(1024 - BALL_SIZE - EDGE_MARGIN, 728 - BALL_SIZE - EDGE_MARGIN), small);
    const { bounds, side } = conversationBounds(panel, anchor, small, SIZES);
    const card = cardOf(bounds, side);
    expect(inside(bounds, small)).toBe(true);
    expect(card.width).toBeLessThan(CONVERSATION_SIZE.width);
    expect(card.width).toBeGreaterThanOrEqual(CONVERSATION_MIN_SIZE.width);
    expect(panel.x - (card.x + card.width)).toBe(PANEL_GAP);
  });

  it('gets lower on a screen that is not as high as it likes', () => {
    const low: Rect = { x: 0, y: 0, width: 1920, height: 600 };
    const { panel, anchor } = panelFor(ballAt(1836, 516), low);
    const { bounds, side } = conversationBounds(panel, anchor, low, SIZES);
    expect(inside(bounds, low)).toBe(true);
    expect(cardOf(bounds, side).height).toBe(600 - 2 * SHADOW_MARGIN);
  });

  it('keeps a usable size on a very small screen, staying on the screen even if it then covers the panel', () => {
    const tiny: Rect = { x: 0, y: 0, width: 640, height: 480 };
    const { panel, anchor } = panelFor(ballAt(640 - BALL_SIZE, 480 - BALL_SIZE), tiny);
    const { bounds, side } = conversationBounds(panel, anchor, tiny, SIZES);
    expect(inside(bounds, tiny)).toBe(true);
    expect(cardOf(bounds, side).width).toBe(CONVERSATION_MIN_SIZE.width);
  });

  it('works on a monitor with negative coordinates', () => {
    const { panel, anchor } = panelFor(ballAt(-100, 900), LEFT);
    const { bounds, side } = conversationBounds(panel, anchor, LEFT, SIZES);
    const card = cardOf(bounds, side);
    expect([inside(bounds, LEFT), side]).toEqual([true, 'left']);
    expect(panel.x - (card.x + card.width)).toBe(PANEL_GAP);
    expect(card.y + card.height).toBe(panel.y + panel.height);
  });

  it('picks the roomier side on a monitor with negative coordinates too', () => {
    const { panel, anchor } = panelFor(ballAt(-1260, 900), LEFT);
    expect(conversationBounds(panel, anchor, LEFT, SIZES).side).toBe('right');
  });

  it('scales with the zoom factor, like the panel it stands beside', () => {
    const sizes = conversationSizes(1.5);
    expect(sizes).toEqual({
      card: { width: 1080, height: 1140 },
      min: { width: 540, height: 480 },
      gap: 12,
      margin: 24,
    });
    const big: Rect = { x: 0, y: 0, width: 3840, height: 2100 };
    const { panel, anchor } = panelFor(ballAt(3700, 1980), big, 1.5);
    const { bounds, side } = conversationBounds(panel, anchor, big, sizes);
    const card = cardOf(bounds, side, sizes);
    expect([card.width, card.height, panel.x - (card.x + card.width)]).toEqual([1080, 1140, 12]);
  });

  it('treats a broken zoom factor as 1', () => {
    expect(conversationSizes(Number.NaN)).toEqual(conversationSizes(1));
  });
});

describe('the conversation window without a panel to stand beside', () => {
  it('stands in the bottom-right corner of the work area', () => {
    const { bounds } = conversationBoundsAlone(WORK, SIZES);
    expect([bounds.x + bounds.width, bounds.y + bounds.height]).toEqual([1920 - EDGE_MARGIN, 1040 - EDGE_MARGIN]);
    expect(inside(bounds, WORK)).toBe(true);
  });

  it('fits a screen smaller than itself', () => {
    const tiny: Rect = { x: 0, y: 0, width: 640, height: 480 };
    expect(conversationBoundsAlone(tiny, SIZES).bounds).toEqual(tiny);
  });
});
