import { describe, expect, it } from 'vitest';
import {
  clampHoldMs,
  decodePng,
  parseAnswerOp,
  parseAskId,
  parseDisplaySession,
  parseSession,
  parseSettingsPatch,
  parseSubmit,
} from '@process/screenAsk/requests';

const PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const submit = {
  session: 's1',
  displayId: '1',
  imagePng: PNG,
  rect: { x: 10, y: 20, width: 30, height: 40 },
  mode: 'freehand',
  question: 'What is this?',
  agent: '__workbarn_auto__',
};

describe('screen ask request checks', () => {
  it('reads display and session, with an empty session only where allowed', () => {
    expect(parseDisplaySession({ displayId: '1', session: '' }, true)).toEqual({ displayId: '1', session: '' });
    expect(() => parseDisplaySession({ displayId: '1', session: '' }, false)).toThrow();
    expect(() => parseDisplaySession({ displayId: 1, session: 's' }, true)).toThrow();
    expect(() => parseDisplaySession({ session: 's' }, true)).toThrow();
    expect(parseSession({ session: 's' })).toBe('s');
    expect(() => parseSession({})).toThrow();
  });

  it('accepts a complete submit', () => {
    expect(parseSubmit(submit)).toEqual(submit);
    expect(parseSubmit({ ...submit, question: '' }).question).toBe('');
  });

  it('rejects a submit with a wrong image, rectangle, mode or agent', () => {
    expect(() => parseSubmit({ ...submit, imagePng: 'data:image/jpeg;base64,AAAA' })).toThrow();
    expect(() => parseSubmit({ ...submit, imagePng: 'data:image/png;base64,' })).toThrow();
    expect(() => parseSubmit({ ...submit, rect: { x: 0, y: 0, width: 0, height: 10 } })).toThrow();
    expect(() => parseSubmit({ ...submit, rect: { x: 'a', y: 0, width: 1, height: 1 } })).toThrow();
    expect(() => parseSubmit({ ...submit, rect: null })).toThrow();
    expect(() => parseSubmit({ ...submit, mode: 'circle' })).toThrow();
    expect(() => parseSubmit({ ...submit, agent: '' })).toThrow();
    expect(() => parseSubmit({ ...submit, question: 'x'.repeat(20_001) })).toThrow();
  });

  it('decodes PNG bytes and refuses other content', () => {
    expect(decodePng(PNG).subarray(1, 4).toString()).toBe('PNG');
    expect(() => decodePng('data:image/png;base64,' + Buffer.from('not a png').toString('base64'))).toThrow();
  });

  it('reads answer window ops', () => {
    expect(parseAskId({ askId: 'a' })).toBe('a');
    expect(parseAnswerOp({ askId: 'a', op: 'ready' })).toEqual({ askId: 'a', op: 'ready' });
    expect(parseAnswerOp({ askId: 'a', op: 'close' })).toEqual({ askId: 'a', op: 'close' });
    expect(parseAnswerOp({ askId: 'a', op: 'resize', width: 300, height: 120 })).toEqual({
      askId: 'a',
      op: 'resize',
      width: 300,
      height: 120,
    });
    expect(() => parseAnswerOp({ askId: 'a', op: 'resize', width: '300', height: 120 })).toThrow();
    expect(() => parseAnswerOp({ askId: 'a', op: 'move' })).toThrow();
    expect(() => parseAnswerOp({ op: 'ready' })).toThrow();
  });

  it('reads settings patches and keeps the hold time in range', () => {
    expect(parseSettingsPatch({})).toEqual({});
    expect(parseSettingsPatch({ enabled: false })).toEqual({ enabled: false });
    expect(parseSettingsPatch({ holdMs: 100 })).toEqual({ holdMs: 300 });
    expect(parseSettingsPatch({ holdMs: 9999, enabled: true })).toEqual({ holdMs: 3000, enabled: true });
    expect(() => parseSettingsPatch({ enabled: 'yes' })).toThrow();
    expect(() => parseSettingsPatch({ holdMs: 'long' })).toThrow();
    expect(clampHoldMs(1234.6)).toBe(1235);
  });
});
