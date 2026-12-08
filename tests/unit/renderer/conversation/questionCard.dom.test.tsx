import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Message } from '@arco-design/web-react';
import type { IMessageAsk } from '@/common/chat/chatLib';
import type { AskBlockQuestion } from '@/common/platformTypes';

const mocks = vi.hoisted(() => ({
  answerAsk: vi.fn(),
  isProcessing: false,
  words: {
    'messages.askAnswerHeading': '【回答】',
    'messages.askAnswerUnanswered': '（未回答）',
    'messages.askAnswerLabelSeparator': '、',
    'messages.askAnswerTextSeparator': '；',
  } as Record<string, string>,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => mocks.words[key] ?? key }),
}));
vi.mock('@/common/adapter/ipcBridge', () => ({
  conversation: { answerAsk: { invoke: mocks.answerAsk } },
}));
vi.mock('@/renderer/pages/conversation/runtime/useConversationRuntimeView', () => ({
  useConversationRuntimeView: () => ({ isProcessing: mocks.isProcessing }),
}));
// Dictation itself has its own tests; here the mic only hands over what was said.
vi.mock('@/renderer/components/chat/SpeechInputButton', () => ({
  default: ({ onTranscript }: { onTranscript: (text: string) => void }) => (
    <button type='button' data-testid='mic' onClick={() => onTranscript('spoken words')}>
      mic
    </button>
  ),
}));

import { emitter } from '@/renderer/utils/emitter';
import MessageQuestion from '@/renderer/pages/conversation/Messages/question/MessageQuestion';
import AskBlockCard from '@/renderer/pages/conversation/Messages/question/AskBlockCard';

type SendRequest = { conversation_id: string; input: string; claim: () => boolean; done: (sent: boolean) => void };

const option = (question: number, label: string): HTMLElement =>
  screen.getByTestId(`message-question-option-${question}-${label}`);
const field = (question: number): HTMLTextAreaElement =>
  screen.getByTestId(`message-question-text-${question}`) as HTMLTextAreaElement;
const submitButton = (): HTMLButtonElement => screen.getByTestId('message-question-submit') as HTMLButtonElement;

const askMessage = (): IMessageAsk =>
  ({
    id: 'ask-1',
    msg_id: 'ask-1',
    conversation_id: 'conv-1',
    type: 'ask',
    position: 'left',
    created_at: 1,
    content: {
      session_id: 's',
      request_id: 'req-1',
      questions: [
        { question: 'Which database?', header: 'DB', options: [{ label: 'SQLite' }, { label: 'Postgres' }] },
        { question: 'Keep what?', multi_select: true, options: [{ label: 'Orders' }, { label: 'Logs' }] },
      ],
    },
  }) as unknown as IMessageAsk;

beforeEach(() => {
  mocks.answerAsk.mockReset();
  mocks.answerAsk.mockResolvedValue(undefined);
  mocks.isProcessing = false;
});

afterEach(() => {
  cleanup();
  emitter.removeAllListeners('sendbox.send');
  emitter.removeAllListeners('sendbox.focus');
  vi.restoreAllMocks();
});

describe('the native question card (ask frame)', () => {
  it('sends every answer over the ask channel, the user’s own words as one more label', async () => {
    render(<MessageQuestion message={askMessage()} />);
    fireEvent.click(option(0, 'Postgres'));
    fireEvent.click(option(1, 'Orders'));
    fireEvent.click(option(1, 'Logs'));
    fireEvent.change(field(1), { target: { value: '  only this year  ' } });
    fireEvent.click(submitButton());

    await waitFor(() => expect(mocks.answerAsk).toHaveBeenCalledTimes(1));
    expect(mocks.answerAsk).toHaveBeenCalledWith({
      conversation_id: 'conv-1',
      request_id: 'req-1',
      answers: [
        { question: 'Which database?', labels: ['Postgres'] },
        { question: 'Keep what?', labels: ['Orders', 'Logs', 'only this year'] },
      ],
    });
    expect((await screen.findByTestId('message-question-status')).textContent).toContain('messages.askAnswered');
  });

  it('cannot be submitted until every question has an answer', () => {
    render(<MessageQuestion message={askMessage()} />);
    fireEvent.click(option(0, 'SQLite'));
    expect(submitButton().disabled).toBe(true);
    fireEvent.keyDown(field(0), { key: 'Enter' });
    expect(mocks.answerAsk).not.toHaveBeenCalled();
    // Typed words alone answer a question, without picking anything first.
    fireEvent.change(field(1), { target: { value: 'nothing' } });
    expect(submitButton().disabled).toBe(false);
  });

  it('takes a single choice back on a second click', () => {
    render(<MessageQuestion message={askMessage()} />);
    fireEvent.change(field(1), { target: { value: 'all of it' } });
    fireEvent.click(option(0, 'SQLite'));
    expect(submitButton().disabled).toBe(false);
    fireEvent.click(option(0, 'SQLite'));
    expect(submitButton().disabled).toBe(true);
  });

  it('submits on Enter in a text field, and puts dictated words into the field', async () => {
    render(<MessageQuestion message={askMessage()} />);
    fireEvent.click(screen.getAllByTestId('mic')[0]);
    expect(field(0).value).toBe('spoken words');
    fireEvent.change(field(1), { target: { value: 'logs' } });
    // Shift+Enter is a new line, Enter during composition confirms the input method.
    fireEvent.keyDown(field(1), { key: 'Enter', shiftKey: true });
    fireEvent.keyDown(field(1), { key: 'Enter', keyCode: 229 });
    expect(mocks.answerAsk).not.toHaveBeenCalled();
    fireEvent.keyDown(field(1), { key: 'Enter' });

    await waitFor(() => expect(mocks.answerAsk).toHaveBeenCalledTimes(1));
    expect(mocks.answerAsk.mock.calls[0][0].answers).toEqual([
      { question: 'Which database?', labels: ['spoken words'] },
      { question: 'Keep what?', labels: ['logs'] },
    ]);
  });

  it('declines explicitly when dismissed', async () => {
    render(<MessageQuestion message={askMessage()} />);
    fireEvent.click(screen.getByTestId('message-question-decline'));
    await waitFor(() =>
      expect(mocks.answerAsk).toHaveBeenCalledWith({ conversation_id: 'conv-1', request_id: 'req-1', decline: true })
    );
    expect((await screen.findByTestId('message-question-status')).textContent).toContain('messages.askDeclined');
  });
});

const QUESTIONS: AskBlockQuestion[] = [
  { question: '用哪个数据库？', options: [{ label: 'SQLite' }, { label: 'Postgres' }], multiSelect: false },
  { question: '保留哪些旧数据？', options: [{ label: '订单' }, { label: '日志' }], multiSelect: true },
  { question: '还有什么要说明的？', options: [], multiSelect: false },
];

const renderCard = (messageId: string, questions = QUESTIONS) =>
  render(
    <AskBlockCard
      card={{ messageId, questions }}
      sourceConversationId='conv-1'
      conversationId='conv-1'
      className='row'
    />
  );

/** A send box of the conversation that takes what the card sends. */
const sendBox = (answer: boolean | 'later' = true) => {
  const requests: SendRequest[] = [];
  emitter.on('sendbox.send', (request) => {
    if (request.conversation_id !== 'conv-1' || !request.claim()) return;
    requests.push(request);
    if (answer !== 'later') request.done(answer);
  });
  return requests;
};

describe('the question card of an ask block', () => {
  it('sends the answers as one message through the send box of the conversation', async () => {
    const requests = sendBox();
    renderCard('m-send');
    fireEvent.click(option(0, 'SQLite'));
    fireEvent.click(option(1, '订单'));
    fireEvent.click(option(1, '日志'));
    fireEvent.change(field(1), { target: { value: '只要今年的' } });
    fireEvent.change(field(2), { target: { value: '先别动线上' } });
    fireEvent.click(submitButton());

    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0].input).toBe(
      '【回答】\n1. 用哪个数据库？ → SQLite\n2. 保留哪些旧数据？ → 订单、日志；只要今年的\n3. 还有什么要说明的？ → 先别动线上'
    );
    expect((await screen.findByTestId('message-question-status')).textContent).toContain('messages.askAnswered');
  });

  it('can be sent with one answer; the questions left open are marked for the agent', async () => {
    const requests = sendBox();
    renderCard('m-skip');
    expect(submitButton().disabled).toBe(true);
    fireEvent.change(field(2), { target: { value: '都听你的' } });
    fireEvent.keyDown(field(2), { key: 'Enter' });

    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0].input).toBe(
      '【回答】\n1. 用哪个数据库？ → （未回答）\n2. 保留哪些旧数据？ → （未回答）\n3. 还有什么要说明的？ → 都听你的'
    );
  });

  it('shows a question without options as a text field only, and does not number a single question', async () => {
    const requests = sendBox();
    renderCard('m-free', [QUESTIONS[2]]);
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    fireEvent.click(screen.getByTestId('mic'));
    fireEvent.click(submitButton());

    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0].input).toBe('【回答】\n还有什么要说明的？ → spoken words');
  });

  it('cannot be sent twice while the answer is on its way, and stays usable when the send is refused', async () => {
    const requests = sendBox('later');
    renderCard('m-refused');
    fireEvent.click(option(0, 'SQLite'));
    fireEvent.click(submitButton());
    fireEvent.click(submitButton());
    expect(requests).toHaveLength(1);

    act(() => requests[0].done(false));
    await waitFor(() => expect(submitButton().disabled).toBe(false));
    expect(screen.queryByTestId('message-question-status')).toBeNull();
  });

  it('says so when no send box of the conversation can take the answer', async () => {
    const warning = vi.spyOn(Message, 'warning').mockImplementation(() => undefined as never);
    renderCard('m-nobox');
    fireEvent.click(option(0, 'SQLite'));
    fireEvent.click(submitButton());

    await waitFor(() => expect(warning).toHaveBeenCalledWith('messages.askSendUnavailable'));
    expect(submitButton().disabled).toBe(false);
  });

  it('goes away on “I’ll say it myself”, hands the cursor to the send box, and stays away', () => {
    const focus = vi.fn();
    emitter.on('sendbox.focus', focus);
    const sent = sendBox();
    const view = renderCard('m-dismiss');
    fireEvent.click(screen.getByTestId('message-question-decline'));

    expect(screen.queryByTestId('ask-block-card')).toBeNull();
    expect(focus).toHaveBeenCalledWith(expect.objectContaining({ conversation_id: 'conv-1' }));
    expect(sent).toHaveLength(0);
    view.unmount();
    renderCard('m-dismiss');
    expect(screen.queryByTestId('ask-block-card')).toBeNull();
  });

  it('is not shown while the agent is still writing', () => {
    mocks.isProcessing = true;
    const view = renderCard('m-writing');
    expect(screen.queryByTestId('ask-block-card')).toBeNull();
    mocks.isProcessing = false;
    view.rerender(
      <AskBlockCard
        card={{ messageId: 'm-writing', questions: QUESTIONS }}
        sourceConversationId='conv-1'
        conversationId='conv-1'
      />
    );
    expect(screen.getByTestId('ask-block-card')).toBeTruthy();
  });
});
