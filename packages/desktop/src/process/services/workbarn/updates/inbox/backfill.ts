import type { InboxBackfillState, InboxMessage } from '@/common/platformTypes';
import { atomicWrite, readJson } from '../../memory/io';
import type { MailEvent } from '../../memory/mailMemory';

const DAY_MS = 86_400_000;
/** The first scan covers the last half year. */
export const BACKFILL_DAYS = 183;
/** After the first scan, the last day is listed again this often to catch mail the 30-second check missed. */
const RESCAN_MS = DAY_MS;
/** Listing pages read per tick (each page is one connector call). */
const PAGES_PER_TICK = 3;
/** Old mails handed to the compression queue at a time; new mail always goes first there. */
const FEED = 2;
/** A mail that fails this often while others succeed is given up. */
const MAX_TRIES = 3;
/** This many failures in a row mean the model itself is unavailable: wait instead of giving mails up. */
const FAILURE_STREAK = 3;
const HOLD_MS = 60 * 60_000;

type BoxState = {
  /** Start of the period to list (ISO). */
  after: string;
  /** Listing has reached this time, going backwards (ISO, inclusive). */
  cursor: string;
  /** Keys of the page that ended at `cursor`, so mail at that very instant is not counted twice. */
  seen: string[];
  listed: boolean;
};
type Pending = { key: string; at: string; tries?: number };
type Stored = {
  startedAt: string | null;
  /** Start of the first scan's period. */
  from: string | null;
  paused: boolean;
  /** Set once every mailbox is listed and every found mail is handled; cleared when a re-scan begins. */
  finishedAt: string | null;
  /** The first scan has finished once; later scans only pick up what is new. */
  rescan: boolean;
  error: string | null;
  boxes: Record<string, BoxState>;
  /** `main` mail waiting for compression, newest first. */
  pending: Pending[];
  total: number;
  done: number;
};

type Deps = {
  /** Progress file (`data/knowledge/mail/backfill.json`). */
  file: string;
  now: () => Date;
  /** The scan starts by itself this long after start-up. */
  startDelayMs: number;
  /** Account ids of the connected mailboxes (Gmail and Outlook; chats are not scanned). */
  mailboxes: () => Promise<string[]>;
  /** One page of a mailbox's history, newest first, already filed by the list's rules. */
  list: (
    accountId: string,
    range: { after: string; before: string }
  ) => Promise<{ rows: InboxMessage[]; more: boolean }>;
  /** The mail already has a memory record. */
  filed: (key: string) => boolean;
  /** Compressions still allowed this hour. */
  capacity: () => number;
  /** Hands one old mail to the compression queue (low priority). */
  enqueue: (key: string) => void;
  /** Records that the scan paused because the model keeps failing. */
  audit?: (event: Record<string, unknown>) => void;
};

const EMPTY: Stored = {
  startedAt: null,
  from: null,
  paused: false,
  finishedAt: null,
  rescan: false,
  error: null,
  boxes: {},
  pending: [],
  total: 0,
  done: 0,
};
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 300);

/**
 * The first scan of the mailboxes: lists the last half year of each inbox (headers only, newest first), files every
 * mail by the list's rules and queues the `main` ones for compression at the hourly rate. Progress is saved after
 * every step, so a restart continues where it stopped; mail that already has a memory record is not processed again.
 * Once finished it keeps accumulating: the last day is listed again every 24 hours.
 */
export class MailBackfill {
  private state: Stored | null = null;
  private readonly armedAt: number;
  private readonly inFlight = new Set<string>();
  private streak = 0;
  private holdUntil = 0;
  private busy = false;

  constructor(private readonly deps: Deps) {
    this.armedAt = deps.now().getTime();
  }

  private load(): Stored {
    if (!this.state) {
      let saved: Partial<Stored> = {};
      try {
        saved = readJson<Partial<Stored>>(this.deps.file, {});
      } catch {
        /* An unreadable progress file: the scan starts over; mail already filed is skipped anyway. */
      }
      this.state = {
        ...EMPTY,
        ...saved,
        boxes: { ...saved.boxes },
        pending: Array.isArray(saved.pending) ? saved.pending : [],
      };
    }
    return this.state;
  }

  private save(): void {
    atomicWrite(this.deps.file, this.load());
  }

  view(): InboxBackfillState {
    const state = this.load();
    return {
      running: Boolean(state.startedAt) && !state.paused && !state.finishedAt,
      paused: state.paused,
      from: state.from,
      total: state.total,
      done: state.done,
      error: state.error,
    };
  }

  /** Starts the scan now (also ends a pause); when the first scan is done, lists the recent mail again. */
  start(): InboxBackfillState {
    const state = this.load();
    const now = this.deps.now();
    state.paused = false;
    if (!state.startedAt) this.begin(state, now);
    else if (state.finishedAt) this.rescan(state, now);
    this.save();
    return this.view();
  }

  /** Stops listing and feeding until `resume`; mail already handed to the queue is still finished. */
  pause(): InboxBackfillState {
    this.load().paused = true;
    this.save();
    return this.view();
  }

  resume(): InboxBackfillState {
    this.load().paused = false;
    this.save();
    return this.view();
  }

  private begin(state: Stored, now: Date): void {
    state.startedAt = now.toISOString();
    state.from = new Date(now.getTime() - BACKFILL_DAYS * DAY_MS).toISOString();
  }

  private rescan(state: Stored, now: Date): void {
    const after = new Date(Date.parse(state.finishedAt ?? now.toISOString()) - DAY_MS).toISOString();
    for (const id of Object.keys(state.boxes))
      state.boxes[id] = { after, cursor: now.toISOString(), seen: [], listed: false };
    state.finishedAt = null;
    state.rescan = true;
  }

  /** A queued mail was handled (by this scan or because it also arrived as new mail). */
  settle(event: MailEvent): void {
    const state = this.load();
    this.inFlight.delete(event.key);
    const index = state.pending.findIndex((item) => item.key === event.key);
    if (index < 0) return;
    const [item] = state.pending.splice(index, 1);
    if (event.status === 'filed' || event.status === 'skipped') {
      this.streak = 0;
      state.done++;
      if (state.error?.startsWith('Compression')) state.error = null;
    } else if (event.status === 'deferred') {
      state.pending.splice(index, 0, item);
    } else {
      this.streak++;
      item.tries = (item.tries ?? 0) + 1;
      if (this.streak >= FAILURE_STREAK) {
        // Several mails in a row failed: the model is unavailable. Nothing is given up; try again later.
        const waiting = this.deps.now().getTime() < this.holdUntil;
        this.holdUntil = this.deps.now().getTime() + HOLD_MS;
        if (!waiting)
          this.deps.audit?.({
            action: 'mail-scan-hold',
            until: new Date(this.holdUntil).toISOString(),
            failures: this.streak,
            error: (event.error ?? '').slice(0, 300),
          });
        state.error = 'Compression keeps failing; trying again in an hour: ' + (event.error ?? '');
        state.pending.push(item);
      } else if (item.tries >= MAX_TRIES) {
        state.done++;
        state.error = 'Compression failed for one mail; it was left out: ' + (event.error ?? '');
      } else state.pending.push(item);
    }
    this.finishIfDone(state);
    this.save();
  }

  private finishIfDone(state: Stored, connected?: string[]): void {
    if (!state.startedAt || state.finishedAt || state.pending.length || this.inFlight.size) return;
    const ids = connected ?? Object.keys(state.boxes);
    if (!ids.length || ids.some((id) => !state.boxes[id]?.listed)) return;
    state.finishedAt = this.deps.now().toISOString();
  }

  /**
   * One step, called every minute: starts the scan when its time has come, lists a few pages, hands a few old mails
   * to the compression queue when the hourly rate allows. Returns whether the visible state changed.
   */
  async tick(): Promise<boolean> {
    if (this.busy) return false;
    this.busy = true;
    const before = JSON.stringify(this.view());
    try {
      const state = this.load();
      const now = this.deps.now();
      if (!state.startedAt) {
        if (now.getTime() - this.armedAt < this.deps.startDelayMs) return false;
        this.begin(state, now);
      }
      if (state.paused) return JSON.stringify(this.view()) !== before;
      let connected: string[];
      try {
        connected = await this.deps.mailboxes();
      } catch {
        // The connections are not available yet (start-up): try again next minute.
        return JSON.stringify(this.view()) !== before;
      }
      if (state.finishedAt && now.getTime() - Date.parse(state.finishedAt) >= RESCAN_MS) this.rescan(state, now);
      for (const id of connected) {
        if (state.boxes[id]) continue;
        // A mailbox connected later is scanned over the same period.
        state.boxes[id] = {
          after: state.from ?? now.toISOString(),
          cursor: now.toISOString(),
          seen: [],
          listed: false,
        };
        state.finishedAt = null;
      }
      for (let page = 0; page < PAGES_PER_TICK; page++) {
        // The mailbox that is least far back goes next, so mail is found newest first across mailboxes.
        const id = connected
          .filter((item) => !state.boxes[item].listed)
          .toSorted((a, b) => state.boxes[b].cursor.localeCompare(state.boxes[a].cursor))[0];
        if (!id) break;
        try {
          await this.listPage(state, id);
          if (state.error && !state.error.startsWith('Compression')) state.error = null;
        } catch (error) {
          state.error = message(error);
          break;
        }
      }
      this.feed(state, now);
      this.finishIfDone(state, connected);
      this.save();
      return JSON.stringify(this.view()) !== before;
    } finally {
      this.busy = false;
    }
  }

  private async listPage(state: Stored, id: string): Promise<void> {
    const box = state.boxes[id];
    const { rows, more } = await this.deps.list(id, { after: box.after, before: box.cursor });
    const seen = new Set(box.seen);
    const fresh = rows.filter((row) => !seen.has(row.key));
    const queued = new Set(state.pending.map((item) => item.key));
    for (const row of fresh) {
      if (row.category !== 'main' || queued.has(row.key)) continue;
      const filed = this.deps.filed(row.key);
      // A re-scan only counts what is new; the first scan counts every mail of the period.
      if (filed && state.rescan) continue;
      state.total++;
      if (filed) state.done++;
      else {
        queued.add(row.key);
        state.pending.push({ key: row.key, at: row.receivedAt });
      }
    }
    state.pending.sort((a, b) => (a.tries ?? 0) - (b.tries ?? 0) || b.at.localeCompare(a.at));
    const cursor = Date.parse(box.cursor);
    const after = Date.parse(box.after);
    if (!more) {
      box.listed = true;
      return;
    }
    // Dates come from the mails' own headers and can be off: only those inside the period move the cursor.
    const inside = rows.map((row) => Date.parse(row.receivedAt)).filter((time) => time >= after && time <= cursor);
    let next = inside.length ? Math.min(...inside) : cursor - 60_000;
    // A full page with nothing new: more mail at this very instant than one page holds. Step past it.
    if (next >= cursor && !fresh.length) next = cursor - 1000;
    box.seen = next >= cursor ? [...box.seen, ...fresh.map((row) => row.key)].slice(-200) : rows.map((row) => row.key);
    box.cursor = new Date(Math.min(next, cursor)).toISOString();
    if (next < after) box.listed = true;
  }

  private feed(state: Stored, now: Date): void {
    if (now.getTime() < this.holdUntil) return;
    const room = Math.min(FEED, this.deps.capacity()) - this.inFlight.size;
    if (room <= 0) return;
    for (const item of state.pending.filter((entry) => !this.inFlight.has(entry.key)).slice(0, room)) {
      this.inFlight.add(item.key);
      this.deps.enqueue(item.key);
    }
  }
}
