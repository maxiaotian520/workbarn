/** Writes a mail, a Teams or WhatsApp chat or an account's list as Paseo shows it: Markdown, from strangers' text. */

const two = (value) => String(value).padStart(2, '0');
const local = (value) => {
  const at = new Date(value);
  return Number.isNaN(at.getTime())
    ? ''
    : `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`;
};
/** Line breaks stay; nothing in it may load a picture (senders see who opened it), start a code block or use HTML. */
const plain = (text) =>
  text
    .replace(/\r\n?/g, '\n')
    .replace(/!\[/g, '!\\[')
    .replace(/`{3,}|~{3,}/g, (fence) => [...fence].map((sign) => `\\${sign}`).join(''))
    .replace(/<(?=[a-z/!?])/gi, '\\<')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/([^\n])\n(?=[^\n])/g, '$1  \n')
    .trim();
const line = (text) => plain(String(text)).replace(/\s*\n\s*/g, ' ');

/** The messages of a chat: "Name (2026-12-25 18:04 UTC): text", with the time as it is here. */
const spoken = (body) =>
  plain(body.replace(/ \[file not saved yet: [^\]]*\]/g, '（有附件）')).replace(
    /^(.{1,200}?) \((\d{4}-\d\d-\d\d) (\d\d:\d\d) UTC\): /gm,
    (_all, who, day, time) => `**${who === 'Me' ? '我' : who}** ${local(`${day}T${time}:00Z`).slice(5)}  \n`
  );

export function mailText(item) {
  const rows = [
    ['发件人', item.from],
    ['收件人', item.to.join('、')],
    ['抄送', item.cc.join('、')],
    ['时间', local(item.receivedAt)],
  ];
  const head = rows.filter(([, value]) => value).map(([name, value]) => `${name}：${line(value)}`);
  const cut = item.truncated ? '\n\n（原文较长，这里只有前面一部分）' : '';
  return `**${line(item.subject) || '（无主题）'}**\n\n${head.join('  \n')}\n\n---\n\n${plain(item.body) || '（没有文字内容）'}${cut}`;
}

const PROVIDER = { gmail: 'Gmail', outlook: 'Outlook', teams: 'Teams', whatsapp: 'WhatsApp' };
const PREVIEW = 120;
const at = (row) => Date.parse(row.receivedAt) || 0;
const headline = (row) => {
  const who = line(row.from.replace(/<[^>]*>/, '').replaceAll('"', '')) || line(row.from);
  const about = line(row.subject);
  const said = line(row.preview).slice(0, PREVIEW);
  const marks = [local(row.receivedAt).slice(5), row.awaitingReply ? '等你回复' : ''].filter(Boolean).join(' · ');
  const text = [about === who ? '' : about, said].filter(Boolean).join('：');
  return `- ${row.unread ? '🔵 ' : ''}**${who}** ${marks}${text ? `  \n  ${text}` : ''}`;
};
/** All of an account's newest messages, or with `since` (how far it was given, as `tailOfAccount`) what came after. */
export function accountText(item, since = '') {
  if (since) {
    const fresh = item.messages.filter((row) => at(row) > Number(since) && !row.fromMe);
    return fresh.length ? `**新消息 ${fresh.length} 条**\n\n${fresh.map(headline).join('\n')}` : '';
  }
  const counts = `未读 ${item.unread} 条，等你回复 ${item.awaitingReply} 条。这里可以问这个账号的所有消息。`;
  const failed = item.failed ? '\n\n⚠ 这个账号现在读不到，请在电脑的「消息」页点「账号」重新登录。' : '';
  const more =
    item.listed > item.messages.length ? `\n\n（一共 ${item.listed} 条，这里列最新 ${item.messages.length} 条）` : '';
  const list = item.messages.map(headline).join('\n') || '（收件箱里现在没有消息）';
  return `**${PROVIDER[item.provider]} ${line(item.email)}**\n\n${counts}${failed}\n\n---\n\n${list}${more}`;
}
export const tailOfAccount = (item, since = '') => String(Math.max(Number(since) || 1, ...item.messages.map(at)));

const TAIL = 200;
export const tailOf = (body) => body.slice(-TAIL);
/** What a chat has that was not given yet; `tail` is how the text given last ended. All of it when that is not found. */
export function chatText(item, tail = '') {
  const at = tail ? item.body.lastIndexOf(tail) : -1;
  if (at >= 0) return spoken(item.body.slice(at + tail.length));
  const name = `**${item.kind === 'teams' ? 'Teams' : 'WhatsApp'}：${line(item.subject)}**`;
  return `${name}\n\n${spoken(item.body) || '（没有文字内容）'}`;
}
