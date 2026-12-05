/**
 * What a chat listing says about each chat, for reply reminders: is it a chat between two people, and who wrote the
 * newest message. A chat is only listed here when the listing states both; nothing is guessed.
 */
export type ChatFact = {
  /** A chat between the user and one other person. */
  direct: boolean;
  /** The newest message is the user's own. */
  fromMe: boolean;
  /** Id of the newest message (`InboxMessage.version`), so a fact is only used for the message it describes. */
  version: string;
};

type Json = Record<string, unknown>;
const record = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.map(record) : []);
const parse = (output: string): Json => {
  try {
    return record(JSON.parse(output));
  } catch {
    return {};
  }
};

/**
 * Facts from Microsoft Graph `list-chats` (with `lastMessagePreview` and `members`). Two people: `chatType` is
 * `oneOnOne` (or, when Graph left the type out, the chat has exactly two members). The user is the member with the
 * account's address; a chat where that member or the message's author is unknown (system messages) is left out.
 */
export function teamsChatFacts(output: string, accountId: string, email: string): Map<string, ChatFact> {
  const facts = new Map<string, ChatFact>();
  for (const chat of list(parse(output).value)) {
    const id = text(chat.id);
    const preview = record(chat.lastMessagePreview);
    const members = list(chat.members);
    const me = text(members.find((member) => text(member.email).toLowerCase() === email.toLowerCase())?.userId);
    const author = text(record(record(preview.from).user).id);
    if (!id || !text(preview.id) || !me || !author) continue;
    const type = text(chat.chatType);
    facts.set(`${accountId}:${id}`, {
      direct: type ? type === 'oneOnOne' : members.length === 2,
      fromMe: author === me,
      version: text(preview.id),
    });
  }
  return facts;
}

/**
 * Facts from `whatsapp_list_chats` (`{ chats: [{ id, isGroup, last: { id, fromMe } }] }`). A chat without an explicit
 * `isGroup` or `fromMe`, and broadcast lists and channels, are left out.
 */
export function whatsappChatFacts(output: string, accountId: string): Map<string, ChatFact> {
  const facts = new Map<string, ChatFact>();
  for (const chat of list(parse(output).chats)) {
    const id = text(chat.id);
    const last = record(chat.last);
    if (!id || !text(last.id) || typeof chat.isGroup !== 'boolean' || typeof last.fromMe !== 'boolean') continue;
    if (/@(broadcast|newsletter)$/i.test(id)) continue;
    facts.set(`${accountId}:${id}`, {
      direct: !chat.isGroup && !/@g\.us$/i.test(id),
      fromMe: last.fromMe,
      version: text(last.id),
    });
  }
  return facts;
}
