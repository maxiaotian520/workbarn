/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import type { AskBlockQuestion } from '@/common/platformTypes';

/**
 * 手机遥控 (phone remote): the contract between the small web page a paired phone opens and the main process that serves
 * it. The page can only do what is listed here: read conversations, write to one, stop it, and answer its requests.
 */

/** A paired phone as Settings lists it. The secret itself never leaves the phone. */
export type PhoneDevice = { id: string; name: string; pairedAt: number; lastSeenAt: number };

/** Why the page is not being served although it is switched on. */
export type PhoneRemoteProblem = 'noTailscale' | 'portBusy' | 'failed';

export type PhoneRemoteStatus = {
  enabled: boolean;
  /** Address of the page on the user's private Tailscale network; empty while it is not served. */
  url: string;
  problem?: PhoneRemoteProblem;
  devices: PhoneDevice[];
};

/** A one-time link that pairs one phone; shown as a QR code on the computer only. */
export type PhonePairing = { url: string; expiresAt: number };

export type PhoneConversationState = 'approval' | 'running' | 'waiting' | 'idle';

export type PhoneConversation = {
  id: string;
  title: string;
  project: string;
  state: PhoneConversationState;
  updatedAt: number;
};

export type PhoneMessage = {
  id: string;
  role: 'user' | 'assistant' | 'notice';
  text: string;
  createdAt: number;
  /** Names of the files the user attached to it. */
  files?: string[];
  /** In a group chat: the member who wrote it. */
  from?: string;
};

/** An action the agent wants the user to allow. */
export type PhoneApproval = {
  id: string;
  title: string;
  detail: string;
  options: Array<{ value: string; label: string }>;
  /** Set for a structured question of the agent: answered with choices instead of an option. */
  questions?: AskBlockQuestion[];
};

export type PhoneConversationView = PhoneConversation & {
  agent: string;
  /** Oldest first. */
  messages: PhoneMessage[];
  /** Pass as `before` to read older messages; empty when there are none. */
  older: string;
  approvals: PhoneApproval[];
  /** Questions at the end of the latest reply, answered with an ordinary message. */
  ask: AskBlockQuestion[];
  /** The tool the agent used last, while it is working. */
  activity: string;
  /** Sub-agents and commands that still run although the reply is there. */
  background: number;
  /** Whether a message can be sent right now. */
  canSend: boolean;
};

/** Error codes of the page's requests (the page words them). */
export type PhoneErrorCode =
  | 'unauthorized'
  | 'forbidden'
  | 'pairingExpired'
  | 'tooManyDevices'
  | 'notFound'
  | 'busy'
  | 'gone'
  | 'invalid'
  | 'unavailable';

export const PHONE_MESSAGE_MAX = 20_000;
