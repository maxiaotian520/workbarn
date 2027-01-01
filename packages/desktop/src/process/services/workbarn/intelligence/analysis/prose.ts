import { textOf } from './model';

const WORDS: Record<string, number> = {
  thousand: 1e3,
  million: 1e6,
  mn: 1e6,
  m: 1e6,
  billion: 1e9,
  bn: 1e9,
  trillion: 1e12,
  tn: 1e12,
};
const SIGNS: Record<string, string> = {
  $: '美元',
  us$: '美元',
  a$: '澳元',
  c$: '加元',
  hk$: '港元',
  nz$: '新西兰元',
  '€': '欧元',
  '£': '英镑',
};
const AMOUNT =
  /(US\$|A\$|C\$|HK\$|NZ\$|\$|€|£)?\s?(\d[\d,]*(?:\.\d+)?)(?:\s?([-–~至到])\s?(\d[\d,]*(?:\.\d+)?))?\s?(thousand|million|billion|trillion|mn|bn|tn|m(?=\s?[美欧日加澳英港]元|\s?英镑))\b\s?/gi;

const units = (value: number): [number, string] =>
  value >= 1e12 ? [1e12, '万亿'] : value >= 1e8 ? [1e8, '亿'] : value >= 1e4 ? [1e4, '万'] : [1, ''];
const plain = (value: number): string => String(Number(value.toPrecision(12)));

/** "757 million 美元" and "$1.2bn" as 7.57亿美元 and 12亿美元: models slip by a power of ten here, a program does not. */
export function amounts(text: string): string {
  return text.replace(
    AMOUNT,
    (
      _match,
      sign: string | undefined,
      from: string,
      dash: string | undefined,
      to: string | undefined,
      word: string
    ) => {
      const scale = WORDS[word.toLowerCase()];
      const first = Number(from.replaceAll(',', '')) * scale;
      const last = to === undefined ? undefined : Number(to.replaceAll(',', '')) * scale;
      const [unit, name] = units(first || last || 0);
      return (
        plain(first / unit) +
        (last === undefined ? '' : dash + plain(last / unit)) +
        name +
        (sign ? SIGNS[sign.toLowerCase()] : '')
      );
    }
  );
}

/** Text written by a model for the reader, in one line. */
export const proseOf = (value: unknown, limit: number): string => amounts(textOf(value, limit));
/** The same for a longer text: its lines stay apart. */
export const linesOf = (value: unknown, limit: number): string =>
  typeof value === 'string'
    ? value
        .split('\n')
        .map((line) => proseOf(line, limit))
        .filter(Boolean)
        .join('\n')
        .slice(0, limit)
    : '';

export const WRITING =
  'Amounts: copy the number and the English word exactly as the source has them and put the currency after it (757 million 美元, 1.2 billion 欧元); never turn million, billion or trillion into 万 or 亿, the program does that. ' +
  'People: keep the spelling of the source (Alexandr Wang), unless the source itself writes Chinese characters or it is a head of state or someone as well known (特朗普, 马斯克); never guess a Chinese name.';
