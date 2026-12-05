import { describe, expect, it } from 'vitest';
import { chatHtml, textToHtml } from '@/process/services/workbarn/updates/chats/chatHtml';

const bubble = (mine: boolean, sender: string, at: string, html: string) => ({ mine, sender, at, html });
const count = (html: string, part: string): number => html.split(part).length - 1;

describe('chat transcript layout', () => {
  it('groups a run of messages from one sender under one avatar, name and time', () => {
    const html = chatHtml(
      [
        bubble(false, 'Ann', '2026-11-03T10:00:00.000Z', 'one'),
        bubble(false, 'Ann', '2026-11-03T10:01:00.000Z', 'two'),
        bubble(false, 'Bob', '2026-11-03T10:02:00.000Z', 'three'),
        bubble(true, 'Me', '2026-11-03T10:03:00.000Z', 'four'),
      ],
      { mineColor: '#d9fdd3', showNames: true }
    );
    expect(count(html, 'class="who"')).toBe(2);
    expect(count(html, 'class="avatar"')).toBe(2);
    expect(count(html, 'class="avatar blank"')).toBe(1);
    expect(count(html, 'class="time"')).toBe(3);
    expect(count(html, 'class="day"')).toBe(1);
    expect(html).toContain('class="msg me start"');
    expect(html.indexOf('one')).toBeLessThan(html.indexOf('four'));
  });

  it('starts a new run after a pause or on a new day, and hides names when asked', () => {
    const html = chatHtml(
      [
        bubble(false, 'Ann', '2026-11-03T10:00:00.000Z', 'a'),
        bubble(false, 'Ann', '2026-11-03T10:30:00.000Z', 'b'),
        bubble(false, 'Ann', '2026-11-05T10:30:00.000Z', 'c'),
      ],
      { mineColor: '#fff', showNames: false }
    );
    expect(count(html, 'class="avatar"')).toBe(3);
    expect(count(html, 'class="day"')).toBe(2);
    expect(html).not.toContain('class="who"');
  });

  it('escapes text, keeps line breaks and makes web links clickable', () => {
    expect(textToHtml('hi <b>\nsee https://zoom.us/j/1?pwd=x&y=2.')).toBe(
      'hi &lt;b&gt;<br>see <a href="https://zoom.us/j/1?pwd=x&amp;y=2">https://zoom.us/j/1?pwd=x&amp;y=2</a>.'
    );
    expect(textToHtml('javascript:alert(1)')).not.toContain('<a');
  });
});
