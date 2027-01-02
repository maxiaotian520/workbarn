// Self-test for the Gmail draft text (plain / HTML) and for the rule that lets an approved report be sent without
// the confirmation dialog. No network, no mailbox.
// Run: node selftest.mjs   (exits 1 on any failure)
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  autoSendDecision,
  autoSendsToday,
  autoSubjectsToday,
  decodeHeader,
  loadAutoSendRules,
  recordAutoSend,
} from './autosend.mjs';
import { buildMessage, encodeHeader, htmlToText, readBodyFile } from './compose.mjs';

// Scratch files stay next to this script, never in the system temp folder.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const tests = [];
const test = (name, run) => tests.push({ name, run });
const ME = 'me@example.com';
const SUBJECT = '价格监控 11/23 08:10：2 条达标';
const IN_NOVEMBER = new Date('2026-11-23T16:10:00Z');
const PACIFIC = 'America/Los_Angeles';
const RULES = [{ account: ME, subjectPrefix: '价格监控 ', expires: '2026-12-01T08:00:00Z', dailyLimit: 6 }];
const headers = (to, subject, extra = []) => [{ name: 'To', value: to }, { name: 'Subject', value: subject }, ...extra];
const decide = (list, options = {}) =>
  autoSendDecision({ account: ME, headers: list, now: IN_NOVEMBER, sentToday: 0, rules: RULES, ...options });
const decodePart = (raw, type) => {
  const found = new RegExp(
    `Content-Type: ${type}; charset=UTF-8\\r\\nContent-Transfer-Encoding: base64\\r\\n\\r\\n([A-Za-z0-9+/=\\r\\n]*)`
  ).exec(raw);
  return found ? Buffer.from(found[1].replace(/\r\n/g, ''), 'base64').toString('utf8') : null;
};

test('plain draft stays a single text/plain part', () => {
  const raw = buildMessage({ to: ME, subject: 'Hi', text: '你好\nworld' });
  assert.match(
    raw,
    /^To: me@example\.com\r\nSubject: Hi\r\nMIME-Version: 1\.0\r\nContent-Type: text\/plain; charset=UTF-8\r\n/
  );
  assert.ok(!raw.includes('multipart'));
  assert.equal(decodePart(raw, 'text/plain'), '你好\nworld');
});

test('HTML draft carries the HTML and a plain-text version', () => {
  const html = '<table><tr><th>整机</th><th>到手</th></tr><tr><td>Laptop A</td><td>$3,919</td></tr></table>';
  const raw = buildMessage({ to: ME, subject: SUBJECT, html });
  const boundary = /Content-Type: multipart\/alternative; boundary="([^"]+)"/.exec(raw)?.[1];
  assert.ok(boundary);
  assert.equal(raw.split(`--${boundary}`).length, 4);
  assert.ok(raw.trimEnd().endsWith(`--${boundary}--`));
  assert.ok(raw.indexOf('text/plain') < raw.indexOf('text/html'), 'plain text comes first, HTML is preferred');
  assert.equal(decodePart(raw, 'text/html'), html);
  assert.equal(decodePart(raw, 'text/plain'), '整机\t到手\nLaptop A\t$3,919');
  assert.equal(decodeHeader(/Subject: (.*)\r\n/.exec(raw)[1]), SUBJECT);
});

test('a given plain text is used as the fallback instead of the derived one', () => {
  const raw = buildMessage({ to: ME, subject: 's', text: 'my own text', html: '<p>formatted</p>' });
  assert.equal(decodePart(raw, 'text/plain'), 'my own text');
});

test('base64 lines are at most 76 characters', () => {
  const raw = buildMessage({ to: ME, subject: 's', html: `<p>${'表格'.repeat(3000)}</p>` });
  const encoded = raw.split('\r\n').filter((line) => /^[A-Za-z0-9+/=]+$/.test(line));
  assert.ok(encoded.length > 100 && encoded.every((line) => line.length <= 76));
});

test('recipients cannot smuggle extra header lines', () => {
  assert.throws(() => buildMessage({ to: `${ME}\r\nBcc: other@example.com`, subject: 's', text: 't' }), /single line/);
  assert.throws(
    () => buildMessage({ to: ME, cc: 'a@example.com\nBcc: b@example.com', subject: 's', text: 't' }),
    /single line/
  );
  assert.ok(!buildMessage({ to: ME, subject: 'x\r\nBcc: other@example.com', text: 't' }).includes('\r\nBcc:'));
});

test('htmlToText drops scripts and styles and decodes entities', () => {
  assert.equal(
    htmlToText(
      '<html><head><style>p{color:red}</style></head><body><h1>A &amp; B</h1>\n<p>1&nbsp;&lt;&#32;2 &#x4e2d;</p><script>x()</script></body></html>'
    ),
    'A & B\n1 < 2 中'
  );
  assert.equal(
    htmlToText('<table>\n<tr>\n<th>整机</th>\n<th>到手</th>\n</tr>\n<tr>\n<td>A</td>\n<td>$1</td>\n</tr>\n</table>'),
    '整机\t到手\nA\t$1'
  );
});

test('files are carried whole, next to the text, under their own names', () => {
  const pdf = crypto.randomBytes(700_000);
  const files = [
    { name: 'report.pdf', type: 'application/pdf', content: pdf },
    { name: '盘点 "终版".xlsx', type: 'application/octet-stream', content: Buffer.from('x') },
  ];
  const raw = buildMessage({ to: ME, subject: 's', html: '<p>hi</p>', attachments: files });
  const mixed = /\r\nContent-Type: multipart\/mixed; boundary="([^"]+)"\r\n/.exec(raw)?.[1];
  const parts = raw.split(`--${mixed}`);
  assert.equal(parts.length, 5, 'header, text, two files, end');
  assert.match(parts[1], /^\r\nContent-Type: multipart\/alternative;/);
  assert.match(
    parts[2],
    /^\r\nContent-Type: application\/pdf; name="report\.pdf"\r\nContent-Disposition: attachment; filename="report\.pdf"\r\n/
  );
  assert.ok(Buffer.from(parts[2].split('\r\n\r\n')[1], 'base64').equals(pdf));
  const encoded = /filename\*=UTF-8''(\S+)/.exec(parts[3])[1];
  assert.equal(decodeURIComponent(encoded), files[1].name);
  assert.equal(decodeHeader(/filename="([^"]+)"/.exec(parts[3])[1]), files[1].name, 'the form Gmail reads');
  assert.equal(Buffer.byteLength(raw), raw.length, 'only ASCII');
});

test('a plain-text draft with a file, and a file name that tries to add a header', () => {
  const raw = buildMessage({
    to: ME,
    subject: 's',
    text: 'see file',
    attachments: [{ name: 'a\r\nBcc: x@example.com', type: 'text/plain', content: Buffer.from('1') }],
  });
  assert.equal(decodePart(raw, 'text/plain'), 'see file');
  assert.ok(!raw.includes('\r\nBcc:'));
});

test('body files: absolute text or HTML files only', () => {
  const dir = fs.mkdtempSync(path.join(HERE, '.selftest-'));
  try {
    const file = path.join(dir, 'mail.html');
    fs.writeFileSync(file, '﻿<p>报告</p>');
    assert.equal(readBodyFile(file), '<p>报告</p>');
    assert.throws(() => readBodyFile('mail.html'), /absolute/);
    fs.writeFileSync(path.join(dir, 'secret.json'), '{}');
    assert.throws(() => readBodyFile(path.join(dir, 'secret.json')), /Only \.txt/);
    assert.throws(() => readBodyFile(path.join(dir, 'missing.txt')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('decodeHeader reads encoded subjects', () => {
  assert.equal(decodeHeader(encodeHeader(SUBJECT)), SUBJECT);
  assert.equal(decodeHeader('=?utf-8?Q?=E9=BB=91=E4=BA=94_ok?='), '黑五 ok');
  assert.equal(decodeHeader('plain'), 'plain');
});

test('the approved report to the own address is sent without the dialog', () => {
  for (const to of [ME, `<${ME}>`, `Me <${ME}>`, 'me@example.com'])
    for (const subject of [SUBJECT, encodeHeader(SUBJECT)])
      assert.equal(decide(headers(to, subject)).allowed, true, `${to} / ${subject}`);
});

test('anything else still needs the dialog', () => {
  const refused = [
    ['another recipient', headers('someone@example.com', SUBJECT)],
    ['a second recipient', headers(`${ME}, someone@example.com`, SUBJECT)],
    ['a second recipient (semicolon)', headers(`${ME}; someone@example.com`, SUBJECT)],
    ['own address only as display name', headers(`"${ME}" <someone@example.com>`, SUBJECT)],
    ['look-alike address', headers('me@example.com.attacker.test', SUBJECT)],
    ['plus alias', headers('me+x@example.com', SUBJECT)],
    ['two To headers', [...headers(ME, SUBJECT), { name: 'To', value: 'someone@example.com' }]],
    ['no recipient', [{ name: 'Subject', value: SUBJECT }]],
    ['Cc', headers(ME, SUBJECT, [{ name: 'Cc', value: 'someone@example.com' }])],
    ['Bcc', headers(ME, SUBJECT, [{ name: 'Bcc', value: 'someone@example.com' }])],
    ['other subject', headers(ME, '机票监控 11/23')],
    ['prefix not at the start', headers(ME, `Re: ${SUBJECT}`)],
    ['prefix without the space', headers(ME, '价格监控')],
    ['no subject', [{ name: 'To', value: ME }]],
  ];
  for (const [name, list] of refused) assert.equal(decide(list).allowed, false, name);
  assert.equal(decide(headers(ME, SUBJECT), { account: 'other@example.com' }).allowed, false, 'another account');
});

test('a rule ends at its expiry time and is limited per day', () => {
  assert.equal(decide(headers(ME, SUBJECT), { now: new Date('2026-12-01T07:59:59Z') }).allowed, true);
  assert.equal(decide(headers(ME, SUBJECT), { now: new Date('2026-12-01T08:00:00Z') }).allowed, false);
  assert.equal(decide(headers(ME, SUBJECT), { now: new Date('2027-11-25T12:00:00Z') }).allowed, false);
  assert.equal(decide(headers(ME, SUBJECT), { sentToday: 5 }).allowed, true);
  assert.equal(decide(headers(ME, SUBJECT), { sentToday: 6 }).allowed, false);
  assert.equal(decide(headers(ME, SUBJECT), { sentToday: Infinity }).allowed, false);
});

test('rules come from a file the user keeps; no file or a bad entry means no rule', () => {
  const dir = fs.mkdtempSync(path.join(HERE, '.selftest-'));
  try {
    const file = path.join(dir, 'rules.json');
    assert.deepEqual(loadAutoSendRules(file), []);
    fs.writeFileSync(file, 'not json');
    assert.deepEqual(loadAutoSendRules(file), []);
    fs.writeFileSync(
      file,
      JSON.stringify([
        { account: ' ME@Example.com ', subjectPrefix: '价格监控 ', expires: '2026-12-01T08:00:00Z', dailyLimit: 6 },
        { account: ME, subjectPrefix: '', expires: '2026-12-01T08:00:00Z', dailyLimit: 6 },
        { account: ME, subjectPrefix: 'x ', expires: 'never', dailyLimit: 6 },
        { account: ME, subjectPrefix: 'x ', expires: '2026-12-01T08:00:00Z', dailyLimit: 0 },
      ])
    );
    assert.deepEqual(loadAutoSendRules(file), RULES);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the send log counts per account and calendar day', () => {
  const dir = fs.mkdtempSync(path.join(HERE, '.selftest-'));
  try {
    const file = path.join(dir, 'log');
    assert.equal(autoSendsToday(ME, IN_NOVEMBER, file, PACIFIC), 0);
    // 2026-11-23 08:10 and 23:30 Pacific count; the day before, another account and a damaged line do not.
    for (const [at, account] of [
      ['2026-11-23T16:10:00Z', ME],
      ['2026-11-24T07:30:00Z', ME],
      ['2026-11-23T07:30:00Z', ME],
      ['2026-11-23T16:10:00Z', 'other@example.com'],
    ])
      assert.equal(recordAutoSend({ at, account }, file), true);
    fs.appendFileSync(file, 'not json\n');
    assert.equal(autoSendsToday(ME, IN_NOVEMBER, file, PACIFIC), 2);
    assert.equal(autoSendsToday(ME, IN_NOVEMBER, dir, PACIFIC), Infinity, 'an unreadable log blocks auto-send');
    assert.equal(recordAutoSend({ at: 'x', account: ME }, path.join(dir, 'missing', 'log')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const NEWS = {
  account: ME,
  subjectPrefix: '[Intelligence]',
  sender: 'intelligence',
  reservedPrefix: '[Intelligence] 每日总结',
  expires: '2026-12-01T08:00:00Z',
  dailyLimit: 15,
};
const news = (subject, options = {}) =>
  decide(headers(ME, subject), { rules: [...RULES, NEWS], sender: 'intelligence', ...options });

test('a rule for one sender is of no use to anybody else', () => {
  assert.equal(news('[Intelligence] 快讯').allowed, true);
  assert.equal(news('[Intelligence] 快讯', { sender: undefined }).allowed, false, 'an agent connection');
  assert.equal(news('[Intelligence] 快讯', { sender: 'other' }).allowed, false);
  assert.equal(news(SUBJECT).allowed, false, 'the sender cannot use the other rules either');
  assert.equal(news(SUBJECT, { sender: undefined }).allowed, true, 'the other rules work as before');
  assert.equal(news('Re: [Intelligence] 快讯').allowed, false);
  assert.equal(
    decide(headers(ME, '[Intelligence] x', [{ name: 'Bcc', value: 'a@example.com' }]), {
      rules: [NEWS],
      sender: 'intelligence',
    }).allowed,
    false
  );
});

test('the last send of the day is kept for the evening report', () => {
  assert.equal(news('[Intelligence] 快讯', { sentToday: 13 }).allowed, true);
  assert.equal(news('[Intelligence] 快讯', { sentToday: 14 }).allowed, false);
  assert.equal(news('[Intelligence] 每日总结 2026-11-23', { sentToday: 14 }).allowed, true);
  assert.equal(news('[Intelligence] 每日总结 2026-11-23', { sentToday: 15 }).allowed, false);
  const subjectsToday = ['[Intelligence] 每日总结 2026-11-23'];
  assert.equal(news('[Intelligence] 快讯', { sentToday: 14, subjectsToday }).allowed, true, 'the report is out');
});

test('a rule whose limits cannot be read is dropped as a whole', () => {
  const dir = fs.mkdtempSync(path.join(HERE, '.selftest-'));
  try {
    const file = path.join(dir, 'rules.json');
    fs.writeFileSync(
      file,
      JSON.stringify([NEWS, { ...NEWS, sender: 5 }, { ...NEWS, sender: '' }, { ...NEWS, reservedPrefix: 'other' }])
    );
    assert.deepEqual(loadAutoSendRules(file), [NEWS]);
    const log = path.join(dir, 'log');
    recordAutoSend({ at: '2026-11-23T16:10:00Z', account: ME, subject: 'a' }, log);
    recordAutoSend({ at: '2026-11-22T16:10:00Z', account: ME, subject: 'b' }, log);
    assert.deepEqual(autoSubjectsToday(ME, IN_NOVEMBER, log, PACIFIC), ['a']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const FAMILY = {
  account: ME,
  subjectPrefix: '家具打折 ',
  expires: '2026-12-01T08:00:00Z',
  dailyLimit: 14,
  recipients: [ME, 'partner@example.com'],
  ownLimit: 2,
};
const family = (to, options = {}) => decide(headers(to, '家具打折 11/23'), { rules: [...RULES, FAMILY], ...options });

test('a rule with recipients covers exactly those addresses', () => {
  assert.equal(family(`${ME}, Partner <partner@example.com>`).allowed, true);
  assert.equal(family(`partner@example.com,${ME}`).allowed, true, 'the order does not matter');
  for (const to of [
    ME,
    'partner@example.com',
    `${ME}, partner@example.com, other@example.com`,
    `${ME}, other@example.com`,
    `${ME}, ${ME}`,
    `${ME}, partner@example.com, partner@example.com`,
    `"${ME}, partner@example.com" <other@example.com>`,
    `${ME}; partner@example.com`,
    '',
  ])
    assert.equal(family(to).allowed, false, to);
  const both = `${ME}, partner@example.com`;
  assert.equal(
    decide(headers(both, SUBJECT), { rules: [...RULES, FAMILY] }).allowed,
    false,
    'other rules stay own-address only'
  );
  assert.equal(
    decide(headers(both, '家具打折 x', [{ name: 'Cc', value: 'a@example.com' }]), { rules: [FAMILY] }).allowed,
    false
  );
  assert.equal(family(both, { now: new Date('2026-12-01T08:00:00Z') }).allowed, false, 'expired');
});

test('a rule can have a daily limit of its own besides the shared one', () => {
  const both = `${ME}, partner@example.com`;
  assert.equal(family(both, { sentToday: 9, subjectsToday: ['家具打折 a', '[Intelligence] b'] }).allowed, true);
  assert.equal(family(both, { sentToday: 2, subjectsToday: ['家具打折 a', '家具打折 b'] }).allowed, false);
  assert.equal(family(both, { sentToday: 14 }).allowed, false);
});

test('a recipients list or own limit that cannot be read drops the whole rule', () => {
  const dir = fs.mkdtempSync(path.join(HERE, '.selftest-'));
  try {
    const file = path.join(dir, 'rules.json');
    const load = (change) => {
      fs.writeFileSync(file, JSON.stringify([{ ...FAMILY, ...change }]));
      return loadAutoSendRules(file);
    };
    assert.deepEqual(load({ recipients: [` ${ME.toUpperCase()}`, 'partner@example.com'] }), [FAMILY]);
    for (const change of [
      { recipients: [] },
      { recipients: ME },
      { recipients: [ME, 'nobody'] },
      { recipients: [`${ME}, a@b`] },
      { ownLimit: 0 },
      { ownLimit: '2' },
    ])
      assert.deepEqual(load(change), [], JSON.stringify(change));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

let failed = 0;
for (const { name, run } of tests) {
  try {
    run();
    console.log(`ok   ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL ${name}\n     ${error.message}`);
  }
}
console.log(`${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
