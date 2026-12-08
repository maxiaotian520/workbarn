import { describe, expect, it } from 'vitest';
import type { TMessage } from '@/common/chat/chatLib';
import { parseAskBlock, stripAskBlock, stripTaskMarker } from '@/common/platformTypes';
import {
  askCardOfMessage,
  composeAskAnswer,
  findAskCard,
  type AskAnswerWords,
} from '@/renderer/pages/conversation/Messages/question/askCard';

const block = (payload: unknown): string => `<!--ask\n${JSON.stringify(payload)}\n-->`;
const reply = (payload: unknown): string =>
  `我需要先确认两件事：用哪个数据库？要不要保留旧数据？\n\n${block(payload)}\n<!--task:waiting_user-->`;

describe('the ask block of an agent reply', () => {
  it('reads the questions, their options and the multi-select flag in either spelling', () => {
    const parsed = parseAskBlock(
      reply({
        questions: [
          {
            header: ' 数据库 ',
            question: ' 用哪个数据库？ ',
            options: [{ label: ' SQLite ', description: ' 本地文件 ' }, { label: 'Postgres' }],
            multiSelect: false,
            extra: 'ignored',
          },
          { question: '保留哪些旧数据？', options: [{ label: '订单' }, { label: '日志' }], multi_select: true },
          { question: '还有什么要说明的？' },
        ],
      })
    );
    expect(parsed).toEqual({
      questions: [
        {
          header: '数据库',
          question: '用哪个数据库？',
          options: [{ label: 'SQLite', description: '本地文件' }, { label: 'Postgres' }],
          multiSelect: false,
        },
        { question: '保留哪些旧数据？', options: [{ label: '订单' }, { label: '日志' }], multiSelect: true },
        { question: '还有什么要说明的？', options: [], multiSelect: false },
      ],
    });
  });

  it('ignores a block that is not valid JSON or has no usable question', () => {
    expect(parseAskBlock('Pick one.\n<!--ask {"questions":[{"question":"A?" -->')).toBeNull();
    expect(parseAskBlock('Pick one.\n<!--ask not json at all -->')).toBeNull();
    expect(parseAskBlock(block({ questions: [] }))).toBeNull();
    expect(parseAskBlock(block({ questions: [{ header: 'no question text' }, 'x', null] }))).toBeNull();
    expect(parseAskBlock(block({ questions: 'nope' }))).toBeNull();
    expect(parseAskBlock(block(['not', 'an', 'object']))).toBeNull();
    expect(parseAskBlock('no block here')).toBeNull();
    expect(parseAskBlock('<!--asking {"questions":[{"question":"A?"}]} -->')).toBeNull();
  });

  it('keeps at most 4 questions and 6 options, and drops empty or repeated options', () => {
    const options = ['a', 'b', 'a', '', 'c', 'd', 'e', 'f', 'g'].map((label) => ({ label }));
    const parsed = parseAskBlock(
      block({ questions: [1, 2, 3, 4, 5, 6].map((n) => ({ question: `Q${n}?`, options: n === 1 ? options : [] })) })
    );
    expect(parsed?.questions.map((question) => question.question)).toEqual(['Q1?', 'Q2?', 'Q3?', 'Q4?']);
    expect(parsed?.questions[0].options.map((option) => option.label)).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
  });

  it('reads a block whose labels contain the comment end marker', () => {
    const text = `Which direction?\n${block({ questions: [{ question: 'Flow?', options: [{ label: 'A --> B' }] }] })}`;
    expect(parseAskBlock(text)?.questions[0].options).toEqual([{ label: 'A --> B' }]);
    expect(stripTaskMarker(text)).toBe('Which direction?');
  });

  it('uses the last well-formed block when a reply carries several', () => {
    const text = `${block({ questions: [{ question: 'First?' }] })}\ntext\n${block({ questions: [{ question: 'Second?' }] })}`;
    expect(parseAskBlock(text)?.questions[0].question).toBe('Second?');
  });

  it('is not shown as text: the reply is displayed without the block and the task status line', () => {
    const text = reply({ questions: [{ question: '用哪个数据库？', options: [{ label: 'SQLite' }] }] });
    expect(stripTaskMarker(text)).toBe('我需要先确认两件事：用哪个数据库？要不要保留旧数据？');
    expect(stripAskBlock('before <!-- ask {"questions":[]} --> after')).toBe('before  after');
  });

  it('hides a malformed block too', () => {
    expect(stripTaskMarker('Pick one.\n\n<!--ask {oops -->\n<!--task:waiting_user-->')).toBe('Pick one.');
  });

  it('hides a block that is still being written, from its opening on', () => {
    const full = `Pick one.\n\n${block({ questions: [{ question: 'A or B?', options: [{ label: 'A' }, { label: 'B' }] }] })}`;
    const opened = full.indexOf('<!--') + '<!--'.length;
    for (let length = opened; length <= full.length; length += 1) {
      expect(stripTaskMarker(full.slice(0, length))).toBe('Pick one.');
    }
    // Nothing to parse until the block is complete.
    expect(parseAskBlock(full.slice(0, full.length - 4))).toBeNull();
    expect(parseAskBlock(full)).not.toBeNull();
  });

  it('leaves replies without a block untouched', () => {
    expect(stripTaskMarker('plain text')).toBe('plain text');
    expect(stripAskBlock('a <!-- note --> b')).toBe('a <!-- note --> b');
  });
});

const text = (id: string, position: 'left' | 'right', content: string, extra: Record<string, unknown> = {}): TMessage =>
  ({ id, type: 'text', position, created_at: 1, content: { content }, ...extra }) as unknown as TMessage;
const asking = (id: string): TMessage =>
  text(id, 'left', `Which one?\n${block({ questions: [{ question: 'Which one?', options: [{ label: 'A' }] }] })}`);
const step = (id: string): TMessage =>
  ({ id, type: 'tool_call', position: 'left', created_at: 1, content: {} }) as unknown as TMessage;

describe('which reply shows its question card', () => {
  it('is the latest text message when an agent wrote it with an ask block', () => {
    const card = findAskCard([text('u1', 'right', 'Set it up'), step('t1'), asking('a1'), step('t2')]);
    expect(card?.messageId).toBe('a1');
    expect(card?.questions[0].question).toBe('Which one?');
  });

  it('is none once the user sent anything after the question', () => {
    expect(findAskCard([asking('a1'), text('u2', 'right', 'Just use A')])).toBeNull();
  });

  it('is none after a message Workbarn sent on the user’s behalf, even a hidden one', () => {
    expect(findAskCard([asking('a1'), text('auto', 'right', '请接着做', { hidden: true })])).toBeNull();
  });

  it('is none when a later reply has no ask block: only the latest message counts', () => {
    expect(findAskCard([asking('a1'), text('a2', 'left', 'Never mind, I found it.')])).toBeNull();
  });

  it('looks past empty and hidden agent rows, and past rows the chat leaves out', () => {
    const messages = [asking('a1'), text('blank', 'left', '  '), text('hid', 'left', 'internal', { hidden: true })];
    expect(findAskCard(messages)?.messageId).toBe('a1');
    const withReplaced = [asking('a1'), text('old', 'right', 'replaced by an edit')];
    expect(findAskCard(withReplaced, (message) => message.id === 'old')?.messageId).toBe('a1');
  });

  it('never comes from the user, a teammate’s message or a non-text row', () => {
    const payload = block({ questions: [{ question: 'Q?' }] });
    expect(askCardOfMessage(text('u', 'right', payload))).toBeNull();
    expect(askCardOfMessage(text('t', 'left', payload, { content: { content: payload, teammateMessage: true } }))).toBe(
      null
    );
    expect(askCardOfMessage(step('s'))).toBeNull();
    expect(askCardOfMessage(undefined)).toBeNull();
    expect(findAskCard([])).toBeNull();
  });
});

const zh: AskAnswerWords = { heading: '【回答】', unanswered: '（未回答）', labelSeparator: '、', textSeparator: '；' };

describe('the message an answered question card sends', () => {
  it('lists every question with the chosen options and the user’s own words', () => {
    const message = composeAskAnswer(
      [{ question: '用哪个数据库？' }, { question: '保留哪些旧数据？' }, { question: '还有什么要说明的？' }],
      [
        { labels: ['SQLite'], text: '' },
        { labels: ['订单', '日志'], text: ' 只要今年的 ' },
        { labels: [], text: '先别动线上' },
      ],
      zh
    );
    expect(message).toBe(
      '【回答】\n1. 用哪个数据库？ → SQLite\n2. 保留哪些旧数据？ → 订单、日志；只要今年的\n3. 还有什么要说明的？ → 先别动线上'
    );
  });

  it('marks a skipped question so the agent knows it was left open', () => {
    const message = composeAskAnswer(
      [{ question: 'A?' }, { question: 'B?' }],
      [{ labels: ['yes'], text: '' }, undefined],
      zh
    );
    expect(message).toBe('【回答】\n1. A? → yes\n2. B? → （未回答）');
  });

  it('does not number a single question, and keeps a multi-line answer on its line', () => {
    const message = composeAskAnswer([{ question: 'Which\nport?' }], [{ labels: [], text: '8080\nor 8081' }], {
      heading: '[Answer]',
      unanswered: '(not answered)',
      labelSeparator: ', ',
      textSeparator: '; ',
    });
    expect(message).toBe('[Answer]\nWhich port? → 8080 or 8081');
  });
});
