/**
 * Shows Workbarn as an agent in Paseo (https://paseo.sh), so its phone app can follow and direct Workbarn's own
 * conversations. Paseo starts this program and speaks the Agent Client Protocol with it (JSON-RPC, one message per line,
 * on stdin/stdout); it passes everything on to Workbarn's local entrance (`phone/localBridge.ts`). No dependencies.
 *
 * WORKBARN_BRIDGE_SESSION  the file with the entrance's address and secret (written by Workbarn at every start)
 * WORKBARN_BRIDGE_STATE    folder that remembers which Paseo session is which Workbarn conversation
 * WORKBARN_BRIDGE_GROUPS   folder whose subfolders only stand for groups in Paseo; Workbarn is not given them. Its
 *                          `groups.json` says where a group's new conversations belong: `{ "<subfolder>": { "group":
 *                          "inbox" } }` (Messages assistant), `{ "account": "<id from /inbox/accounts>" }`,
 *                          `{ "app": "<id from /apps>" }` or `{ "workspace": "<project folder>" }`. Any other
 *                          subfolder: general chats, without a project.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { BASIC_AGENTS, configOptions, defaultChoice, pick, valueOf } from './choices.mjs';
import { accountText, chatText, mailText, tailOf, tailOfAccount } from './mail.mjs';
import { narrow } from './narrow.mjs';

const BUSY_MS = Number(process.env.WORKBARN_BRIDGE_BUSY_MS) || 1500;
const IDLE_MS = Number(process.env.WORKBARN_BRIDGE_IDLE_MS) || 6000;
/** Workbarn answers a message at once; an agent that has not begun by then did not start. */
const START_MS = Number(process.env.WORKBARN_BRIDGE_START_MS) || 90_000;
/** How often an open mail or chat is looked at for something new. */
const MAIL_MS = Number(process.env.WORKBARN_BRIDGE_MAIL_MS) || 30_000;
const HISTORY_PAGES = 3;
/** Pieces of a chat that are remembered, to give Paseo the same history again. */
const PIECES_MAX = 40;
const AGENTS_KEPT_MS = 60_000;
/** Paseo sets a reopened conversation to what it remembers of it within this time. */
const REOPEN_MS = 15_000;
const SESSION_FILE = process.env.WORKBARN_BRIDGE_SESSION ?? '';
/** Sent instead of a message: ends the reply and everything the agent has running, also once the reply is there. */
const STOP = /^\/?(?:stop|停|停止|停下|停掉|全部停止|停止后台)[。.!！]?$/i;
const COMMANDS = [{ name: 'stop', description: '全部停止：正在答的、子 agent 和后台命令' }];
/** Said for pictures without words: a message of Workbarn has some. */
const ONLY_IMAGES = '请看图片。';
/** All pictures of a message, in base64; the entrance takes a little more. */
const IMAGES_MAX = 44 * 1024 * 1024;
const STATE_DIR = process.env.WORKBARN_BRIDGE_STATE ?? '';
const GROUPS_DIR = process.env.WORKBARN_BRIDGE_GROUPS ?? '';

const MESSAGES = {
  offline: 'Workbarn 没有打开，或者手机入口没有启用。请先在电脑上打开 Workbarn。',
  busy: 'Workbarn 正在处理上一条消息，等它说完或先点停止，再发送。',
  notFound: '这个对话在 Workbarn 里找不到了。',
  invalid: 'Workbarn 没有接受这个请求（内容为空、太长，或文件夹不存在）。',
  noImages: '电脑上的 Workbarn 版本还收不到图片，消息没有发出。请先更新 Workbarn，或去掉图片再发。',
  bigImages: '图片加起来太大，消息没有发出。请少发几张。',
  unavailable: 'Workbarn 暂时没有响应，请稍后再试。',
};

class BridgeError extends Error {
  constructor(code) {
    super(MESSAGES[code] ?? `${MESSAGES.unavailable}（${code}）`);
    this.code = code;
  }
}

/** Read every time: Workbarn takes a new port and secret at each start. */
function entranceNow() {
  let entrance;
  try {
    entrance = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
  } catch {
    throw new BridgeError('offline');
  }
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(entrance.url)) throw new BridgeError('offline');
  return entrance;
}

async function workbarn(method, route, body) {
  const entrance = entranceNow();
  const response = await fetch(entrance.url + route, {
    method,
    headers: { authorization: `Bearer ${entrance.secret}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(60_000),
  }).catch((error) => {
    throw new BridgeError(error?.name === 'TimeoutError' ? 'unavailable' : 'offline');
  });
  const value = await response.json().catch(() => ({}));
  if (!response.ok) throw new BridgeError(value.error ?? 'unavailable');
  return value;
}

// --- JSON-RPC -------------------------------------------------------------------------------------------------------

const waiting = new Map();
let nextId = 1;
const write = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const update = (sessionId, value) => write({ method: 'session/update', params: { sessionId, update: value } });
const ask = (method, params) =>
  new Promise((resolve) => {
    const id = `w${nextId++}`;
    waiting.set(id, resolve);
    write({ id, method, params });
  });

// --- Sessions -------------------------------------------------------------------------------------------------------

const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
/** Where a conversation that Paseo starts in this folder belongs in Workbarn. */
const placeOf = (cwd) => {
  if (!GROUPS_DIR || !samePath(path.dirname(path.resolve(cwd)), GROUPS_DIR)) return { workspace: cwd };
  let groups = {};
  try {
    groups = JSON.parse(fs.readFileSync(path.join(GROUPS_DIR, 'groups.json'), 'utf8'));
  } catch {
    // Without the file every group is one of general chats.
  }
  return { workspace: '', ...groups[path.basename(path.resolve(cwd))] };
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sessions = new Map();

/** A session that Paseo opened has its own id until its first message makes it a Workbarn conversation. */
const stateFile = (id) => path.join(STATE_DIR, `${id}.json`);
const recall = (id) => {
  try {
    return JSON.parse(fs.readFileSync(stateFile(id), 'utf8'));
  } catch {
    return null;
  }
};
const remember = (id, value) => {
  if (!STATE_DIR) return;
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(stateFile(id), JSON.stringify(value));
};

/**
 * What Paseo has been given of a conversation: message id → length of the text. Paseo keeps its own copy and shows that
 * once it has closed this program after an idle hour; whatever was said meanwhile must then be given as new messages.
 */
const GIVEN_MAX = 500;
const givenFile = (id) => path.join(STATE_DIR, 'given', `${id}.json`);
const recallGiven = (id) => {
  try {
    return JSON.parse(fs.readFileSync(givenFile(id), 'utf8'));
  } catch {
    return null;
  }
};
const rememberGiven = (id, sent, questions, choice, mail) => {
  if (!STATE_DIR) return;
  const given = Object.fromEntries([...sent].slice(-GIVEN_MAX).map(([message, text]) => [message, text.length]));
  try {
    fs.mkdirSync(path.dirname(givenFile(id)), { recursive: true });
    fs.writeFileSync(
      givenFile(id),
      JSON.stringify({ given, questions, choice, narrow: true, ...(mail ? { mail } : {}) })
    );
  } catch (error) {
    // Only the next opening suffers: it repeats or misses a message.
    console.error('[workbarn] could not remember what was given:', error.message);
  }
};

/** The agents Workbarn offers; the last known ones while it is closed. */
let agentsKept = { at: 0, agents: null };
async function agentsNow() {
  if (agentsKept.agents && Date.now() - agentsKept.at < AGENTS_KEPT_MS) return agentsKept.agents;
  const file = 'agents';
  const agents = await workbarn('GET', '/agents').catch(() => null);
  if (agents?.length) {
    remember(file, agents);
    agentsKept = { at: Date.now(), agents };
    return agents;
  }
  return agentsKept.agents ?? recall(file) ?? BASIC_AGENTS;
}

/** An account's own session shows its newest messages; what is said there is about all of them. */
const isAccount = (id) => id.startsWith('account-');
/** Sessions of a mail, chat or account: they show it, and become a Workbarn conversation with the first message. */
const isMail = (id) => id.startsWith('mail-') || isAccount(id);

/** While a reply is being written its hidden ending may be half there. */
const visible = (text) => text.replace(/<!--(?:(?!-->)[\s\S])*$/, '').replace(/<!?-?$/, '');
/** The user's message with the names of the files attached to it. */
const withFiles = ({ text, files = [] }) => [visible(text), ...files.map((name) => `📎 ${name}`)].join('\n');

class Session {
  constructor(id, cwd, conversation, agents) {
    Object.assign(this, { id, cwd, conversation, agents });
    /** Who answers and how. `picked`: what was changed in Paseo; Workbarn learns of it with the next message. */
    this.choice = defaultChoice(agents);
    this.picked = new Set();
    this.reopened = null;
    this.answeredBy = '';
    /** Message id → the text Paseo has been given. */
    this.sent = new Map();
    this.asked = new Set();
    this.questions = '';
    this.activity = '';
    /** In a group chat: the member whose words Paseo was given last. */
    this.speaker = '';
    /** Background work the user was told of. */
    this.told = 0;
    this.turn = null;
    this.closed = false;
    this.wake = null;
    this.backlog = null;
    /** The mail or chat as it was given: its pieces, and how the last one ended. */
    this.mail = isMail(id) ? { pieces: [], tail: '' } : null;
    this.mailAt = 0;
  }

  /** The mail or chat itself, before what was said about it. */
  async openMail() {
    const known = recallGiven(this.id);
    if (known?.mail) this.mail = known.mail;
    this.questions = known?.questions ?? '';
    for (const piece of this.mail.pieces) this.give(piece);
    // What came since is given once the conversation is open.
    if (!this.mail.pieces.length) await this.lookAtMail();
    else {
      const item = await workbarn('GET', `/inbox/${this.id}`).catch(() => null);
      if (item) this.adopt(item.conversation);
    }
  }

  give(piece) {
    update(this.id, {
      sessionUpdate: 'agent_message_chunk',
      messageId: piece.id,
      content: { type: 'text', text: piece.text },
    });
  }

  async lookAtMail() {
    this.mailAt = Date.now();
    const item = await workbarn('GET', `/inbox/${this.id}`);
    if (this.closed) return;
    const { pieces, tail } = this.mail;
    const account = isAccount(this.id);
    const isEmail = item.kind === 'email';
    const text = account
      ? accountText(item, tail)
      : isEmail
        ? pieces.length
          ? ''
          : mailText(item)
        : chatText(item, tail);
    if (text) {
      const piece = { id: `piece-${randomUUID()}`, text };
      this.give(piece);
      this.mail = {
        pieces: [...pieces, piece].slice(-PIECES_MAX),
        tail: account ? tailOfAccount(item, tail) : tailOf(item.body),
      };
      this.note();
    }
    this.adopt(item.conversation);
  }

  /** The conversation about it may have been started at the computer. */
  adopt(conversation) {
    if (!conversation || this.turn || conversation === this.conversation) return;
    this.conversation = conversation;
    remember(this.id, { conversation, cwd: this.cwd });
  }

  /**
   * The first look at a conversation: its latest messages, oldest first. When Paseo had it open before, only what it was
   * given then counts as history (Paseo ignores history it has a copy of); the rest waits in `backlog` until the
   * conversation is open and follows as new messages.
   */
  async replay() {
    let view = await workbarn('GET', `/conversations/${this.conversation}`);
    const pages = [view.messages];
    let { older } = view;
    for (let page = 1; page < HISTORY_PAGES && older; page += 1) {
      const earlier = await workbarn('GET', `/conversations/${this.conversation}?before=${encodeURIComponent(older)}`);
      pages.unshift(earlier.messages);
      older = earlier.older;
    }
    view = { ...view, messages: pages.flat() };
    const known = recallGiven(this.id);
    if (known?.choice) this.reopened = { at: Date.now(), choice: known.choice };
    if (!known) {
      this.show(view, true);
      return;
    }
    const old = view.messages
      .filter((message) => known.given[message.id] !== undefined)
      .map((message) => {
        const given = known.given[message.id];
        // Lengths noted before tables were narrowed: such a message had been given whole.
        return { ...message, given: known.narrow || given < visible(message.text).length ? given : Infinity };
      });
    this.questions = known.questions;
    this.show({ ...view, messages: old, activity: '', ask: [], approvals: [] }, true);
    this.backlog = view;
  }

  options() {
    return this.isGroup ? configOptions(this.agents, this.choice, false) : configOptions(this.agents, this.choice);
  }

  /** What Workbarn has the conversation set to; a pick that was not sent yet stays. */
  async refresh(tell = true) {
    if (!this.conversation) return;
    const setup = await workbarn('GET', `/conversations/${this.conversation}/setup`).catch(() => null);
    if (!setup || this.closed) return;
    const { reason, by, agents: members, ...choice } = setup;
    // In a group chat only its members can answer; they come and go at the computer.
    const others = members && JSON.stringify(members) !== JSON.stringify(this.agents);
    if (members) Object.assign(this, { agents: members, isGroup: true });
    // Auto says whom it chose, as the tag in the chat does.
    if (this.turn && choice.agent === 'auto' && by && `${by}${reason}` !== this.answeredBy) {
      this.answeredBy = `${by}${reason}`;
      this.step(`Auto 选了 ${by}${reason ? `：${reason}` : ''}`);
    }
    if (this.picked.size || (!others && JSON.stringify(choice) === JSON.stringify(this.choice))) return;
    this.choice = choice;
    if (tell) this.tellOptions();
  }

  /** After the answer to the request that opened the session: Paseo does not know it before. */
  tellCommands() {
    setTimeout(() => {
      if (!this.closed) update(this.id, { sessionUpdate: 'available_commands_update', availableCommands: COMMANDS });
    }, 200);
  }

  tellOptions() {
    update(this.id, { sessionUpdate: 'config_option_update', configOptions: this.options() });
    this.note();
  }

  note() {
    rememberGiven(this.id, this.sent, this.questions, this.choice, this.mail);
  }

  step(title) {
    update(this.id, {
      sessionUpdate: 'tool_call',
      toolCallId: `activity-${randomUUID()}`,
      title,
      kind: 'other',
      status: 'completed',
    });
  }

  /** A selector was changed in Paseo. */
  set(option, value) {
    const now = valueOf(this.choice, option);
    if (value === now) return;
    const { reopened } = this;
    if (reopened && Date.now() - reopened.at < REOPEN_MS && valueOf(reopened.choice, option) === value) {
      // Not the user: Paseo restores what it remembers, but the conversation was changed at the computer since.
      setTimeout(() => !this.closed && this.tellOptions(), 500);
      return;
    }
    const next = pick(this.agents, this.choice, option, value);
    if (!next) throw new BridgeError('invalid');
    this.choice = next;
    this.picked.add(option === 'mode' ? 'search' : 'agent');
    if (this.conversation) this.note();
  }

  /** Tells Paseo what it has not been told yet. `everything`: also the user's own messages. */
  show(view, everything = false) {
    let changed = false;
    for (const message of view.messages) {
      const before = this.sent.get(message.id);
      const settled = view.state !== 'running' || message !== view.messages.at(-1);
      const full =
        message.role === 'notice'
          ? `⚠ ${message.text}`
          : message.role === 'assistant'
            ? narrow(visible(message.text), settled)
            : withFiles(message);
      const text = message.given === undefined ? full : full.slice(0, message.given);
      if (!text || text === before) continue;
      const mine = message.role === 'user';
      if (mine && this.turn && !everything && visible(message.text) === this.turn.text) {
        this.sent.set(message.id, text);
        changed = true;
        continue;
      }
      // A reply grows while it is written; one that was rewritten is given again as a message of its own.
      const grows = before !== undefined && text.startsWith(before);
      if (before !== undefined && !grows && view.state === 'running') continue;
      this.sent.set(message.id, text);
      changed = true;
      // While a message from Paseo is being answered, Paseo drops other user messages: those are shown as a quote.
      const quote = mine && this.turn && !everything;
      // A member is named where it begins to speak.
      const { from = '' } = message;
      const name = !mine && from && from !== this.speaker ? `**${from}：**\n\n` : '';
      this.speaker = from;
      const added = name + (grows ? text.slice(before.length) : text);
      update(this.id, {
        sessionUpdate: mine && !quote ? 'user_message_chunk' : 'agent_message_chunk',
        messageId: before === undefined || grows ? message.id : `${message.id}-${text.length}`,
        content: { type: 'text', text: quote ? `> 你在电脑上发的：${added.replaceAll('\n', '\n> ')}\n\n` : added },
      });
      if (!mine && this.turn) this.turn.answered = true;
    }
    if (view.activity && view.activity !== this.activity) this.step(view.activity);
    this.activity = view.activity;
    // Questions at the end of a reply are answered with an ordinary message, so the choices are written out.
    const questions = view.ask
      .map((row) => [row.question, ...row.options.map((option, index) => `${index + 1}. ${option.label}`)].join('\n'))
      .join('\n\n');
    if (questions && questions !== this.questions)
      update(this.id, {
        sessionUpdate: 'agent_message_chunk',
        messageId: `ask-${view.messages.at(-1)?.id ?? randomUUID()}`,
        content: { type: 'text', text: `**等你回答，直接回复即可：**\n\n${questions}` },
      });
    // A history look at an earlier state has no questions of its own; the ones asked then stay remembered.
    if (questions !== this.questions && !(everything && !questions)) {
      this.questions = questions;
      changed = true;
    }
    if (changed) this.note();
    // An agent may use the same id again later, so an approval that is gone is forgotten.
    const open = new Set(view.approvals.map((approval) => approval.id));
    for (const id of this.asked) if (!open.has(id)) this.asked.delete(id);
    for (const approval of view.approvals) {
      if (this.asked.has(approval.id)) continue;
      this.asked.add(approval.id);
      void this.request(approval).catch((error) => {
        this.asked.delete(approval.id);
        if (error.code !== 'gone') console.error('[workbarn] approval failed:', error.message);
      });
    }
  }

  async request(approval) {
    const route = `/conversations/${this.conversation}`;
    if (approval.questions) {
      const answers = [];
      for (const row of approval.questions) {
        const picked = await this.choose(
          row.question,
          '',
          row.options.map((option) => ({ optionId: option.label, name: option.label, allow: true }))
        );
        if (picked === undefined) return;
        if (picked === null) {
          await workbarn('POST', `${route}/answer`, { approval: approval.id, answers: null });
          return;
        }
        answers.push([picked]);
      }
      await workbarn('POST', `${route}/answer`, { approval: approval.id, answers });
      return;
    }
    const picked = await this.choose(
      approval.title,
      approval.detail,
      approval.options.map((option) => ({
        optionId: option.value,
        name: option.label,
        allow: !/cancel|reject|deny|decline|abort/i.test(option.value),
      }))
    );
    if (picked) await workbarn('POST', `${route}/approve`, { approval: approval.id, value: picked });
  }

  /**
   * The chosen option; null when the user turned a question down; undefined when nobody answered. Every way to allow is
   * sent as `allow_once`: Paseo then treats the request as a choice and its "Auto Accept" leaves it to the user.
   */
  async choose(title, detail, options) {
    const rows = options.map(({ optionId, name, allow }) => ({
      optionId,
      name,
      kind: allow ? 'allow_once' : 'reject_once',
    }));
    const only = rows.filter((row) => row.kind === 'allow_once');
    const canReject = rows.length > only.length;
    const extra = canReject ? [] : [{ optionId: ' dismiss', name: '不回答', kind: 'reject_once' }];
    const result = await ask('session/request_permission', {
      sessionId: this.id,
      toolCall: {
        toolCallId: `approval-${randomUUID()}`,
        title,
        kind: 'other',
        status: 'pending',
        content: [{ type: 'content', content: { type: 'text', text: detail || title } }],
      },
      options: [...rows, ...extra],
    });
    const optionId = result?.outcome?.outcome === 'selected' ? result.outcome.optionId : undefined;
    return optionId === ' dismiss' ? null : optionId;
  }

  /** Follows the conversation for as long as Paseo has it open, so work done at the computer shows up as well. */
  async follow() {
    if (this.following) return;
    this.following = true;
    if (this.backlog) this.show(this.backlog);
    this.backlog = null;
    while (!this.closed) {
      let busy = Boolean(this.turn);
      if (this.mail && !busy && Date.now() - this.mailAt >= MAIL_MS)
        // Gone from the list, or Workbarn is closed: what was given stays.
        await this.lookAtMail().catch(() => {});
      if (!this.conversation) {
        await Promise.race([sleep(IDLE_MS), new Promise((resolve) => (this.wake = resolve))]);
        continue;
      }
      try {
        const view = await workbarn('GET', `/conversations/${this.conversation}`);
        if (this.closed) return;
        busy ||= view.state === 'running' || view.state === 'approval';
        this.show(view);
        // The computer may have changed who answers; a turn that ended is when that shows.
        if (this.wasBusy && !busy) void this.refresh();
        this.wasBusy = busy;
        this.settle(view);
      } catch (error) {
        if (this.turn && error.code === 'notFound') this.finish(null, error);
        else if (this.turn && Date.now() - this.turn.seenAt > START_MS) this.finish(null, error);
      }
      await Promise.race([sleep(busy ? BUSY_MS : IDLE_MS), new Promise((resolve) => (this.wake = resolve))]);
    }
  }

  settle(view) {
    const { turn } = this;
    if (!turn) return;
    turn.seenAt = Date.now();
    if (view.state === 'running' || view.state === 'approval') {
      turn.began = true;
      turn.quiet = 0;
      return;
    }
    // Two quiet looks in a row: between two steps the agent can seem idle for a moment.
    if (turn.began || turn.answered) turn.quiet += 1;
    if (turn.quiet >= 2) this.tellBackground(view);
    if (turn.quiet >= 2) this.finish(turn.cancelled ? 'cancelled' : 'end_turn');
    else if (turn.cancelled && !turn.began) this.finish('cancelled');
    else if (Date.now() - turn.startedAt > START_MS) this.finish(null, new BridgeError('unavailable'));
  }

  /** Paseo has no stop button once the reply is there, so what still runs is said with the way to end it. */
  tellBackground({ background = 0 }) {
    if (background && background !== this.told && !this.turn.cancelled)
      this.say(`⏳ 后台还有 ${background} 个任务在跑。要全部停掉，发送「停止」。`);
    this.told = background;
  }

  say(text) {
    update(this.id, {
      sessionUpdate: 'agent_message_chunk',
      messageId: `note-${randomUUID()}`,
      content: { type: 'text', text },
    });
  }

  async stopAll() {
    let left = 0;
    if (this.conversation) {
      await this.cancel();
      left = (await workbarn('GET', `/conversations/${this.conversation}`)).background ?? 0;
    }
    this.told = left;
    this.say(left ? `还有 ${left} 个后台任务没停下，请再发一次「停止」。` : '已全部停止：回答、子 agent 和后台命令。');
    return { stopReason: 'end_turn' };
  }

  finish(stopReason, error) {
    const { turn } = this;
    this.turn = null;
    if (turn) void this.refresh();
    if (error) turn?.reject(error);
    else turn?.resolve({ stopReason });
  }

  async prompt(text, images) {
    if (STOP.test(text.trim())) return this.stopAll();
    if (this.turn) throw new BridgeError('busy');
    if (images.length && !entranceNow().images) throw new BridgeError('noImages');
    if (images.reduce((sum, { data }) => sum + data.length, 0) > IMAGES_MAX) throw new BridgeError('bigImages');
    const pictures = images.length ? { images } : {};
    const now = Date.now();
    const done = new Promise((resolve, reject) => {
      this.turn = { text: text.trim(), startedAt: now, seenAt: now, quiet: 0, resolve, reject };
    });
    try {
      if (this.conversation) {
        // What was said before this message belongs to earlier turns.
        if (!this.following) this.show(this.backlog ?? (await workbarn('GET', `/conversations/${this.conversation}`)));
        this.backlog = null;
        this.turn.answered = false;
        const { agent, model, effort, search } = this.choice;
        await workbarn('POST', `/conversations/${this.conversation}/messages`, {
          text,
          ...pictures,
          ...(this.picked.has('agent') ? { agent, model, effort } : {}),
          ...(this.picked.has('search') ? { search } : {}),
        });
      } else {
        const created = await workbarn('POST', '/conversations', {
          ...(this.mail ? { message: this.id } : placeOf(this.cwd)),
          ...this.choice,
          text,
          ...pictures,
        });
        this.conversation = created.id;
        remember(this.id, { conversation: created.id, cwd: this.cwd });
      }
    } catch (error) {
      this.turn = null;
      throw error;
    }
    this.picked.clear();
    this.reopened = null;
    void this.refresh();
    this.wake?.();
    void this.follow();
    return done;
  }

  async cancel() {
    if (this.turn) this.turn.cancelled = true;
    if (this.conversation) await workbarn('POST', `/conversations/${this.conversation}/stop`, {});
    this.wake?.();
  }

  close() {
    this.closed = true;
    this.wake?.();
    if (this.turn) this.finish('cancelled');
  }
}

const opened = (params) => {
  const session = sessions.get(params.sessionId);
  if (!session) throw new BridgeError('notFound');
  return session;
};

const METHODS = {
  initialize: () => ({
    protocolVersion: 1,
    agentInfo: { name: 'workbarn', title: 'Workbarn', version: '1.0.0' },
    agentCapabilities: {
      loadSession: true,
      promptCapabilities: { image: true, audio: false, embeddedContext: false },
      sessionCapabilities: { list: {}, close: {} },
    },
    authMethods: [],
  }),
  // Nothing is created in Workbarn yet: Paseo also opens sessions only to look at the agent.
  'session/new': async ({ cwd }) => {
    const id = `new-${randomUUID()}`;
    const session = new Session(id, cwd, '', await agentsNow());
    sessions.set(id, session);
    session.tellCommands();
    return { sessionId: id, configOptions: session.options() };
  },
  'session/list': async ({ cwd }) => {
    const rows = await workbarn('GET', '/conversations');
    return {
      sessions: rows
        .filter((row) => row.workspace && (!cwd || samePath(row.workspace, cwd)))
        .map((row) => ({
          sessionId: row.id,
          cwd: path.resolve(row.workspace),
          title: row.title || row.project,
          updatedAt: new Date(row.updatedAt).toISOString(),
        })),
    };
  },
  'session/load': async ({ sessionId, cwd }) => {
    const own = sessionId.startsWith('new-') || isMail(sessionId);
    const known = own ? recall(sessionId) : { conversation: sessionId };
    const session = new Session(sessionId, cwd, known?.conversation ?? '', await agentsNow());
    sessions.get(sessionId)?.close();
    sessions.set(sessionId, session);
    session.tellCommands();
    if (session.mail) await session.openMail();
    if (session.conversation) {
      // The conversation about a mail may be gone; the mail is still there to start another.
      await session.replay().catch((error) => {
        if (!session.mail || error.code !== 'notFound') throw error;
        session.conversation = '';
      });
    }
    if (session.conversation || session.mail) {
      await session.refresh(false);
      session.note();
      // After the answer to this request, or Paseo would take what follows for history.
      setTimeout(() => void session.follow(), 200);
    }
    return { configOptions: session.options() };
  },
  'session/set_config_option': (params) => {
    const session = opened(params);
    session.set(params.configId, params.value);
    return { configOptions: session.options() };
  },
  'session/prompt': (params) => {
    const isImage = (block) => block.type === 'image' && block.data;
    const images = params.prompt.filter(isImage).map(({ data, mimeType }) => ({ data, mimeType }));
    const text = params.prompt
      .filter((block) => !isImage(block))
      .map((block) => (block.type === 'text' ? block.text : (block.uri ?? '')))
      .filter((part) => part?.trim())
      .join('\n');
    return opened(params).prompt(text || (images.length ? ONLY_IMAGES : ''), images);
  },
  'session/cancel': (params) => opened(params).cancel(),
  'session/close': (params) => {
    sessions.get(params.sessionId)?.close();
    sessions.delete(params.sessionId);
    return {};
  },
};

if (process.argv.includes('--version')) {
  console.log('1.0.0');
  process.exit(0);
}

const lines = readline.createInterface({ input: process.stdin });
lines.on('line', async (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (!message.method) {
    waiting.get(message.id)?.(message.result);
    waiting.delete(message.id);
    return;
  }
  const { id } = message;
  try {
    const run = METHODS[message.method];
    if (!run) {
      if (id !== undefined) write({ id, error: { code: -32601, message: 'Method not found' } });
      return;
    }
    const result = await run(message.params ?? {});
    if (id !== undefined) write({ id, result });
  } catch (error) {
    console.error('[workbarn]', message.method, error.message);
    if (id !== undefined) write({ id, error: { code: -32000, message: error.message } });
  }
});
// Paseo is gone: Workbarn's agents carry on, only this view of them ends.
lines.on('close', () => process.exit(0));
