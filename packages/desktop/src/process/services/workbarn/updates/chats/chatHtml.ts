/**
 * The reader's view of a Teams or WhatsApp chat: a messenger-style transcript (my messages on the right, the others on
 * the left with an initial avatar, day separators, the sender's name and the time once per run of messages). The
 * result is HTML for the sandboxed message frame, which keeps `<style>` but runs no scripts.
 */

export type ChatBubble = {
  mine: boolean;
  /** Display name of the sender (ignored for my messages). */
  sender: string;
  /** ISO time the message was sent. */
  at: string;
  /** The message content, already safe HTML (escaped text or the service's own formatting). */
  html: string;
};

export type ChatStyle = {
  /** Background of my bubbles, e.g. WhatsApp green or Teams lavender. */
  mineColor: string;
  /** Show the sender's name above a run of messages (group chats). */
  showNames: boolean;
};

/** Messages from the same sender this close together form one run: one name, one avatar, one time. */
const RUN_GAP_MS = 5 * 60 * 1000;
const AVATAR_COLORS = ['#3491fa', '#00b42a', '#ff7d00', '#722ed1', '#f5319d', '#0fc6c2', '#d91ad9', '#165dff'];

export const escapeHtml = (value: string): string =>
  value.replace(/[&<>"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char] ?? char);

/** Plain message text as HTML: escaped, line breaks kept, web links clickable (the frame opens them in the browser). */
export function textToHtml(value: string): string {
  return escapeHtml(value)
    .replace(/https?:\/\/[^\s<]+[^\s<.,;:!?)'"\]]/g, (url) => `<a href="${url}">${url}</a>`)
    .replace(/\n/g, '<br>');
}

const initial = (name: string): string => escapeHtml(Array.from(name.trim())[0]?.toUpperCase() ?? '?');

const avatarColor = (name: string): string => {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  return AVATAR_COLORS[hash % AVATAR_COLORS.length];
};

const time = (date: Date): string => date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
const day = (date: Date): string =>
  date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric', weekday: 'short' });

const STYLE = [
  'body{padding:12px 16px 16px;}',
  '.chat{display:flex;flex-direction:column;}',
  '.day{align-self:center;margin:14px 0 6px;padding:2px 10px;border-radius:10px;background:#f2f3f5;color:#86909c;font-size:12px;line-height:20px;}',
  '.msg{display:flex;align-items:flex-start;gap:8px;max-width:78%;margin-top:3px;}',
  '.msg.start{margin-top:12px;}',
  '.msg.me{align-self:flex-end;flex-direction:row-reverse;}',
  '.avatar{flex:none;width:30px;height:30px;border-radius:50%;color:#fff;font-size:13px;font-weight:600;line-height:30px;text-align:center;}',
  '.avatar.blank{visibility:hidden;}',
  '.col{display:flex;flex-direction:column;align-items:flex-start;min-width:0;}',
  '.me .col{align-items:flex-end;}',
  '.who{margin:0 0 3px 2px;color:#86909c;font-size:12px;}',
  '.bubble{max-width:100%;padding:7px 12px;border-radius:16px;background:#f2f3f5;color:#1f2329;line-height:1.5;overflow-wrap:anywhere;}',
  '.bubble p{margin:0;}',
  '.bubble img{border-radius:8px;}',
  '.bubble img{max-width:100%;height:auto;}',
  '.bubble .file{margin-top:4px;}',
  '.bubble .img-missing{display:inline-block;padding:6px 10px;border-radius:8px;background:#f2f3f5;color:#86909c;}',
  '.bubble a.file{display:inline-block;margin-top:4px;padding:6px 10px;border-radius:8px;background:rgba(0,0,0,.06);color:inherit;text-decoration:none;}',
  '.bubble a.file:hover{background:rgba(0,0,0,.1);}',
  '.time{margin:3px 4px 0;color:#a9aeb8;font-size:11px;}',
].join('');

/** Lays out a chat's messages (oldest first) as a messenger-style transcript. */
export function chatHtml(messages: ChatBubble[], style: ChatStyle): string {
  const parts: string[] = [];
  let previousDay = '';
  messages.forEach((message, index) => {
    const date = new Date(message.at);
    const prev = messages[index - 1];
    const next = messages[index + 1];
    const sameRun = (a: ChatBubble | undefined, b: ChatBubble | undefined): boolean =>
      !!a &&
      !!b &&
      a.mine === b.mine &&
      (a.mine || a.sender === b.sender) &&
      Math.abs(Date.parse(b.at) - Date.parse(a.at)) < RUN_GAP_MS &&
      day(new Date(a.at)) === day(new Date(b.at));
    const thisDay = day(date);
    if (thisDay !== previousDay) parts.push(`<div class="day">${escapeHtml(thisDay)}</div>`);
    previousDay = thisDay;
    const start = !sameRun(prev, message);
    const end = !sameRun(message, next);
    const name = message.sender || '?';
    const avatar = message.mine
      ? ''
      : start
        ? `<div class="avatar" style="background:${avatarColor(name)}">${initial(name)}</div>`
        : '<div class="avatar blank"></div>';
    const who = !message.mine && start && style.showNames ? `<div class="who">${escapeHtml(name)}</div>` : '';
    const bubbleStyle = message.mine ? ` style="background:${style.mineColor}"` : '';
    const stamp = end ? `<div class="time">${escapeHtml(time(date))}</div>` : '';
    parts.push(
      `<div class="msg${message.mine ? ' me' : ''}${start ? ' start' : ''}">${avatar}<div class="col">${who}` +
        `<div class="bubble"${bubbleStyle} title="${escapeHtml(date.toLocaleString())}">${message.html}</div>${stamp}</div></div>`
    );
  });
  return `<style>${STYLE}</style><div class="chat">${parts.join('')}</div>`;
}
