/** Writes a mail, or a Teams or WhatsApp chat, as Paseo shows it: Markdown, from text that strangers wrote. */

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

const TAIL = 200;
export const tailOf = (body) => body.slice(-TAIL);
/** What a chat has that was not given yet; `tail` is how the text given last ended. All of it when that is not found. */
export function chatText(item, tail = '') {
  const at = tail ? item.body.lastIndexOf(tail) : -1;
  if (at >= 0) return spoken(item.body.slice(at + tail.length));
  const name = `**${item.kind === 'teams' ? 'Teams' : 'WhatsApp'}：${line(item.subject)}**`;
  return `${name}\n\n${spoken(item.body) || '（没有文字内容）'}`;
}
