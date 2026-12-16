import { describe, expect, it } from 'vitest';
import {
  BUBBLE_GAP,
  clampBubbleSize,
  handleToDecimal,
  matchSourcesToDisplays,
  placeBubble,
  restartDelayMs,
  thumbnailSizeFor,
} from '@process/screenAsk/geometry';

const workArea = { x: 0, y: 0, width: 1920, height: 1040 };
const size = { width: 360, height: 140 };

describe('placing the answer bubble', () => {
  it('goes right of the selection, top edges level', () => {
    const selection = { x: 100, y: 200, width: 300, height: 100 };
    expect(placeBubble(selection, size, workArea)).toEqual({ x: 400 + BUBBLE_GAP, y: 200, ...size });
  });

  it('goes left when the right side has no room', () => {
    const selection = { x: 1500, y: 200, width: 300, height: 100 };
    expect(placeBubble(selection, size, workArea)).toEqual({ x: 1500 - BUBBLE_GAP - 360, y: 200, ...size });
  });

  it('goes below when neither side has room, then above', () => {
    const wide = { x: 100, y: 100, width: 1700, height: 300 };
    expect(placeBubble(wide, size, workArea)).toEqual({ x: 100, y: 400 + BUBBLE_GAP, ...size });
    const low = { x: 100, y: 700, width: 1700, height: 300 };
    expect(placeBubble(low, size, workArea)).toEqual({ x: 100, y: 700 - BUBBLE_GAP - 140, ...size });
  });

  it('stays inside the work area when no side is free', () => {
    const full = { x: 0, y: 0, width: 1920, height: 1040 };
    const placed = placeBubble(full, size, workArea);
    expect(placed.x).toBe(1920 - 360);
    expect(placed.y).toBe(0);
  });

  it('keeps the bubble inside the work area vertically beside a selection near the bottom', () => {
    const selection = { x: 100, y: 1000, width: 200, height: 30 };
    expect(placeBubble(selection, size, workArea)).toEqual({ x: 300 + BUBBLE_GAP, y: 1040 - 140, ...size });
  });

  it('works on a display left of the primary one (negative coordinates)', () => {
    const left = { x: -1920, y: 0, width: 1920, height: 1040 };
    const selection = { x: -400, y: 50, width: 380, height: 100 };
    expect(placeBubble(selection, size, left)).toEqual({ x: -400 - BUBBLE_GAP - 360, y: 50, ...size });
  });
});

describe('the bubble size', () => {
  it('is kept between 240–520 wide and 80 to 70% of the work area high', () => {
    expect(clampBubbleSize({ width: 100, height: 10 }, workArea)).toEqual({ width: 240, height: 80 });
    expect(clampBubbleSize({ width: 900, height: 2000 }, workArea)).toEqual({ width: 520, height: 728 });
    expect(clampBubbleSize({ width: 300.4, height: 200.6 }, workArea)).toEqual({ width: 300, height: 201 });
    expect(clampBubbleSize({ width: Number.NaN, height: Number.POSITIVE_INFINITY }, workArea)).toEqual({
      width: 240,
      height: 80,
    });
  });
});

describe('pairing screenshots with displays', () => {
  it('pairs by display id whatever the order', () => {
    expect(matchSourcesToDisplays(['2', '1'], ['1', '2'])).toEqual({ sourceOf: [1, 0], guessed: false });
  });

  it('pairs the rest by order and says so', () => {
    expect(matchSourcesToDisplays(['', ''], ['1', '2'])).toEqual({ sourceOf: [0, 1], guessed: true });
    expect(matchSourcesToDisplays(['2', 'x'], ['1', '2'])).toEqual({ sourceOf: [1, 0], guessed: true });
  });

  it('leaves a display without a screenshot when there are fewer sources', () => {
    expect(matchSourcesToDisplays(['1'], ['1', '2'])).toEqual({ sourceOf: [0, -1], guessed: false });
  });
});

describe('the thumbnail size', () => {
  it('is the largest physical width and height of all displays', () => {
    const displays = [
      { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1.5 },
      { bounds: { x: 1920, y: 0, width: 1080, height: 1920 }, scaleFactor: 1 },
    ];
    expect(thumbnailSizeFor(displays)).toEqual({ width: 2880, height: 1920 });
  });
});

describe('restarting the key watcher', () => {
  it('waits longer the more often it ended in the last minute', () => {
    expect(restartDelayMs([1000], 1000)).toBe(2_000);
    expect(restartDelayMs([1000, 5000], 5000)).toBe(5_000);
    expect(restartDelayMs([1000, 5000, 9000], 9000)).toBe(30_000);
    expect(restartDelayMs([1000, 5000, 9000, 40000], 40000)).toBe(30_000);
    // Exits longer than a minute ago no longer count.
    expect(restartDelayMs([1000, 5000, 120_000], 120_000)).toBe(2_000);
  });
});

describe('native window handles', () => {
  it('are read as little-endian numbers of 8 or 4 bytes', () => {
    const wide = Buffer.alloc(8);
    wide.writeBigUInt64LE(0x1_0000_0002n, 0);
    expect(handleToDecimal(wide)).toBe(String(0x1_0000_0002));
    const narrow = Buffer.alloc(4);
    narrow.writeUInt32LE(132456, 0);
    expect(handleToDecimal(narrow)).toBe('132456');
    expect(handleToDecimal(Buffer.alloc(0))).toBe('0');
  });
});
