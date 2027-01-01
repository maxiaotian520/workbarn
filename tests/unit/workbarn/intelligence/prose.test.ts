import { describe, expect, it } from 'vitest';
import { pointsOf } from '@/common/types/intelligence';
import { isVerified, type Evidence } from '@process/services/workbarn/intelligence/analysis/evidence';
import { amounts } from '@process/services/workbarn/intelligence/analysis/prose';

describe('points', () => {
  it('splits points that run together or stand on lines', () => {
    expect(pointsOf('- 一是关税。 - 二是稀土（见下）。\n- Third one.')).toEqual([
      '一是关税。',
      '二是稀土（见下）。',
      'Third one.',
    ]);
  });

  it('leaves running text, dashes and ranges alone', () => {
    expect(pointsOf('影响有限 - 至少短期如此。')).toEqual(['影响有限 - 至少短期如此。']);
    expect(pointsOf('- 涨幅 3 - 5 个点。')).toEqual(['涨幅 3 - 5 个点。']);
    expect(pointsOf(' ')).toEqual([]);
  });
});

describe('independent publishers', () => {
  const page = (url: string, text: string): Evidence => ({
    url,
    publisher: '',
    title: '',
    lang: 'en',
    official: false,
    publishedAt: null,
    text,
  });

  it('does not take an encyclopedia or a forum for a confirmation', () => {
    const paper = page('https://www.example-news.com/a', 'The law was signed on Wednesday in Washington.');
    expect(isVerified([paper, page('https://en.wikipedia.org/wiki/A', 'An act of Congress about cars.')])).toBe(false);
    expect(isVerified([paper, page('https://www.reddit.com/r/a', 'Did you all see this one today?')])).toBe(false);
    expect(isVerified([paper, page('https://www.other-paper.com/b', 'Lawmakers welcomed the new rule.')])).toBe(true);
  });
});

describe('amounts', () => {
  it.each([
    ['欠费757 million 美元', '欠费7.57亿美元'],
    ['$1.2bn 的订单', '12亿美元的订单'],
    ['市值 3.5 trillion 美元', '市值3.5万亿美元'],
    ['€50 million', '5000万欧元'],
    ['1.5 million 人', '150万人'],
    ['10-20 billion 日元', '100-200亿日元'],
    ['1,250 million', '12.5亿'],
    ['757m 美元欠款', '7.57亿美元欠款'],
    ['0.3 million', '30万'],
    ['17.47亿元不变，GPT-5 也不变，5 m 长', '17.47亿元不变，GPT-5 也不变，5 m 长'],
  ])('%s', (from, to) => expect(amounts(from)).toBe(to));
});
