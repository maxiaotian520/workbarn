// The only agent sends that skip the confirmation dialog: reports a scheduled task mails to the user's OWN address, or to
// exactly the addresses the user wrote into the rule, under a rule the user approved. Every condition is checked against the headers Gmail stores for the draft (not
// what the agent says), each send is logged, and anything that does not match falls back to the dialog.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DATA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'platform');
export const AUTO_SEND_RULES_FILE = path.join(DATA_DIR, 'gmail-auto-send-rules.json');
export const AUTO_SEND_LOG = path.join(DATA_DIR, 'gmail-auto-send.log');

/**
 * Rules the user wrote by hand in `data/platform/gmail-auto-send-rules.json`, a JSON array such as
 *   [{ "account": "you@example.com", "subjectPrefix": "Daily report ", "expires": "2027-01-01T00:00:00Z", "dailyLimit": 6 }]
 * No file, an unreadable file or a malformed entry means no rule: every send asks first.
 *
 * Optional: "sender" limits a rule to one program of Workbarn, started with `--unattended <sender>`; the connections
 * agents use never match it. "reservedPrefix" keeps the day's last place for the mail whose subject starts like that.
 * "recipients" replaces the account itself as the addressee: the draft must go to exactly these addresses, all of them
 * and no others. "dailyLimit" counts every send without a dialog of the account; "ownLimit" counts this rule's alone.
 */
const BARE_ADDRESS = /^[^\s<>@,;"]+@[^\s<>@,;"]+$/;
export function loadAutoSendRules(file = AUTO_SEND_RULES_FILE) {
  let list;
  try {
    list = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  return list
    .filter(
      (item) =>
        item &&
        typeof item.account === 'string' &&
        typeof item.subjectPrefix === 'string' &&
        item.subjectPrefix.length > 0 &&
        Number.isFinite(new Date(item.expires).getTime()) &&
        Number.isInteger(item.dailyLimit) &&
        item.dailyLimit > 0 &&
        // A limit that cannot be read must not widen the rule: the whole entry is dropped.
        (item.sender === undefined || (typeof item.sender === 'string' && item.sender.length > 0)) &&
        (item.reservedPrefix === undefined ||
          (typeof item.reservedPrefix === 'string' && item.reservedPrefix.startsWith(item.subjectPrefix))) &&
        (item.recipients === undefined ||
          (Array.isArray(item.recipients) &&
            item.recipients.length > 0 &&
            item.recipients.every((address) => typeof address === 'string' && BARE_ADDRESS.test(address.trim())))) &&
        (item.ownLimit === undefined || (Number.isInteger(item.ownLimit) && item.ownLimit > 0))
    )
    .map((item) => ({
      account: item.account.trim().toLowerCase(),
      subjectPrefix: item.subjectPrefix,
      expires: item.expires,
      dailyLimit: item.dailyLimit,
      ...(item.sender === undefined ? {} : { sender: item.sender }),
      ...(item.reservedPrefix === undefined ? {} : { reservedPrefix: item.reservedPrefix }),
      ...(item.recipients === undefined
        ? {}
        : { recipients: [...new Set(item.recipients.map((address) => address.trim().toLowerCase()))] }),
      ...(item.ownLimit === undefined ? {} : { ownLimit: item.ownLimit }),
    }));
}
export const AUTO_SEND_RULES = loadAutoSendRules();

const ONE_ADDRESS = /^(?:[^<>@,;]*<([^\s<>@,;"]+@[^\s<>@,;"]+)>|([^\s<>@,;"]+@[^\s<>@,;"]+))$/;
/** The addresses of a To header, lower case; null when any part is not plainly one address. */
function addressesOf(value) {
  const found = value.split(',').map((part) => ONE_ADDRESS.exec(part.trim()));
  return found.every(Boolean) ? found.map((match) => (match[1] ?? match[2]).toLowerCase()) : null;
}
// Calendar day of `date` in `timeZone` (the computer's own time zone when left out).
const dayIn = (date, timeZone) => new Intl.DateTimeFormat('en-CA', timeZone ? { timeZone } : {}).format(date);

/** Decode RFC 2047 encoded words ("=?UTF-8?B?...?=") in a header value. */
export function decodeHeader(value) {
  return String(value ?? '')
    .replace(/(\?=)\s+(=\?)/g, '$1$2')
    .replace(/=\?([^?\s]+)\?([bq])\?([^?\s]*)\?=/gi, (whole, charset, kind, data) => {
      try {
        const bytes =
          kind.toLowerCase() === 'b'
            ? Buffer.from(data, 'base64')
            : Buffer.from(
                data
                  .replace(/_/g, ' ')
                  .replace(/=([0-9a-f]{2})/gi, (_match, hex) => String.fromCharCode(parseInt(hex, 16))),
                'latin1'
              );
        return new TextDecoder(charset).decode(bytes);
      } catch {
        return whole;
      }
    });
}

/**
 * Whether a draft may be sent without the dialog. `headers` are the draft's To/Cc/Bcc/Subject headers from Gmail;
 * `sentToday` is how many such sends this account already made today, `subjectsToday` their subjects. `sender` names the
 * program this connection was started for (nothing for agents): rules and senders must match exactly.
 */
export function autoSendDecision({
  account,
  headers,
  now = new Date(),
  sentToday = 0,
  subjectsToday = [],
  sender = undefined,
  rules = AUTO_SEND_RULES,
}) {
  const values = (name) =>
    (headers ?? [])
      .filter((item) => String(item?.name).toLowerCase() === name)
      .map((item) => String(item.value ?? '').trim());
  const no = (reason) => ({ allowed: false, reason });
  if (values('cc').some(Boolean) || values('bcc').some(Boolean)) return no('the draft has Cc or Bcc recipients');
  const to = values('to');
  const addresses = to.length === 1 ? addressesOf(to[0]) : null;
  const subjects = values('subject');
  const subject = subjects.length === 1 ? decodeHeader(subjects[0]) : '';
  const rule = rules.find(
    (item) =>
      item.account === account && item.sender === sender && item.subjectPrefix && subject.startsWith(item.subjectPrefix)
  );
  const expected = rule?.recipients ?? [account];
  if (
    !addresses ||
    addresses.length !== expected.length ||
    new Set(addresses).size !== expected.length ||
    !addresses.every((address) => expected.includes(address))
  )
    return no(
      rule?.recipients
        ? "the recipients must be exactly the rule's addresses"
        : 'the only recipient must be the account itself'
    );
  if (!rule) return no('no rule for this subject');
  if (!(now.getTime() < new Date(rule.expires).getTime())) return no('the rule has expired');
  if (!(sentToday < rule.dailyLimit)) return no(`the daily limit of ${rule.dailyLimit} is reached`);
  if (rule.ownLimit && !(subjectsToday.filter((sent) => sent.startsWith(rule.subjectPrefix)).length < rule.ownLimit))
    return no(`the daily limit of ${rule.ownLimit} for "${rule.subjectPrefix}" is reached`);
  if (
    rule.reservedPrefix &&
    !subject.startsWith(rule.reservedPrefix) &&
    !subjectsToday.some((sent) => sent.startsWith(rule.reservedPrefix)) &&
    sentToday >= rule.dailyLimit - 1
  )
    return no(`the last of the ${rule.dailyLimit} sends a day is kept for "${rule.reservedPrefix}"`);
  return { allowed: true, rule, subject };
}

/** Sends recorded for this account on the current local day; an unreadable log counts as "over any limit". */
export function autoSendsToday(account, now = new Date(), file = AUTO_SEND_LOG, timeZone = undefined) {
  let lines;
  try {
    lines = fs.readFileSync(file, 'utf8').split('\n');
  } catch (error) {
    return error?.code === 'ENOENT' ? 0 : Infinity;
  }
  const today = dayIn(now, timeZone);
  return lines.filter((line) => {
    try {
      const entry = JSON.parse(line);
      return entry.account === account && dayIn(new Date(entry.at), timeZone) === today;
    } catch {
      return false;
    }
  }).length;
}

/** Subjects of the sends `autoSendsToday` counts. */
export function autoSubjectsToday(account, now = new Date(), file = AUTO_SEND_LOG, timeZone = undefined) {
  let lines;
  try {
    lines = fs.readFileSync(file, 'utf8').split('\n');
  } catch {
    return [];
  }
  const today = dayIn(now, timeZone);
  return lines.flatMap((line) => {
    try {
      const entry = JSON.parse(line);
      return entry.account === account && dayIn(new Date(entry.at), timeZone) === today ? [String(entry.subject)] : [];
    } catch {
      return [];
    }
  });
}

/** Log a send before it happens; returns false (so the dialog is used instead) when the log cannot be written. */
export function recordAutoSend(entry, file = AUTO_SEND_LOG) {
  try {
    fs.appendFileSync(file, JSON.stringify(entry) + '\n');
    return true;
  } catch {
    return false;
  }
}
