/**
 * Where the desk assistant's window goes: the ball's default corner, the panel that grows out of the ball, and
 * pulling both back onto a screen. Pure (no Electron), so it can be tested.
 */

export type Point = { x: number; y: number };
export type Size = { width: number; height: number };
export type Rect = Point & Size;

/** The corner of the expanded window the ball stays in, so the ball does not move on screen when the panel opens. */
export type DeskAnchor = { horizontal: 'left' | 'right'; vertical: 'top' | 'bottom' };

/**
 * Side of the ball's window (interface pixels at zoom 1): a 56 px ball with a little room around it for its shadow
 * and the number badge (see the page's `DeskAssistant.module.css`).
 */
export const BALL_SIZE = 64;
/** The panel the ball opens. */
export const PANEL_SIZE: Size = { width: 400, height: 480 };
/** How tall the panel may get when its content needs more room. */
export const PANEL_MAX_HEIGHT = 600;
/** The smallest and largest panel the user can drag it to (its edges and corner can be dragged). */
export const PANEL_MIN_SIZE: Size = { width: 320, height: 300 };
export const PANEL_LIMIT_SIZE: Size = { width: 1400, height: 1400 };
/** Space between the ball and its panel. */
export const PANEL_GAP = 8;
/** Transparent room the window keeps around the panel, for the panel's shadow. */
export const SHADOW_MARGIN = 16;
/** Distance the ball's window keeps from the screen corner by default. */
export const EDGE_MARGIN = 20;

/** The sizes the window is laid out with, in screen pixels. */
export type DeskSizes = { ball: number; panel: Size; gap: number; margin: number };

const clamp = (value: number, min: number, max: number): number => Math.min(Math.max(value, min), Math.max(min, max));

/** The panel height for what its content asks for: the default unless more is needed, never above the maximum. */
export function panelHeightFor(wanted?: number): number {
  const height = Number(wanted);
  return Number.isFinite(height) ? clamp(Math.round(height), PANEL_SIZE.height, PANEL_MAX_HEIGHT) : PANEL_SIZE.height;
}

/** A panel size the user dragged to, kept within the limits; null when it is not a usable size. */
export function clampPanelSize(size: unknown): Size | null {
  if (!size || typeof size !== 'object') return null;
  const { width, height } = size as Partial<Size>;
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
  return {
    width: clamp(Math.round(Number(width)), PANEL_MIN_SIZE.width, PANEL_LIMIT_SIZE.width),
    height: clamp(Math.round(Number(height)), PANEL_MIN_SIZE.height, PANEL_LIMIT_SIZE.height),
  };
}

/**
 * Window sizes for a zoom factor: the interface keeps its size in interface pixels whatever the zoom.
 * `panelHeight` (interface pixels) is what the panel's content asks for; see `panelHeightFor`. `chosen` is the size
 * the user dragged the panel to: it wins over both.
 */
export function deskSizes(zoom: number, panelHeight?: number, chosen?: Size | null): DeskSizes {
  const factor = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const size = clampPanelSize(chosen) ?? { width: PANEL_SIZE.width, height: panelHeightFor(panelHeight) };
  return {
    ball: Math.round(BALL_SIZE * factor),
    panel: {
      width: Math.round(size.width * factor),
      height: Math.round(size.height * factor),
    },
    gap: Math.round(PANEL_GAP * factor),
    margin: Math.round(SHADOW_MARGIN * factor),
  };
}

/** The ball's default place: the bottom-right corner of the work area (above the taskbar). */
export function defaultBallPosition(workArea: Rect, ball: number = BALL_SIZE): Point {
  return {
    x: workArea.x + workArea.width - ball - EDGE_MARGIN,
    y: workArea.y + workArea.height - ball - EDGE_MARGIN,
  };
}

/** Moves (and, on a work area smaller than it, shrinks) a rectangle so that all of it is inside the work area. */
export function clampRect(rect: Rect, workArea: Rect): Rect {
  const width = Math.min(rect.width, workArea.width);
  const height = Math.min(rect.height, workArea.height);
  return {
    x: clamp(rect.x, workArea.x, workArea.x + workArea.width - width),
    y: clamp(rect.y, workArea.y, workArea.y + workArea.height - height),
    width,
    height,
  };
}

/**
 * The saved ball position made valid for the screens there are now: kept when it is still fully visible, pulled back
 * into the nearest work area after a resolution or monitor change, and the default corner when nothing was saved.
 */
export function resolveBallPosition(saved: Point | undefined, workArea: Rect, ball: number = BALL_SIZE): Point {
  const valid = saved && Number.isFinite(saved.x) && Number.isFinite(saved.y);
  const wanted = valid ? saved : defaultBallPosition(workArea, ball);
  const { x, y } = clampRect({ x: Math.round(wanted.x), y: Math.round(wanted.y), width: ball, height: ball }, workArea);
  return { x, y };
}

const DEFAULT_SIZES: DeskSizes = { ball: BALL_SIZE, panel: PANEL_SIZE, gap: PANEL_GAP, margin: SHADOW_MARGIN };

/**
 * The expanded window for a ball. It grows away from the nearest screen edges (a ball in the bottom-right corner
 * opens up and to the left) and always keeps the ball in its `anchor` corner, so the ball never moves on screen.
 *
 * The window holds the panel with transparent room around it for the panel's shadow (`margin`), the gap, and the
 * ball: `margin + panel + margin` wide, `margin + panel + gap + ball` high. Where the screen has less room than
 * that, the window ends at the edge of the work area and the panel gets smaller; it is never moved, because moving
 * it would move the ball.
 */
export function expandedBounds(
  ball: Rect,
  workArea: Rect,
  sizes: Pick<DeskSizes, 'panel' | 'gap' | 'margin'> = DEFAULT_SIZES
): { bounds: Rect; anchor: DeskAnchor } {
  const centerX = ball.x + ball.width / 2;
  const centerY = ball.y + ball.height / 2;
  const anchor: DeskAnchor = {
    horizontal: centerX >= workArea.x + workArea.width / 2 ? 'right' : 'left',
    vertical: centerY >= workArea.y + workArea.height / 2 ? 'bottom' : 'top',
  };
  const wantedWidth = Math.max(sizes.panel.width + 2 * sizes.margin, ball.width);
  const wantedHeight = sizes.margin + sizes.panel.height + sizes.gap + ball.height;
  // Room from the ball's anchored corner to the far edge of the work area.
  const roomX = anchor.horizontal === 'right' ? ball.x + ball.width - workArea.x : workArea.x + workArea.width - ball.x;
  const roomY =
    anchor.vertical === 'bottom' ? ball.y + ball.height - workArea.y : workArea.y + workArea.height - ball.y;
  const width = Math.max(ball.width, Math.min(wantedWidth, roomX));
  const height = Math.max(ball.height, Math.min(wantedHeight, roomY));
  return {
    bounds: {
      x: anchor.horizontal === 'right' ? ball.x + ball.width - width : ball.x,
      y: anchor.vertical === 'bottom' ? ball.y + ball.height - height : ball.y,
      width,
      height,
    },
    anchor,
  };
}

/** The visible panel inside an expanded window: the window without the shadow room, the gap and the ball. */
export function panelRectOf(bounds: Rect, anchor: DeskAnchor, sizes: Pick<DeskSizes, 'ball' | 'gap' | 'margin'>): Rect {
  const below = sizes.ball + sizes.gap;
  return {
    x: bounds.x + sizes.margin,
    y: anchor.vertical === 'bottom' ? bounds.y + sizes.margin : bounds.y + below,
    width: Math.max(0, bounds.width - 2 * sizes.margin),
    height: Math.max(0, bounds.height - sizes.margin - below),
  };
}

/** The conversation window beside the panel (interface pixels at zoom 1). */
export const CONVERSATION_SIZE: Size = { width: 720, height: 760 };
/** The smallest it is made on a small screen before it is allowed to cover the panel instead. */
export const CONVERSATION_MIN_SIZE: Size = { width: 360, height: 320 };

/** Sizes of the conversation window in screen pixels (see `conversationSizes`). */
export type ConversationSizes = { card: Size; min: Size; gap: number; margin: number };

export function conversationSizes(zoom: number): ConversationSizes {
  const factor = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const scale = (size: Size): Size => ({
    width: Math.round(size.width * factor),
    height: Math.round(size.height * factor),
  });
  return {
    card: scale(CONVERSATION_SIZE),
    min: scale(CONVERSATION_MIN_SIZE),
    gap: Math.round(PANEL_GAP * factor),
    margin: Math.round(SHADOW_MARGIN * factor),
  };
}

/** Which side of the panel the conversation window stands on. */
export type ConversationSide = 'left' | 'right';

/**
 * The conversation window beside the panel. It stands on the side of the panel with more room, `gap` away from it,
 * and shares the panel's fixed edge: the bottom edge when the panel hangs above the ball, the top edge when it
 * hangs below (so a panel that grows taller never moves it). It is as large as `card` unless the screen has less
 * room; then it gets smaller, down to `min`, and only below that does it cover part of the panel.
 *
 * `bounds` is the window: the visible card plus transparent room for its shadow, `margin` on every side except
 * towards the panel, where it is just the gap (so the window never lies over the panel). `side` tells the page
 * which side that is.
 */
export function conversationBounds(
  panel: Rect,
  anchor: DeskAnchor,
  workArea: Rect,
  sizes: ConversationSizes
): { bounds: Rect; side: ConversationSide } {
  const { card, min, gap, margin } = sizes;
  const roomLeft = panel.x - workArea.x;
  const roomRight = workArea.x + workArea.width - (panel.x + panel.width);
  const side: ConversationSide = roomLeft >= roomRight ? 'left' : 'right';
  // The card, its gap to the panel and its outer shadow room have to fit beside the panel.
  const room = Math.max(roomLeft, roomRight) - gap - margin;
  const width = Math.max(Math.min(card.width, room), Math.min(min.width, card.width));
  // Vertically it may use the whole work area, less its shadow room above and below.
  const height = Math.max(
    Math.min(card.height, workArea.height - 2 * margin),
    Math.min(min.height, card.height, workArea.height)
  );
  const left = side === 'left' ? panel.x - gap - width : panel.x + panel.width + gap;
  const top = anchor.vertical === 'bottom' ? panel.y + panel.height - height : panel.y;
  const window = {
    x: side === 'left' ? left - margin : left - gap,
    y: top - margin,
    width: width + margin + gap,
    height: height + 2 * margin,
  };
  return { bounds: clampRect(window, workArea), side };
}

/**
 * The conversation window on its own, when no panel is open to stand beside (a validation run opens it that way):
 * in the bottom-right corner of the work area, with the same room around it.
 */
export function conversationBoundsAlone(
  workArea: Rect,
  sizes: ConversationSizes
): { bounds: Rect; side: ConversationSide } {
  const width = sizes.card.width + sizes.margin + sizes.gap;
  const height = sizes.card.height + 2 * sizes.margin;
  return {
    bounds: clampRect(
      {
        x: workArea.x + workArea.width - width - EDGE_MARGIN,
        y: workArea.y + workArea.height - height - EDGE_MARGIN,
        width,
        height,
      },
      workArea
    ),
    side: 'left',
  };
}
