// Workbarn WhatsApp bridge: keeps this computer linked to the user's WhatsApp as a "linked device" (like WhatsApp
// Web) and keeps recent chats in a local file, so Workbarn can list and read them and send confirmed replies.
// - The link is made once by scanning a QR code with the phone; the session keys stay in `<data>/auth` on this
//   computer and the link stays valid while the phone uses WhatsApp at least every 14 days.
// - It never marks messages read and never shows the user as online, so the phone keeps its own notifications.
// - Only 127.0.0.1 is served, and every request needs the random token in `<data>/daemon.json`.
//
// - Files, photos and voice messages: their download keys are kept with the message; documents and photos up to
//   20 MB are saved at once into the files folder (WhatsApp keeps media on its servers only for a few weeks), the
//   rest when asked for (`/media`).
//
//   node daemon.mjs --data <folder> [--files <folder>]   (started by server.mjs; one instance per folder)
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import makeWASocket, {
  Browsers,
  BufferJSON,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  getContentType,
  jidNormalizedUser,
  normalizeMessageContent,
  useMultiFileAuthState,
} from 'baileys';
import pino from 'pino';
import QRCode from 'qrcode';

const arg = (flag) => {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
};
const DATA = arg('--data');
if (!DATA) {
  console.error('Usage: daemon.mjs --data <folder>');
  process.exit(2);
}
fs.mkdirSync(DATA, { recursive: true });
const AUTH = path.join(DATA, 'auth');
const STORE = path.join(DATA, 'store.json');
const INFO = path.join(DATA, 'daemon.json');
const LOCK = path.join(DATA, 'daemon.lock');
const LOG = path.join(DATA, 'daemon.log');
/**
 * Downloaded files, outside the folder with the session keys: Workbarn's `<data>/mcp-auth/whatsapp/<account>` saves
 * them in `<data>/platform/whatsapp-files/<account>`; any other folder in its own `files` subfolder.
 */
const FILES = (() => {
  if (arg('--files')) return path.resolve(arg('--files'));
  const data = path.resolve(DATA);
  const authRoot = path.dirname(path.dirname(data));
  return path.basename(authRoot).toLowerCase() === 'mcp-auth'
    ? path.join(path.dirname(authRoot), 'platform', 'whatsapp-files', path.basename(data))
    : path.join(data, 'files');
})();

/** Messages kept per chat and chats kept in total. */
const PER_CHAT = 60;
const MAX_CHATS = 400;
/** Documents and photos up to this size are saved as soon as they arrive (if not older than AUTO_DAYS). */
const AUTO_BYTES = 20 * 1024 * 1024;
const AUTO_DAYS = 30;
/** No file larger than this is downloaded at all. */
const MAX_BYTES = 200 * 1024 * 1024;

const log = (line) => {
  try {
    if (fs.existsSync(LOG) && fs.statSync(LOG).size > 512_000) fs.renameSync(LOG, LOG + '.1');
    fs.appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`);
  } catch {
    /* logging must never stop the bridge */
  }
};

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// One bridge per folder: a second start exits while the first is alive.
function takeLock() {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(LOCK, String(process.pid), { flag: 'wx' });
      return true;
    } catch {
      const owner = Number(fs.readFileSync(LOCK, 'utf8').trim());
      if (owner && owner !== process.pid && alive(owner)) return false;
      fs.rmSync(LOCK, { force: true });
    }
  }
  return false;
}
if (!takeLock()) process.exit(0);
const releaseLock = () => {
  try {
    if (fs.readFileSync(LOCK, 'utf8').trim() === String(process.pid)) fs.rmSync(LOCK, { force: true });
  } catch {
    /* already gone */
  }
};
process.on('exit', releaseLock);
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(0));
// Two bridges started in the same instant can both pass takeLock (each removes the other's fresh lock as stale). Both
// would then sign in with the same keys and WhatsApp keeps dropping one of them (status 440). The bridge whose pid is
// no longer in the lock file steps down, so exactly one stays. The one that steps down may have written daemon.json
// last, which would leave every tool call pointing at a bridge that is gone; the one that stays writes its own address
// back (`ownInfo` is set once it listens).
let ownInfo = '';
setInterval(() => {
  let owner = '';
  try {
    owner = fs.readFileSync(LOCK, 'utf8').trim();
  } catch {
    /* removed: nobody else claims it */
  }
  if (owner && owner !== String(process.pid)) {
    log(`lock taken by ${owner}; stopping this second bridge`);
    process.exit(0);
  }
  if (!ownInfo) return;
  let current = '';
  try {
    current = fs.readFileSync(INFO, 'utf8');
  } catch {
    /* missing: write it below */
  }
  if (current !== ownInfo) {
    fs.writeFileSync(INFO, ownInfo);
    log('daemon.json pointed elsewhere; wrote this bridge back');
  }
}, 3000).unref();

// ---------- local store ----------
/** @type {{ chats: Record<string, any>, contacts: Record<string, string>, aliases: Record<string, string> }} */
let store = { chats: {}, contacts: {}, aliases: {} };
try {
  const loaded = JSON.parse(fs.readFileSync(STORE, 'utf8'));
  store = { chats: loaded.chats ?? {}, contacts: loaded.contacts ?? {}, aliases: loaded.aliases ?? {} };
} catch {
  /* first start */
}
let saveTimer = null;
const save = () => {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const chats = Object.values(store.chats)
      .toSorted((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0))
      .slice(0, MAX_CHATS);
    store.chats = Object.fromEntries(chats.map((chat) => [chat.id, chat]));
    const temp = STORE + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(store));
    fs.renameSync(temp, STORE);
  }, 1500);
};

const isGroup = (jid) => jid.endsWith('@g.us');
const phoneOf = (jid) => (jid.endsWith('@s.whatsapp.net') ? '+' + jid.split('@')[0].split(':')[0] : '');
/** The chat a message belongs to; a person seen under both a phone and a private (@lid) id is kept as one chat. */
const chatId = (jid) => {
  const id = jidNormalizedUser(jid);
  return store.aliases[id] ?? id;
};
const skip = (jid) => !jid || jid === 'status@broadcast' || jid.endsWith('@newsletter') || jid.endsWith('@broadcast');
const nameOf = (jid) => store.contacts[jid] || store.chats[jid]?.name || phoneOf(jid) || jid.split('@')[0];

function chat(id) {
  store.chats[id] ??= { id, name: '', unread: 0, lastAt: 0, messages: [] };
  return store.chats[id];
}

const LABEL = {
  imageMessage: 'Photo',
  videoMessage: 'Video',
  audioMessage: 'Voice message',
  stickerMessage: 'Sticker',
  locationMessage: 'Location',
  liveLocationMessage: 'Live location',
  contactMessage: 'Contact',
  contactsArrayMessage: 'Contacts',
};
/** Plain text of a message, with a short label for media; '' for reactions, receipts and other protocol messages. */
function textOf(message) {
  const content = normalizeMessageContent(message?.message);
  if (!content) return '';
  const type = getContentType(content);
  if (!type) return '';
  const body = content[type];
  if (type === 'conversation') return String(body ?? '');
  if (type === 'extendedTextMessage') return String(body?.text ?? '');
  if (type === 'documentMessage' || type === 'documentWithCaptionMessage') {
    const doc = body?.message?.documentMessage ?? body;
    return `[Document: ${doc?.fileName ?? doc?.title ?? 'file'}]${doc?.caption ? ' ' + doc.caption : ''}`;
  }
  if (type === 'pollCreationMessage' || type === 'pollCreationMessageV3') return `[Poll] ${body?.name ?? ''}`;
  if (LABEL[type]) return `[${LABEL[type]}]${body?.caption ? ' ' + body.caption : ''}`;
  return '';
}

const MEDIA_TYPES = {
  imageMessage: 'image',
  videoMessage: 'video',
  audioMessage: 'audio',
  documentMessage: 'document',
  stickerMessage: 'sticker',
};
const EXTENSIONS = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'video/mp4': '.mp4',
  'audio/ogg': '.ogg',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'application/pdf': '.pdf',
};

/**
 * A file, photo, video, voice message or sticker: what it is, and the keys needed to download it later (the message
 * itself without its preview picture, stored with BufferJSON so the binary keys survive JSON). Null for text.
 */
function mediaOf(message) {
  const content = normalizeMessageContent(message?.message);
  if (!content) return null;
  let type = getContentType(content);
  let body = content[type];
  if (type === 'documentWithCaptionMessage') {
    type = 'documentMessage';
    body = body?.message?.documentMessage;
  }
  if (!MEDIA_TYPES[type] || !body || typeof body !== 'object') return null;
  const { jpegThumbnail: _thumb, thumbnailSha256: _sha, contextInfo: _context, ...stored } = body;
  const voice = type === 'audioMessage' && body.ptt === true;
  return {
    kind: voice ? 'voice' : MEDIA_TYPES[type],
    mimetype: String(body.mimetype ?? '').split(';')[0],
    fileName: String(body.fileName ?? body.title ?? ''),
    size: Number(body.fileLength ?? 0) || 0,
    ref: JSON.stringify({ key: message.key, message: { [type]: stored } }, BufferJSON.replacer),
  };
}

/** A name that is safe as a Windows file name. */
const safeName = (name, fallback) =>
  (String(name || '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/, '')
    .trim()
    .slice(0, 120) || fallback);

/** Where a message's file is saved: `<files>/<chat>/<date>-<message id>-<name>`. */
function mediaPath(chatKey, item) {
  const media = item.media;
  const ext = path.extname(media.fileName) || EXTENSIONS[media.mimetype] || '';
  const base = media.fileName ? safeName(media.fileName, 'file') : `${media.kind}${ext}`;
  const day = new Date(item.at).toISOString().slice(0, 10);
  return path.join(FILES, safeName(chatKey.split('@')[0], 'chat'), `${day}-${safeName(item.id, 'id')}-${base}`);
}

const downloads = new Map();
/** Downloads one message's file once (concurrent asks share the download); resolves to its path. */
function downloadMedia(chatKey, item) {
  if (item.media?.path && fs.existsSync(item.media.path)) return Promise.resolve(item.media.path);
  const key = `${chatKey}/${item.id}`;
  if (downloads.has(key)) return downloads.get(key);
  const job = (async () => {
    if (!item.media?.ref) throw new Error('This message has no file, or it arrived before files were kept.');
    if (item.media.size > MAX_BYTES) throw new Error(`The file is larger than ${MAX_BYTES / 1024 / 1024} MB.`);
    if (!sock || status !== 'open') throw new Error('WhatsApp is not connected right now.');
    const message = JSON.parse(item.media.ref, BufferJSON.reviver);
    const buffer = await downloadMediaMessage(message, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
    const file = mediaPath(chatKey, item);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, buffer);
    item.media.path = file;
    item.media.size = buffer.length;
    save();
    log(`saved ${item.media.kind} ${path.basename(file)} (${buffer.length} bytes)`);
    return file;
  })();
  downloads.set(key, job);
  job.finally(() => downloads.delete(key)).catch(() => undefined);
  return job;
}

/** Documents and photos up to AUTO_BYTES from the last AUTO_DAYS are saved as they arrive, one at a time. */
let autoQueue = Promise.resolve();
function autoDownload(chatKey, item) {
  const media = item.media;
  if (!media || (media.kind !== 'document' && media.kind !== 'image')) return;
  if (!media.size || media.size > AUTO_BYTES || Date.now() - item.at > AUTO_DAYS * 86_400_000) return;
  autoQueue = autoQueue
    .then(() => downloadMedia(chatKey, item))
    .catch((error) => log(`auto download failed (${item.id}): ${error?.message ?? error}`));
}

function addMessage(message, { live = false } = {}) {
  const key = message?.key;
  if (!key?.remoteJid || skip(key.remoteJid)) return;
  const raw = jidNormalizedUser(key.remoteJid);
  const alt = key.remoteJidAlt ? jidNormalizedUser(key.remoteJidAlt) : '';
  if (alt && alt !== raw && !store.aliases[raw]) store.aliases[alt] = chatId(raw);
  const text = textOf(message).trim();
  if (!text) return;
  const id = chatId(raw);
  const row = chat(id);
  const known = row.messages.find((item) => item.id === key.id);
  if (known) {
    // Seen before without its file details (stored before files were kept): add them now.
    if (!known.media) {
      const media = mediaOf(message);
      if (media) {
        known.media = media;
        autoDownload(id, known);
      }
    }
    return;
  }
  const at = Number(message.messageTimestamp ?? 0) * 1000 || Date.now();
  const author = key.fromMe ? '' : jidNormalizedUser(key.participant || key.remoteJid);
  if (author && message.pushName && !store.contacts[author]) store.contacts[author] = message.pushName;
  const media = mediaOf(message);
  const item = {
    id: key.id,
    fromMe: Boolean(key.fromMe),
    sender: key.fromMe ? 'Me' : store.contacts[author] || message.pushName || nameOf(author),
    at,
    text: text.slice(0, 4000),
    ...(media ? { media } : {}),
  };
  row.messages.push(item);
  if (media) autoDownload(id, item);
  row.messages.sort((a, b) => a.at - b.at);
  if (row.messages.length > PER_CHAT) row.messages = row.messages.slice(-PER_CHAT);
  row.lastAt = Math.max(row.lastAt ?? 0, at);
  if (live && key.fromMe) row.unread = 0;
  if (!row.name && !isGroup(id) && !key.fromMe && message.pushName) row.name = message.pushName;
  if (isGroup(id) && !row.name) void groupName(id);
}

const groupLookups = new Set();
async function groupName(id) {
  if (!sock || groupLookups.has(id)) return;
  groupLookups.add(id);
  try {
    const meta = await sock.groupMetadata(id);
    if (meta?.subject) {
      chat(id).name = meta.subject;
      save();
    }
  } catch {
    /* not a member any more */
  }
}

function upsertChat(item, absolute) {
  if (!item?.id || skip(item.id)) return;
  const row = chat(chatId(item.id));
  const name = item.name || item.displayName || item.subject;
  if (name) row.name = name;
  if (item.conversationTimestamp) row.lastAt = Math.max(row.lastAt ?? 0, Number(item.conversationTimestamp) * 1000);
  if (typeof item.unreadCount === 'number') {
    // History and new chats carry the count itself; updates carry +n for new messages, 0 when read on the phone
    // and -1 when marked unread there.
    if (absolute) row.unread = Math.max(0, item.unreadCount);
    else if (item.unreadCount > 0) row.unread = (row.unread ?? 0) + item.unreadCount;
    else if (item.unreadCount === 0) row.unread = 0;
    else row.unread = Math.max(1, row.unread ?? 0);
  }
  if (Array.isArray(item.messages)) for (const entry of item.messages) if (entry?.message) addMessage(entry.message);
}

function upsertContact(item) {
  if (!item?.id) return;
  const name = item.name || item.notify || item.verifiedName;
  if (!name) return;
  for (const id of [item.id, item.lid, item.phoneNumber].filter(Boolean)) store.contacts[jidNormalizedUser(id)] = name;
}

// ---------- WhatsApp connection ----------
const logger = pino({ level: 'silent' });
let sock = null;
/** not-linked | qr | connecting | open | logged-out */
let status = 'connecting';
let qr = null;
let retryMs = 5000;
let pairing = false;

/** Whether the phone has linked this computer (the saved keys belong to an account). */
const registered = () => {
  try {
    return Boolean(JSON.parse(fs.readFileSync(path.join(AUTH, 'creds.json'), 'utf8')).me?.id);
  } catch {
    return false;
  }
};

async function connect() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH);
  const latest = await fetchLatestBaileysVersion().catch(() => null);
  const socket = makeWASocket({
    auth: state,
    ...(latest?.version ? { version: latest.version } : {}),
    logger,
    browser: Browsers.windows('Desktop'),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    getMessage: async () => undefined,
  });
  sock = socket;
  socket.ev.on('creds.update', saveCreds);
  socket.ev.on('connection.update', (update) => {
    if (socket !== sock) return;
    if (update.qr) {
      status = 'qr';
      qr = update.qr;
    }
    if (update.connection === 'open') {
      status = 'open';
      qr = null;
      pairing = false;
      retryMs = 5000;
      log('connected');
    }
    if (update.connection === 'close') {
      const code = update.lastDisconnect?.error?.output?.statusCode;
      sock = null;
      qr = null;
      if (code === DisconnectReason.loggedOut) {
        // Unlinked from the phone: the keys are useless now, so they are removed and a new QR is needed.
        status = 'logged-out';
        pairing = false;
        fs.rmSync(AUTH, { recursive: true, force: true });
        log('logged out by the phone');
        return;
      }
      if (!registered() && !pairing) {
        status = 'not-linked';
        return;
      }
      if (!registered() && code === DisconnectReason.timedOut) {
        // The QR codes ran out without a scan.
        status = 'not-linked';
        pairing = false;
        return;
      }
      status = 'connecting';
      log(`closed (${code ?? 'unknown'}), retrying in ${retryMs / 1000}s`);
      setTimeout(() => void connect().catch((error) => log('connect failed: ' + error.message)), retryMs);
      retryMs = Math.min(retryMs * 2, 300_000);
    }
  });
  socket.ev.on('messaging-history.set', ({ chats, contacts, messages }) => {
    for (const item of contacts ?? []) upsertContact(item);
    for (const item of chats ?? []) upsertChat(item, true);
    for (const item of messages ?? []) addMessage(item);
    save();
  });
  socket.ev.on('chats.upsert', (items) => {
    for (const item of items) upsertChat(item, true);
    save();
  });
  socket.ev.on('chats.update', (items) => {
    for (const item of items) upsertChat(item, false);
    save();
  });
  socket.ev.on('contacts.upsert', (items) => {
    for (const item of items) upsertContact(item);
    save();
  });
  socket.ev.on('contacts.update', (items) => {
    for (const item of items) upsertContact(item);
    save();
  });
  socket.ev.on('messages.upsert', ({ messages, type }) => {
    for (const item of messages) addMessage(item, { live: type === 'notify' });
    save();
  });
}

const me = () => {
  const id = sock?.user?.id ?? '';
  return { phone: id ? '+' + id.split(':')[0].split('@')[0] : '', name: sock?.user?.name ?? '' };
};

/** A stored message as the API shows it: the file's details and saved path, never its download keys. */
const publicMessage = (item) => {
  const { media, ...rest } = item;
  const shown = { ...rest, at: new Date(item.at).toISOString() };
  if (!media) return shown;
  const saved = media.path && fs.existsSync(media.path) ? media.path : '';
  return {
    ...shown,
    file: {
      kind: media.kind,
      name: media.fileName || path.basename(saved),
      type: media.mimetype,
      size: media.size,
      saved,
      downloadable: Boolean(media.ref),
    },
  };
};

const summary = (row) => {
  const last = row.messages.at(-1) ?? null;
  return {
    id: row.id,
    name: row.name || nameOf(row.id),
    isGroup: isGroup(row.id),
    unread: row.unread ?? 0,
    lastAt: row.lastAt ? new Date(row.lastAt).toISOString() : null,
    last: last ? publicMessage(last) : null,
  };
};

// ---------- people and groups ----------
/** WhatsApp id for a phone number ("+20 112 755 6211") or for an id that already is one; '' when neither. */
function personJid(input) {
  const value = String(input ?? '').trim();
  if (/@(s\.whatsapp\.net|lid)$/.test(value)) return jidNormalizedUser(value);
  const digits = value.replace(/[\s()+\-.]/g, '');
  return /^\d{7,15}$/.test(digits) ? `${digits}@s.whatsapp.net` : '';
}

/** The phone-number id saved with the same name as a private (@lid) id, so group adds use the phone number. */
function phoneJidFor(jid) {
  if (!jid.endsWith('@lid')) return jid;
  const alias = Object.entries(store.aliases).find(([from, to]) => to === jid && from.endsWith('@s.whatsapp.net'));
  if (alias) return alias[0];
  const name = store.contacts[jid];
  const twins = name
    ? Object.keys(store.contacts).filter((id) => id.endsWith('@s.whatsapp.net') && store.contacts[id] === name)
    : [];
  return twins.length === 1 ? twins[0] : jid;
}

/** People whose saved name or phone number contains the query (people seen in chats and groups count too). */
function findPeople(query) {
  const needle = String(query ?? '')
    .trim()
    .toLowerCase();
  const digits = needle.replace(/\D/g, '');
  if (!needle) return [];
  const found = new Map();
  for (const [id, name] of Object.entries(store.contacts)) {
    if (isGroup(id)) continue;
    const phone = phoneOf(id);
    const hit =
      name.toLowerCase().includes(needle) || (digits.length >= 4 && phone.replace(/\D/g, '').includes(digits));
    if (!hit) continue;
    const jid = phoneJidFor(id);
    found.set(jid, { id: jid, name, phone: phoneOf(jid) });
  }
  return [...found.values()].slice(0, 20);
}

/** Checks each person for a group: their id, saved name and whether the number uses WhatsApp. */
async function resolvePeople(inputs) {
  const people = [];
  for (const input of inputs) {
    const id = personJid(input);
    if (!id) {
      people.push({ input, id: '', name: '', ok: false, problem: 'not a phone number or WhatsApp id' });
      continue;
    }
    const jid = phoneJidFor(id);
    let ok = true;
    let problem = '';
    if (jid.endsWith('@s.whatsapp.net')) {
      // null when the check itself failed: then WhatsApp decides while creating the group.
      const hits = await sock.onWhatsApp(jid).catch(() => null);
      if (hits && !hits.some((hit) => hit.exists)) [ok, problem] = [false, 'this number does not use WhatsApp'];
    }
    people.push({
      input,
      id: jid,
      name: store.contacts[jid] || store.contacts[id] || '',
      phone: phoneOf(jid),
      ok,
      problem,
    });
  }
  return people;
}

/** Whether a member of the new group is the person asked for (they may come back under their private id). */
const isMember = (person, participant) =>
  [participant.id, participant.phoneNumber, participant.lid]
    .filter(Boolean)
    .map((id) => jidNormalizedUser(id))
    .some((id) => id === person.id || phoneJidFor(id) === person.id);

async function createGroup(subject, inputs) {
  const people = await resolvePeople(inputs);
  const bad = people.filter((person) => !person.ok);
  if (bad.length) throw new Error(bad.map((person) => `${person.input}: ${person.problem}`).join('; '));
  const meta = await sock.groupCreate(
    subject,
    people.map((person) => person.id)
  );
  let members = meta.participants ?? [];
  try {
    members = (await sock.groupMetadata(meta.id)).participants ?? members;
  } catch {
    /* the create answer is enough */
  }
  let invite = '';
  try {
    const code = await sock.groupInviteCode(meta.id);
    if (code) invite = `https://chat.whatsapp.com/${code}`;
  } catch {
    /* only admins can read the link; the creator is one */
  }
  const row = chat(meta.id);
  row.name = meta.subject || subject;
  row.lastAt = Date.now();
  save();
  const label = (person) => ({ id: person.id, name: person.name, phone: person.phone });
  return {
    id: meta.id,
    subject: row.name,
    added: people.filter((person) => members.some((member) => isMember(person, member))).map(label),
    notAdded: people.filter((person) => !members.some((member) => isMember(person, member))).map(label),
    invite,
  };
}

/** A group's members (with saved names and admin role) and who may add people. */
async function groupInfo(id) {
  const meta = await sock.groupMetadata(id);
  return {
    id: meta.id,
    subject: meta.subject,
    whoCanAdd: meta.memberAddMode ? 'all members' : 'admins only',
    members: (meta.participants ?? []).map((member) => {
      const phone = member.phoneNumber
        ? jidNormalizedUser(member.phoneNumber)
        : phoneJidFor(jidNormalizedUser(member.id));
      return {
        id: jidNormalizedUser(member.id),
        name: store.contacts[phone] || store.contacts[jidNormalizedUser(member.id)] || '',
        phone: phoneOf(phone),
        role: member.admin === 'superadmin' ? 'owner' : member.admin === 'admin' ? 'admin' : 'member',
      };
    }),
  };
}

/** Makes people admins (or plain members again), sets who may add people, or renames the group. */
async function changeGroup(id, action, inputs, subject = '') {
  if (action === 'rename') {
    const name = String(subject).trim();
    if (!name || name.length > 100) throw new Error('The group name must be 1-100 characters.');
    await sock.groupUpdateSubject(id, name);
    chat(id).name = name;
    save();
    return groupInfo(id);
  }
  if (action === 'members_can_add' || action === 'only_admins_add') {
    await sock.groupMemberAddMode(id, action === 'members_can_add' ? 'all_member_add' : 'admin_add');
    return groupInfo(id);
  }
  if (action !== 'make_admin' && action !== 'remove_admin') throw new Error(`Unknown action: ${action}`);
  const meta = await sock.groupMetadata(id);
  const targets = [];
  for (const input of inputs) {
    const wanted = { id: phoneJidFor(personJid(input)) };
    const member = (meta.participants ?? []).find((participant) => wanted.id && isMember(wanted, participant));
    if (!member) throw new Error(`${input} is not a member of this group.`);
    targets.push(member.id);
  }
  if (!targets.length) throw new Error('No people were given.');
  const results = await sock.groupParticipantsUpdate(id, targets, action === 'make_admin' ? 'promote' : 'demote');
  const failed = results.filter((result) => result.status !== '200');
  if (failed.length)
    throw new Error(`WhatsApp refused the change (${failed.map((result) => result.status).join(', ')}).`);
  return groupInfo(id);
}

// ---------- local API ----------
const TOKEN = crypto.randomBytes(24).toString('hex');
const send = (res, code, body, type = 'application/json') => {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
};
/** MIME type for a sent document, by file extension (WhatsApp shows it with the right icon and preview). */
const MIME_BY_EXT = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.html': 'text/html',
  '.json': 'application/json',
  '.zip': 'application/zip',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.stl': 'model/stl',
};
const mimeFor = (file) => MIME_BY_EXT[path.extname(file).toLowerCase()] ?? 'application/octet-stream';

const readBody = (req) =>
  new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 200_000) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (error) {
        reject(error);
      }
    });
  });

const loginPage = () => `<!doctype html><html><head><meta charset="utf-8"><title>Workbarn · WhatsApp</title>
<meta http-equiv="refresh" content="4"><style>body{font-family:system-ui,sans-serif;text-align:center;padding:40px;color:#1d2129}
img{width:300px;height:300px;margin:16px auto;display:block}p{color:#4e5969}</style></head><body>
<h2>Workbarn · WhatsApp</h2>${
  status === 'open'
    ? `<h3 style="color:#00b42a">已关联 ✓ Linked${me().phone ? ' · ' + me().phone : ''}</h3><p>可以关闭这个页面了。You can close this page.</p>`
    : status === 'qr'
      ? `<img src="/qr.png?t=${TOKEN}&n=${Date.now()}" alt="QR"><p>手机打开 WhatsApp → 设置 → 已关联的设备 → 关联新设备，扫描上面的二维码。</p><p>On your phone: WhatsApp → Settings → Linked devices → Link a device, then scan this code.</p>`
      : status === 'not-linked' || status === 'logged-out'
        ? '<p>二维码已过期，请回到 Workbarn 再点一次「重新登录」。The code expired; click Sign in again in Workbarn.</p>'
        : '<p>正在连接… Connecting…</p>'
}</body></html>`;

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if ((url.searchParams.get('t') ?? req.headers['x-token']) !== TOKEN) return send(res, 403, { error: 'forbidden' });
    if (req.method === 'GET' && url.pathname === '/login')
      return send(res, 200, loginPage(), 'text/html; charset=utf-8');
    if (req.method === 'GET' && url.pathname === '/qr.png') {
      if (!qr) return send(res, 404, { error: 'no code' });
      return send(res, 200, await QRCode.toBuffer(qr, { width: 300, margin: 1 }), 'image/png');
    }
    if (req.method === 'GET' && url.pathname === '/status') return send(res, 200, { status, ...me() });
    if (req.method === 'POST' && url.pathname === '/login') {
      if (status !== 'open' && status !== 'qr' && !pairing) {
        pairing = true;
        status = 'connecting';
        void connect().catch((error) => {
          status = 'not-linked';
          pairing = false;
          log('pairing failed: ' + error.message);
        });
      }
      return send(res, 200, { status });
    }
    if (req.method === 'GET' && url.pathname === '/chats') {
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 20, 1), 100);
      const chats = Object.values(store.chats)
        .filter((row) => row.messages.length)
        .toSorted((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0))
        .slice(0, limit)
        .map(summary);
      return send(res, 200, { status, ...me(), chats });
    }
    if (req.method === 'GET' && url.pathname === '/chat') {
      const id = chatId(url.searchParams.get('id') ?? '');
      const row = store.chats[id];
      if (!row) return send(res, 404, { error: 'This chat is not on this computer.' });
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 30, 1), PER_CHAT);
      return send(res, 200, {
        ...summary(row),
        me: me().phone,
        messages: row.messages.slice(-limit).map(publicMessage),
      });
    }
    if (req.method === 'GET' && url.pathname === '/media') {
      const id = chatId(url.searchParams.get('chat') ?? '');
      const row = store.chats[id];
      const item = row?.messages.find((message) => message.id === url.searchParams.get('id'));
      if (!item) return send(res, 404, { error: 'This message is not on this computer (only the newest messages of a chat are kept).' });
      if (!item.media) return send(res, 400, { error: 'This message has no file.' });
      const file = await downloadMedia(id, item);
      return send(res, 200, { path: file, ...publicMessage(item).file });
    }
    if (req.method === 'POST' && url.pathname === '/send') {
      const body = await readBody(req);
      const id = chatId(String(body.chat_id ?? ''));
      const text = String(body.text ?? '').trim();
      if (!store.chats[id]) return send(res, 404, { error: 'This chat is not on this computer.' });
      if (!text) return send(res, 400, { error: 'The message is empty.' });
      if (!sock || status !== 'open') return send(res, 409, { error: 'WhatsApp is not connected right now.' });
      const sent = await sock.sendMessage(id, { text });
      if (sent) addMessage(sent, { live: true });
      save();
      return send(res, 200, { sent: true, id: sent?.key?.id ?? null });
    }
    if (req.method === 'POST' && url.pathname === '/send-file') {
      // The MCP server has already checked the file and asked the user; this only delivers it.
      const body = await readBody(req);
      const id = chatId(String(body.chat_id ?? ''));
      const file = String(body.path ?? '');
      const caption = String(body.caption ?? '').trim();
      if (!store.chats[id]) return send(res, 404, { error: 'This chat is not on this computer.' });
      if (!path.isAbsolute(file) || !fs.existsSync(file) || !fs.statSync(file).isFile())
        return send(res, 400, { error: 'The file was not found.' });
      if (!sock || status !== 'open') return send(res, 409, { error: 'WhatsApp is not connected right now.' });
      const sent = await sock.sendMessage(id, {
        document: { url: file },
        fileName: path.basename(file),
        mimetype: mimeFor(file),
        ...(caption ? { caption } : {}),
      });
      if (sent) addMessage(sent, { live: true });
      save();
      return send(res, 200, { sent: true, id: sent?.key?.id ?? null });
    }
    if (url.pathname === '/group/info' || url.pathname === '/group/change') {
      if (!sock || status !== 'open') return send(res, 409, { error: 'WhatsApp is not connected right now.' });
      if (req.method === 'GET') {
        const id = String(url.searchParams.get('id') ?? '');
        if (!isGroup(id)) return send(res, 400, { error: 'This is not a group id.' });
        return send(res, 200, await groupInfo(id));
      }
      const body = await readBody(req);
      const id = String(body.group_id ?? '');
      if (!isGroup(id)) return send(res, 400, { error: 'This is not a group id.' });
      const people = Array.isArray(body.participants) ? body.participants.map(String).slice(0, 50) : [];
      const group = await changeGroup(id, String(body.action ?? ''), people, String(body.subject ?? ''));
      log(`changed group ${id}: ${body.action}`);
      return send(res, 200, group);
    }
    if (req.method === 'GET' && url.pathname === '/people')
      return send(res, 200, { people: findPeople(url.searchParams.get('q')) });
    if (req.method === 'POST' && (url.pathname === '/people' || url.pathname === '/group')) {
      const body = await readBody(req);
      const inputs = Array.isArray(body.participants) ? body.participants.map(String).slice(0, 50) : [];
      if (!inputs.length) return send(res, 400, { error: 'No participants were given.' });
      if (!sock || status !== 'open') return send(res, 409, { error: 'WhatsApp is not connected right now.' });
      if (url.pathname === '/people') return send(res, 200, { people: await resolvePeople(inputs) });
      const subject = String(body.subject ?? '').trim();
      if (!subject || subject.length > 100)
        return send(res, 400, { error: 'The group name must be 1-100 characters.' });
      const group = await createGroup(subject, inputs);
      log(`created group ${group.id} with ${group.added.length} of ${inputs.length} people`);
      return send(res, 200, group);
    }
    return send(res, 404, { error: 'not found' });
  } catch (error) {
    return send(res, 500, { error: String(error?.message ?? error).slice(0, 300) });
  }
});

server.listen(0, '127.0.0.1', () => {
  const { port } = server.address();
  ownInfo = JSON.stringify({ pid: process.pid, port, token: TOKEN });
  fs.writeFileSync(INFO, ownInfo);
  log(`started on ${port}`);
  if (registered()) void connect().catch((error) => log('connect failed: ' + error.message));
  else status = 'not-linked';
});
