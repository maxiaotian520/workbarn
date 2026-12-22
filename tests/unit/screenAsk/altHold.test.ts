import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AltHoldWatcher, findAltHoldExe, parseAltHoldLine, type AltHoldSignal } from '@process/screenAsk/altHold';

/** A stand-in for the watcher process: its output is written by the test, its input is read back. */
class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  killed = false;
  written = '';
  constructor(public args: string[]) {
    super();
    this.stdin.on('data', (chunk: Buffer) => {
      this.written += chunk.toString();
    });
  }
  kill(): boolean {
    this.killed = true;
    return true;
  }
  /** The process ends by itself. */
  die(code = 1): void {
    this.exitCode = code;
    this.emit('exit', code);
  }
}

let children: FakeChild[];
let signals: AltHoldSignal[];
let now: number;

const create = (holdMs = 1000): AltHoldWatcher =>
  new AltHoldWatcher({
    exe: 'D:/x/screen-ask-alt-hold.exe',
    holdMs,
    onSignal: (signal) => signals.push(signal),
    now: () => now,
    spawn: (_exe, args) => {
      const child = new FakeChild(args);
      children.push(child);
      return child as unknown as ChildProcessWithoutNullStreams;
    },
  });

/** Lets stream events run. */
const flush = async (): Promise<void> => {
  await new Promise<void>((resolve) => setImmediate(resolve));
};

beforeEach(() => {
  children = [];
  signals = [];
  now = 0;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('reading the watcher', () => {
  it('knows only `arm` and `hold`', () => {
    expect(parseAltHoldLine('arm')).toBe('arm');
    expect(parseAltHoldLine('hold\r')).toBe('hold');
    expect(parseAltHoldLine(' hold ')).toBe('hold');
    expect(parseAltHoldLine('cancel')).toBe('cancel');
    expect(parseAltHoldLine('holder')).toBeNull();
    expect(parseAltHoldLine('')).toBeNull();
  });

  it('finds no watcher where none is packaged', () => {
    expect(findAltHoldExe(undefined)).toBeNull();
    expect(findAltHoldExe('Z:/nowhere/resources')).toBeNull();
  });

  it('starts the watcher with the hold time and passes on its signals, also split across chunks', async () => {
    const watcher = create(1200);
    watcher.start();
    expect(children).toHaveLength(1);
    expect(children[0].args).toEqual(['--hold-ms', '1200']);
    children[0].stdout.write('ar');
    children[0].stdout.write('m\r\nnoise\nhold\n');
    await flush();
    expect(signals).toEqual(['arm', 'hold']);
    watcher.stop();
  });

  it('sends hold time changes and focus requests', async () => {
    const watcher = create();
    watcher.start();
    watcher.setHoldMs(1500);
    watcher.focus('132456');
    watcher.focus('0');
    watcher.focus('12; rm');
    await flush();
    expect(children[0].written).toBe('hold-ms 1500\nfocus 132456\n');
    watcher.stop();
  });
});

describe('restarting the watcher', () => {
  it('starts it again after 2 s, 5 s, then 30 s when it keeps ending', () => {
    vi.useFakeTimers();
    const watcher = create();
    watcher.start();
    children[0].die();
    vi.advanceTimersByTime(1_999);
    expect(children).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(children).toHaveLength(2);
    now = 3_000;
    children[1].die();
    vi.advanceTimersByTime(4_999);
    expect(children).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(children).toHaveLength(3);
    now = 9_000;
    children[2].die();
    vi.advanceTimersByTime(29_999);
    expect(children).toHaveLength(3);
    vi.advanceTimersByTime(1);
    expect(children).toHaveLength(4);
    // A watcher that ran for minutes is restarted quickly again.
    now = 300_000;
    children[3].die();
    vi.advanceTimersByTime(2_000);
    expect(children).toHaveLength(5);
    watcher.stop();
  });

  it('starts it again when it could not be started at all', () => {
    vi.useFakeTimers();
    let attempts = 0;
    const watcher = new AltHoldWatcher({
      exe: 'missing.exe',
      holdMs: 1000,
      onSignal: () => {},
      now: () => now,
      spawn: () => {
        attempts++;
        throw new Error('ENOENT');
      },
    });
    watcher.start();
    expect(attempts).toBe(1);
    vi.advanceTimersByTime(2_000);
    expect(attempts).toBe(2);
    watcher.stop();
    vi.advanceTimersByTime(60_000);
    expect(attempts).toBe(2);
  });

  it('is not started again once stopped, and its input is closed', () => {
    vi.useFakeTimers();
    const watcher = create();
    watcher.start();
    const child = children[0];
    watcher.stop();
    expect(child.stdin.writableEnded).toBe(true);
    expect(child.killed).toBe(true);
    child.die(0);
    vi.advanceTimersByTime(60_000);
    expect(children).toHaveLength(1);
    expect(watcher.running).toBe(false);
  });

  it('ignores the output of a watcher that was replaced', async () => {
    vi.useFakeTimers();
    const watcher = create();
    watcher.start();
    const first = children[0];
    first.die();
    vi.advanceTimersByTime(2_000);
    first.stdout.write('hold\n');
    vi.useRealTimers();
    await flush();
    expect(signals).toEqual([]);
    watcher.stop();
  });
});
