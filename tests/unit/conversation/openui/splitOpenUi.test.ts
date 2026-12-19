import { describe, expect, it } from 'vitest';
import { hasOpenUiBlock, splitOpenUi } from '@renderer/components/Markdown/OpenUi/splitOpenUi';

describe('splitOpenUi', () => {
  it('leaves a reply without a block as one Markdown part', () => {
    const text = 'Hello\n\n```ts\nconst a = 1;\n```';
    expect(hasOpenUiBlock(text)).toBe(false);
    expect(splitOpenUi(text)).toEqual([{ kind: 'markdown', text }]);
  });

  it('cuts a closed block out between Markdown parts', () => {
    const text = 'Before\n\n```openui-lang\nroot = Stack([t])\nt = Text("hi")\n```\n\nAfter';
    expect(splitOpenUi(text)).toEqual([
      { kind: 'markdown', text: 'Before\n' },
      { kind: 'openui', code: 'root = Stack([t])\nt = Text("hi")', closed: true },
      { kind: 'markdown', text: '\nAfter' },
    ]);
  });

  it('marks a block still being written as not closed', () => {
    const text = 'Here:\n```openui-lang\nroot = Stack([t])\nt = Text("h';
    const parts = splitOpenUi(text);
    expect(parts).toEqual([
      { kind: 'markdown', text: 'Here:' },
      { kind: 'openui', code: 'root = Stack([t])\nt = Text("h', closed: false },
    ]);
  });

  it('keeps an openui-lang fence that sits inside another code block as Markdown', () => {
    const text = '````markdown\n```openui-lang\nroot = Stack([])\n```\n````\nend';
    expect(splitOpenUi(text)).toEqual([{ kind: 'markdown', text }]);
  });

  it('accepts tilde fences and a longer closing fence', () => {
    const text = '~~~openui-lang\nroot = Stack([])\n~~~~\ntail';
    expect(splitOpenUi(text)).toEqual([
      { kind: 'openui', code: 'root = Stack([])', closed: true },
      { kind: 'markdown', text: 'tail' },
    ]);
  });

  it('draws two blocks of one reply separately', () => {
    const text = '```openui-lang\nroot = Stack([])\n```\nmiddle\n```openui-lang\nroot = Stack([])\n```';
    expect(splitOpenUi(text).map((part) => part.kind)).toEqual(['openui', 'markdown', 'openui']);
  });
});
