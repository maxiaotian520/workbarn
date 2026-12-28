/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import { networkInterfaces } from 'node:os';
import type { PhoneDevice, PhonePairing, PhoneRemoteProblem, PhoneRemoteStatus } from '@/common/types/phoneRemote';
import { PhoneAccess } from './access';
import { PhoneConversations, type PhoneConversationDeps } from './conversations';
import { LocalBridge, type Transcribe } from './localBridge';
import { PhoneMessages, type PhoneInbox } from './messages';
import { PhoneServer } from './server';
import { isTailscaleAddress, tailscaleAddress } from './tailscale';

export const PHONE_PORT = 25818;
/** How often the address is looked at again: Tailscale may start after Workbarn, or change its address. */
const WATCH_MS = 20_000;

export type PhoneRemoteDeps = PhoneConversationDeps & {
  /** Where paired phones are remembered (hashes only). */
  devicesFile: string;
  staticDir: string;
  /** Switch and address of the entrance for other programs on this computer; absent in tests. */
  bridge?: { switchFile: string; sessionFile: string };
  /** The Messages page's mail and chats, for that entrance. */
  inbox?: PhoneInbox;
  /** Workbarn's own speech engine, for voice input on the phone through that entrance. */
  transcribe?: Transcribe;
  language: () => string;
  enabled: { get: () => Promise<boolean>; set: (value: boolean) => Promise<void> };
  onPaired: (device: PhoneDevice) => void;
  /** Replaced in tests. */
  address?: () => string;
  port?: number;
};

/** What the entrance for programs on this computer reaches: also the Messages page's mail and chats. */
function entrance(deps: PhoneRemoteDeps): { conversations: PhoneConversations; messages?: PhoneMessages } {
  if (!deps.inbox) return { conversations: new PhoneConversations(deps) };
  const conversations: PhoneConversations = new PhoneConversations({
    ...deps,
    messageContext: (key, more) => messages.context(key, more),
    inboxContext: (account) => messages.assistantContext(account),
  });
  const messages = new PhoneMessages(deps.inbox, conversations, deps.t);
  return { conversations, messages };
}

/**
 * 手机遥控 (phone remote): serves a small page to paired phones on the user's Tailscale network, to follow
 * conversations, write to them, stop them and answer their requests. Off until the user switches it on. It listens on
 * the Tailscale address only, never on the local network or the internet.
 */
export class PhoneRemoteService {
  private readonly access: PhoneAccess;
  private readonly conversations: PhoneConversations;
  private readonly bridge: LocalBridge | null;
  private server: PhoneServer | null = null;
  private url = '';
  private host = '';
  private problem: PhoneRemoteProblem | undefined;
  private enabled = false;
  private timer: NodeJS.Timeout | null = null;
  /** Starts and stops run one after another. */
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly deps: PhoneRemoteDeps) {
    this.access = new PhoneAccess(deps.devicesFile);
    this.conversations = new PhoneConversations(deps);
    this.bridge = deps.bridge
      ? new LocalBridge({ ...deps.bridge, ...entrance(deps), apps: deps.apps, transcribe: deps.transcribe })
      : null;
  }

  async start(): Promise<void> {
    await this.bridge?.start();
    this.enabled = await this.deps.enabled.get();
    if (!this.enabled) return;
    this.watch();
    await this.sync();
  }

  /** Workbarn closes: the page and the local entrance both go. */
  async shutdown(): Promise<void> {
    await Promise.all([this.bridge?.stop(), this.stop()]);
  }

  async stop(): Promise<void> {
    this.enabled = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.access.cancelPairing();
    await this.sync();
  }

  async setEnabled(value: boolean): Promise<PhoneRemoteStatus> {
    await this.deps.enabled.set(value);
    if (value) {
      this.enabled = true;
      this.watch();
      await this.sync();
    } else await this.stop();
    return this.status();
  }

  status(): PhoneRemoteStatus {
    return {
      enabled: this.enabled,
      url: this.url,
      ...(this.enabled && this.problem ? { problem: this.problem } : {}),
      devices: this.access.list(),
    };
  }

  /** The code travels after `#`, which a browser never sends to a server or writes to its log. */
  pairing(): PhonePairing {
    if (!this.url) throw new Error('The phone page is not running.');
    const { code, expiresAt } = this.access.startPairing();
    return { url: `${this.url}/#pair=${code}`, expiresAt };
  }

  revoke(id: string): PhoneRemoteStatus {
    this.access.revoke(id);
    return this.status();
  }

  private watch(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.sync(), WATCH_MS);
    this.timer.unref?.();
  }

  /** Brings the server in line with the switch and the current Tailscale address. */
  private sync(): Promise<void> {
    this.queue = this.queue.then(() => this.syncNow());
    return this.queue;
  }

  private async syncNow(): Promise<void> {
    const host = this.enabled ? (this.deps.address?.() ?? tailscaleAddress(networkInterfaces())) : '';
    if (this.server && host === this.host) return;
    if (this.server) await this.server.close();
    this.server = null;
    this.url = '';
    this.host = '';
    this.problem = this.enabled && !host ? 'noTailscale' : undefined;
    if (!host) return;
    const server = new PhoneServer({
      access: this.access,
      conversations: this.conversations,
      staticDir: this.deps.staticDir,
      allowPeer: (address) => isTailscaleAddress(address) || address === host,
      language: this.deps.language,
      onPaired: this.deps.onPaired,
    });
    try {
      this.url = await server.listen(host, this.deps.port ?? PHONE_PORT);
      this.server = server;
      this.host = host;
    } catch (error) {
      this.problem = (error as NodeJS.ErrnoException).code === 'EADDRINUSE' ? 'portBusy' : 'failed';
      console.warn('[PhoneRemote] Could not start:', error);
    }
  }
}
