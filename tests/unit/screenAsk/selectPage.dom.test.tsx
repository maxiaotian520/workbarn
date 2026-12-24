import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { ScreenAskShot } from '@/common/types/screenAsk';

const hooks = vi.hoisted(() => ({
  listeners: new Map<string, (data: unknown) => void>(),
  crop: vi.fn((..._args: unknown[]) => 'data:image/png;base64,CROP'),
}));

vi.mock('react-i18next', () => {
  const t = (key: string, options?: Record<string, unknown>): string =>
    options ? `${key}|${JSON.stringify(options)}` : key;
  return { useTranslation: () => ({ t, i18n: { language: 'zh-CN' } }) };
});

// Bridge events from the main process: the test plays the main process.
vi.mock('@/common/platform/bridge', () => ({
  bridge: {
    buildEmitter: (key: string) => ({
      on: (listener: (data: unknown) => void) => {
        hooks.listeners.set(key, listener);
        return () => hooks.listeners.delete(key);
      },
      emit: () => {},
    }),
  },
}));

vi.mock('@/common', () => ({
  ipcBridge: {
    assistants: {
      list: {
        invoke: async () => [
          { id: 'a-claude', name: 'Claude Code' },
          { id: 'a-codex', name: 'Codex' },
        ],
      },
    },
  },
}));
vi.mock('@renderer/pages/inbox/MailAiChat', () => ({ replyAgents: (rows: unknown[]) => rows }));

// The shared agent switcher has its own tests; here it shows its value and offers each choice as a button.
vi.mock('@/renderer/components/agentThread/AgentSwitch', () => ({
  default: ({
    agents,
    value,
    onChange,
    testId,
  }: {
    agents: Array<{ id: string }>;
    value: string;
    onChange: (id: string) => void;
    testId: string;
  }) => (
    <span data-testid={testId} data-value={value}>
      {['__workbarn_auto__', ...agents.map((row) => row.id)].map((id) => (
        <button key={id} type='button' onClick={() => onChange(id)} data-testid={`pick-${id}`}>
          {id}
        </button>
      ))}
    </span>
  ),
}));

// The canvas crop is tested on its own (selectionCrop.test.ts); here it records what it was asked for.
vi.mock('@renderer/pages/screenAsk/selection', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@renderer/pages/screenAsk/selection')>()),
  cropSelection: (...args: unknown[]) => hooks.crop(...args),
}));

import { Message } from '@arco-design/web-react';
import SelectPage from '@renderer/pages/screenAsk/SelectPage';

const SHOT: ScreenAskShot = {
  session: 's1',
  displayId: 'd1',
  dataUrl: 'data:image/png;base64,SHOT',
  width: 2560,
  height: 1440,
  bounds: { x: 100, y: 50, width: 1280, height: 720 },
  scaleFactor: 2,
  mode: 'rect',
  lastAgent: '',
};

let shot: ScreenAskShot = SHOT;
let copyAnswer = (): unknown => null;
let saveAnswer = (): unknown => ({ path: 'C:/Downloads/a.png' });
const request = vi.fn(async (action: string, _payload?: Record<string, unknown>): Promise<unknown> => {
  if (action === 'screenAskShot') return shot;
  if (action === 'screenAskSubmit') return { askId: 'ask-1' };
  if (action === 'screenAskCopy') return copyAnswer();
  if (action === 'screenAskSave') return saveAnswer();
  return null;
});
const calls = (action: string): unknown[] => request.mock.calls.filter(([name]) => name === action).map(([, p]) => p);

const setWindow = (width: number, height: number): void => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: height });
};

const mount = async (): Promise<void> => {
  render(
    <MemoryRouter initialEntries={['/screen-ask/select?display=d1']}>
      <SelectPage />
    </MemoryRouter>
  );
  await waitFor(() => expect(calls('screenAskReady')).toContainEqual({ displayId: 'd1', session: '' }));
  await act(async () => {
    hooks.listeners.get('screen-ask:shot')?.({ session: 's1' });
  });
  fireEvent.load(await screen.findByTestId('screen-ask-shot'));
};

const drag = (from: [number, number], to: [number, number]): void => {
  fireEvent.mouseDown(screen.getByTestId('screen-ask-surface'), { button: 0, clientX: from[0], clientY: from[1] });
  fireEvent.mouseMove(window, { clientX: (from[0] + to[0]) / 2, clientY: (from[1] + to[1]) / 2 });
  fireEvent.mouseMove(window, { clientX: to[0], clientY: to[1] });
  fireEvent.mouseUp(window, { button: 0, clientX: to[0], clientY: to[1] });
};

const loop = (cx: number, cy: number, radius: number, steps = 24): void => {
  fireEvent.mouseDown(screen.getByTestId('screen-ask-surface'), { button: 0, clientX: cx + radius, clientY: cy });
  for (let step = 1; step <= steps; step++) {
    const angle = (step / steps) * Math.PI * 2;
    fireEvent.mouseMove(window, { clientX: cx + radius * Math.cos(angle), clientY: cy + radius * Math.sin(angle) });
  }
  fireEvent.mouseUp(window, { button: 0, clientX: cx + radius, clientY: cy });
};

const mode = (): string | null => screen.getByTestId('screen-ask-select').getAttribute('data-mode');

beforeEach(() => {
  shot = SHOT;
  copyAnswer = () => null;
  saveAnswer = () => ({ path: 'C:/Downloads/a.png' });
  setWindow(1280, 720);
  hooks.listeners.clear();
  hooks.crop.mockClear();
  request.mockClear();
  window.workbarnAPI = { request } as unknown as typeof window.workbarnAPI;
});

afterEach(() => {
  cleanup();
});

describe('screen ask selection page', () => {
  it('asks for the shot when told, shows it over the whole window and then says it is drawn', async () => {
    await mount();
    expect(calls('screenAskShot')).toContainEqual({ displayId: 'd1', session: 's1' });
    const image = screen.getByTestId('screen-ask-shot');
    expect(image.getAttribute('src')).toBe(SHOT.dataUrl);
    expect(image.style.width).toBe('100vw');
    expect(calls('screenAskReady')).toContainEqual({ displayId: 'd1', session: 's1' });
    expect(screen.queryByTestId('screen-ask-card')).toBeNull();
  });

  it('opens the question card after a rectangle is dragged, and not after a click', async () => {
    await mount();
    drag([200, 200], [202, 201]);
    expect(screen.queryByTestId('screen-ask-card')).toBeNull();
    drag([200, 200], [400, 300]);
    expect(screen.getByTestId('screen-ask-card')).toBeTruthy();
    expect(screen.getByTestId('screen-ask-outline').getAttribute('d')).toBe('M200 200H400V300H200Z');
  });

  it('switches the mode with Tab, R, F, the toolbar and the mouse side buttons', async () => {
    await mount();
    expect(mode()).toBe('rect');
    fireEvent.keyDown(window, { key: 'Tab' });
    expect(mode()).toBe('freehand');
    fireEvent.keyDown(window, { key: 'r' });
    expect(mode()).toBe('rect');
    fireEvent.keyDown(window, { key: 'F' });
    expect(mode()).toBe('freehand');
    fireEvent.click(screen.getByTestId('screen-ask-mode-rect'));
    expect(mode()).toBe('rect');
    // The side button's back / forward is stopped.
    expect(fireEvent.mouseDown(window, { button: 3 })).toBe(false);
    expect(fireEvent.mouseUp(window, { button: 3 })).toBe(false);
    expect(mode()).toBe('freehand');
    fireEvent.mouseUp(window, { button: 4 });
    expect(mode()).toBe('rect');
  });

  it('starts in the mode used last time and does not take mode keys typed in the question', async () => {
    shot = { ...SHOT, mode: 'freehand' };
    await mount();
    expect(mode()).toBe('freehand');
    loop(500, 400, 80);
    const question = screen.getByTestId('screen-ask-question');
    question.focus();
    fireEvent.keyDown(question, { key: 'r' });
    expect(mode()).toBe('freehand');
  });

  it('says how to leave; Escape leaves at once, with nothing copied when nothing was marked', async () => {
    await mount();
    expect(screen.getByTestId('screen-ask-esc-hint').textContent).toBe('screenAsk.select.escHint');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(calls('screenAskCancel')).toEqual([{ session: 's1' }]);
    expect(calls('screenAskCopy')).toHaveLength(0);
    expect(screen.queryByTestId('screen-ask-shot')).toBeNull();
  });

  it('copies each marked part once by itself and saves no file; Escape then leaves', async () => {
    await mount();
    drag([200, 100], [400, 250]);
    await waitFor(() => expect(screen.getByTestId('screen-ask-copy-state').getAttribute('data-state')).toBe('copied'));
    expect(calls('screenAskCopy')).toEqual([{ session: 's1', imagePng: 'data:image/png;base64,CROP', mode: 'rect' }]);
    fireEvent.change(screen.getByTestId('screen-ask-question'), { target: { value: 'typing' } });
    expect(calls('screenAskCopy')).toHaveLength(1);
    drag([300, 300], [500, 400]);
    await waitFor(() => expect(calls('screenAskCopy')).toHaveLength(2));
    expect(calls('screenAskSave')).toHaveLength(0);
    fireEvent.keyDown(screen.getByTestId('screen-ask-question'), { key: 'Escape' });
    expect(calls('screenAskCancel')).toEqual([{ session: 's1' }]);
    expect(screen.queryByTestId('screen-ask-shot')).toBeNull();
  });

  it('closes with Enter when no question is typed, once the copy is on the clipboard', async () => {
    let copyDone = (): void => {};
    copyAnswer = () => new Promise<null>((resolve) => (copyDone = () => resolve(null)));
    await mount();
    drag([200, 100], [400, 250]);
    fireEvent.keyDown(screen.getByTestId('screen-ask-question'), { key: 'Enter', keyCode: 13 });
    await act(async () => {});
    // Still being copied: leaving now could lose the picture.
    expect(calls('screenAskCancel')).toHaveLength(0);
    await act(async () => copyDone());
    await waitFor(() => expect(calls('screenAskCancel')).toEqual([{ session: 's1' }]));
    expect(calls('screenAskCopy')).toHaveLength(1);
    expect(calls('screenAskSubmit')).toHaveLength(0);
    expect(screen.queryByTestId('screen-ask-shot')).toBeNull();
  });

  it('takes Enter outside the question too, but not before something is marked or with a question typed', async () => {
    await mount();
    fireEvent.keyDown(window, { key: 'Enter' });
    await act(async () => {});
    expect(calls('screenAskCancel')).toHaveLength(0);
    drag([200, 100], [400, 250]);
    const question = screen.getByTestId('screen-ask-question');
    fireEvent.change(question, { target: { value: 'Keep me' } });
    question.blur();
    fireEvent.keyDown(window, { key: 'Enter' });
    await act(async () => {});
    expect(calls('screenAskCancel')).toHaveLength(0);
    fireEvent.change(question, { target: { value: '' } });
    fireEvent.keyDown(window, { key: 'Enter' });
    await waitFor(() => expect(calls('screenAskCancel')).toEqual([{ session: 's1' }]));
  });

  it('says when copying failed; 完成 copies again and closes only when that worked', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    copyAnswer = () => {
      throw new Error('busy');
    };
    await mount();
    drag([200, 100], [400, 250]);
    await waitFor(() => expect(screen.getByTestId('screen-ask-copy-state').getAttribute('data-state')).toBe('failed'));
    fireEvent.click(screen.getByTestId('screen-ask-done'));
    await waitFor(() => expect(calls('screenAskCopy')).toHaveLength(2));
    await waitFor(() => expect(screen.getByTestId('screen-ask-copy-state').getAttribute('data-state')).toBe('failed'));
    expect(calls('screenAskCancel')).toHaveLength(0);
    warn.mockRestore();
    copyAnswer = () => null;
    fireEvent.click(screen.getByTestId('screen-ask-done'));
    await waitFor(() => expect(calls('screenAskCancel')).toEqual([{ session: 's1' }]));
  });

  it('right-click drops the selection, and with nothing marked ends the screen ask', async () => {
    await mount();
    drag([200, 200], [400, 300]);
    fireEvent.contextMenu(screen.getByTestId('screen-ask-surface'));
    expect(screen.queryByTestId('screen-ask-card')).toBeNull();
    expect(calls('screenAskCancel')).toHaveLength(0);
    fireEvent.contextMenu(screen.getByTestId('screen-ask-surface'));
    expect(calls('screenAskCancel')).toEqual([{ session: 's1' }]);
  });

  it('does not send an empty question', async () => {
    await mount();
    drag([200, 200], [400, 300]);
    const send = screen.getByTestId('screen-ask-send');
    expect(send.hasAttribute('disabled')).toBe(true);
    fireEvent.change(screen.getByTestId('screen-ask-question'), { target: { value: '   ' } });
    fireEvent.keyDown(screen.getByTestId('screen-ask-question'), { key: 'Enter', keyCode: 13 });
    expect(calls('screenAskSubmit')).toHaveLength(0);
  });

  it('sends the cropped part with its place on screen, the question and the agent', async () => {
    shot = { ...SHOT, lastAgent: 'a-codex' };
    await mount();
    drag([200, 100], [400, 250]);
    await waitFor(() => expect(screen.getByTestId('screen-ask-agent').getAttribute('data-value')).toBe('a-codex'));
    fireEvent.change(screen.getByTestId('screen-ask-question'), { target: { value: '  What is this?  ' } });
    fireEvent.click(screen.getByTestId('screen-ask-send'));
    await waitFor(() => expect(calls('screenAskSubmit')).toHaveLength(1));
    expect(calls('screenAskSubmit')[0]).toEqual({
      session: 's1',
      displayId: 'd1',
      imagePng: 'data:image/png;base64,CROP',
      rect: { x: 300, y: 150, width: 200, height: 150 },
      mode: 'rect',
      question: 'What is this?',
      agent: 'a-codex',
    });
    // Physical pixels per page pixel: 2560 / 1280.
    expect(hooks.crop.mock.calls[0][2]).toBe(2);
    expect(hooks.crop.mock.calls[0][3]).toBe(2560);
    await waitFor(() => expect(screen.queryByTestId('screen-ask-shot')).toBeNull());
  });

  it('saves the marked part without a question, then closes; nothing is asked', async () => {
    await mount();
    drag([200, 100], [400, 250]);
    fireEvent.click(screen.getByTestId('screen-ask-save'));
    await waitFor(() => expect(calls('screenAskSave')).toHaveLength(1));
    expect(calls('screenAskSave')[0]).toEqual({
      session: 's1',
      imagePng: 'data:image/png;base64,CROP',
      mode: 'rect',
    });
    expect(hooks.crop.mock.calls[0][2]).toBe(2);
    await waitFor(() => expect(screen.queryByTestId('screen-ask-shot')).toBeNull());
    expect(calls('screenAskSubmit')).toHaveLength(0);
  });

  it('stays with the marked part and the question when saving fails', async () => {
    const notice = vi.spyOn(Message, 'error').mockImplementation(() => () => {});
    saveAnswer = () => {
      throw new Error('disk full');
    };
    await mount();
    drag([200, 100], [400, 250]);
    fireEvent.change(screen.getByTestId('screen-ask-question'), { target: { value: 'Keep me' } });
    fireEvent.click(screen.getByTestId('screen-ask-save'));
    await waitFor(() => expect(notice).toHaveBeenCalledWith(expect.stringMatching(/saveFailed.*disk full/)));
    notice.mockRestore();
    expect((screen.getByTestId('screen-ask-question') as HTMLTextAreaElement).value).toBe('Keep me');
    expect(screen.getByTestId('screen-ask-send').hasAttribute('disabled')).toBe(false);
  });

  it('converts with the page zoom when the window is not as wide in page pixels as the display in DIP', async () => {
    // Interface zoom 0.95: 1280 × 720 DIP are 1216 × 684 page pixels.
    setWindow(1216, 684);
    await mount();
    drag([190, 95], [380, 190]);
    fireEvent.change(screen.getByTestId('screen-ask-question'), { target: { value: 'Zoomed?' } });
    fireEvent.keyDown(screen.getByTestId('screen-ask-question'), { key: 'Enter', keyCode: 13 });
    await waitFor(() => expect(calls('screenAskSubmit')).toHaveLength(1));
    const { rect } = calls('screenAskSubmit')[0] as { rect: { x: number; y: number; width: number; height: number } };
    expect(rect.x).toBeCloseTo(300);
    expect(rect.y).toBeCloseTo(150);
    expect(rect.width).toBeCloseTo(200);
    expect(rect.height).toBeCloseTo(100);
    expect(hooks.crop.mock.calls[0][2]).toBeCloseTo(2560 / 1216);
  });

  it('defaults to Auto, sends a freehand loop as such and keeps the question when the area is drawn again', async () => {
    await mount();
    fireEvent.keyDown(window, { key: 'f' });
    loop(500, 400, 80);
    expect(screen.getByTestId('screen-ask-agent').getAttribute('data-value')).toBe('__workbarn_auto__');
    fireEvent.change(screen.getByTestId('screen-ask-question'), { target: { value: 'Keep me' } });
    loop(600, 300, 60);
    expect((screen.getByTestId('screen-ask-question') as HTMLTextAreaElement).value).toBe('Keep me');
    fireEvent.click(screen.getByTestId('screen-ask-send'));
    await waitFor(() => expect(calls('screenAskSubmit')).toHaveLength(1));
    const submit = calls('screenAskSubmit')[0] as { mode: string; agent: string; rect: { x: number } };
    expect(submit.mode).toBe('freehand');
    expect(submit.agent).toBe('__workbarn_auto__');
    expect(submit.rect.x).toBeCloseTo(100 + 540, 0);
  });

  it('goes back to waiting when the session is reset elsewhere', async () => {
    await mount();
    drag([200, 200], [400, 300]);
    await act(async () => {
      hooks.listeners.get('screen-ask:reset')?.({});
    });
    expect(screen.queryByTestId('screen-ask-shot')).toBeNull();
    expect(screen.queryByTestId('screen-ask-card')).toBeNull();
  });
});
