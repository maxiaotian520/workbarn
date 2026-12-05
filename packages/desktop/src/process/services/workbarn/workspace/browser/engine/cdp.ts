/**
 * The DevTools-protocol connection of one page (`webContents.debugger`): commands, events, and the child sessions of
 * frames that live in another process (cross-site iframes).
 */

import type { WebContents } from 'electron';
import type { CdpSend } from '../types';

export type CdpListener = (method: string, params: unknown, sessionId?: string) => void;

const PROTOCOL_VERSION = '1.3';
const COMMAND_TIMEOUT_MS = 30_000;

export class CdpConnection {
  private readonly listeners = new Set<CdpListener>();
  private wired = false;

  constructor(private readonly webContents: WebContents) {}

  get attached(): boolean {
    return !this.webContents.isDestroyed() && this.webContents.debugger.isAttached();
  }

  /** Attaches the debugger (again, when something else — DevTools — took it over). */
  attach(): void {
    if (this.webContents.isDestroyed()) throw new Error('The page is closed.');
    const debug = this.webContents.debugger;
    if (!this.wired) {
      this.wired = true;
      debug.on('message', (_event, method: string, params: unknown, sessionId?: string) => {
        for (const listener of this.listeners) {
          try {
            listener(method, params, sessionId || undefined);
          } catch (error) {
            console.warn('[Browser] protocol listener failed:', (error as Error)?.message);
          }
        }
      });
    }
    if (!debug.isAttached()) debug.attach(PROTOCOL_VERSION);
  }

  detach(): void {
    this.listeners.clear();
    if (this.attached) {
      try {
        this.webContents.debugger.detach();
      } catch {
        // Already gone with the page.
      }
    }
  }

  on(listener: CdpListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Sends a command to the page, or to one of its child sessions. Never hangs: a silent page times out. */
  sendTo<T = unknown>(
    sessionId: string | undefined,
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = COMMAND_TIMEOUT_MS
  ): Promise<T> {
    if (this.webContents.isDestroyed()) return Promise.reject(new Error('The page is closed.'));
    if (!this.webContents.debugger.isAttached()) this.attach();
    const command = this.webContents.debugger.sendCommand(method, params ?? {}, sessionId) as Promise<T>;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${method} did not answer within ${timeoutMs} ms.`)), timeoutMs);
    });
    // A late answer after the timeout must not become an unhandled rejection.
    command.catch((): undefined => undefined);
    return Promise.race([command, timeout]).finally(() => clearTimeout(timer));
  }

  send: CdpSend = <T = unknown>(method: string, params?: Record<string, unknown>) =>
    this.sendTo<T>(undefined, method, params);
}

/** The error text Chromium gives when a script context died (navigation) — the caller looks the frame up again. */
export const isContextGone = (error: unknown): boolean =>
  /Cannot find context|context was destroyed|Execution context|No frame|Frame with the given id|Session with given id|Target closed|uniqueContextId not found/i.test(
    (error as Error)?.message ?? String(error)
  );
