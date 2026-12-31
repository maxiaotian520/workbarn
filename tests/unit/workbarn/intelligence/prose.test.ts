import { describe, expect, it } from 'vitest';
import { amounts } from '@process/services/workbarn/intelligence/analysis/prose';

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
