import { pointsOf, type IntelReport, type IntelSource, type IntelVersion } from '@/common/types/intelligence';
import { wallTime } from '../clock';
import { DAILY_PREFIX, SUBJECT_PREFIX } from './gate';

/** Mail bodies. Everything from outside is escaped; links are plain http(s) addresses. */
const escape = (text: string): string =>
  text.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
const link = (url: string, label: string): string =>
  /^https?:\/\//i.test(url)
    ? `<a href="${escape(url)}" style="color:#1a56b0;text-decoration:underline">${escape(label)}</a>`
    : escape(label);
const P = 'margin:0 0 10px;font-size:16px;line-height:1.65;color:#1f2328';
const SMALL = 'margin:0 0 6px;font-size:13px;line-height:1.55;color:#59636e';
const H = 'margin:18px 0 6px;font-size:14px;font-weight:700;color:#1f2328';
const page = (inner: string): string =>
  `<div style="margin:0 auto;max-width:640px;padding:16px;font-family:-apple-system,'Segoe UI','Microsoft YaHei',sans-serif">${inner}</div>`;

const list = (items: string[]): string =>
  `<ul style="margin:0 0 10px;padding-left:20px">${items.map((item) => `<li style="${P}">${item}</li>`).join('')}</ul>`;
/** A titled piece of the mail: a list when the text is one, a paragraph otherwise. */
function addSection(html: string[], text: string[], name: string, body: string | string[]): void {
  const points = typeof body === 'string' ? pointsOf(body) : body;
  if (!points.length) return;
  const several = points.length > 1;
  html.push(
    `<p style="${H}">${name}</p>${several ? list(points.map(escape)) : `<p style="${P}">${escape(points[0])}</p>`}`
  );
  text.push('', name, ...(several ? points.map((point) => '- ' + point) : points));
}

export const CATEGORY_NAMES: Record<string, string> = {
  ai: 'AI',
  tech: '科技开源',
  science: '科学医疗',
  dental: '牙科',
  economy: '经济金融',
  world: '国际局势',
  business: '商业',
  cyber: '网络安全',
};
const KIND = { new: '新事件', update: '新进展', correction: '更正' };
export const lateText = (minutes: number): string =>
  minutes < 60 ? `迟到 ${minutes} 分钟` : `迟到约 ${Math.round(minutes / 60)} 小时`;

export type FlashEvent = {
  category: string;
  symbols: string[];
  firstVisibleAt: string;
  version: IntelVersion;
  sources: IntelSource[];
  /** No mail about this event went out before: for the reader it is new, whatever its version. */
  firstMail: boolean;
};
type Rendered = { subject: string; html: string; text: string };

const oneLine = (text: string, limit: number): string => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > limit ? line.slice(0, limit - 1) + '…' : line;
};

export function flashMail(events: FlashEvent[], ref: string, timeZone: string): Rendered {
  const html: string[] = [];
  const text: string[] = [];
  for (const { category, symbols, version, sources, firstVisibleAt, firstMail } of events) {
    const used = new Map<number, number>();
    for (const fact of version.facts) for (const id of fact.sources) if (!used.has(id)) used.set(id, used.size + 1);
    const listed = sources
      .filter((source) => used.has(source.id))
      .toSorted((a, b) => used.get(a.id)! - used.get(b.id)!);
    const status = version.status === 'single' ? '单一来源' : '已核实';
    const tags = [
      KIND[firstMail ? 'new' : version.kind],
      CATEGORY_NAMES[category] ?? category,
      status,
      ...symbols,
      ...(version.delayedMinutes ? [lateText(version.delayedMinutes) + '（电脑离线或休眠后补收）'] : []),
    ];
    const marks = (ids: number[]): string => ids.map((id) => used.get(id)).join(',');
    html.push(
      `<h1 style="margin:22px 0 6px;font-size:21px;line-height:1.4;color:#1f2328">${escape(version.title)}</h1>`,
      `<p style="${SMALL}">${escape(tags.join(' · '))}</p>`,
      `<p style="${P}">${escape(version.summary)}</p>`
    );
    text.push(version.title, tags.join(' · '), '', version.summary);
    const section = (name: string, body: string | string[]): void => addSection(html, text, name, body);
    if (!firstMail) section('这次改了什么', version.whatChanged);
    html.push(
      `<p style="${H}">事实</p>` +
        list(
          version.facts.map(
            (fact) => `${escape(fact.text)} <span style="color:#59636e">[${marks(fact.sources)}]</span>`
          )
        )
    );
    text.push('', '事实', ...version.facts.map((fact) => `- ${fact.text} [${marks(fact.sources)}]`));
    section('分析', version.analysis);
    section('推演（还没发生）', version.projection);
    section('影响', version.impact);
    section('反证和不确定', version.counterEvidence);
    section('与你有关', version.relevance);
    section('接下来看什么', version.watch);
    html.push(`<p style="${H}">来源</p>`);
    text.push('', '来源');
    listed.forEach((source, index) => {
      const time = source.publishedAt ? wallTime(new Date(source.publishedAt), timeZone) : '未注明时间';
      html.push(
        `<p style="${SMALL}">[${index + 1}] ${link(source.url, source.publisher + '：' + source.title)}（${time}）<br>“${escape(oneLine(source.quote, 220))}”</p>`
      );
      text.push(`[${index + 1}] ${source.publisher}：${source.title}（${time}） ${source.url}`);
    });
    const seen = wallTime(new Date(firstVisibleAt), timeZone);
    html.push(`<p style="${SMALL}">首次收到 ${seen}</p>`);
    text.push(`首次收到 ${seen}`, '', '--------', '');
  }
  const first = oneLine(events[0].version.title, 60);
  const label = events.length === 1 && !events[0].firstMail ? KIND[events[0].version.kind] : '快讯';
  return {
    subject: `${SUBJECT_PREFIX} ${label}｜${first}${events.length > 1 ? ` 等 ${events.length} 件` : ''} #${ref}`,
    html: page(html.join('\n')),
    text: text.join('\n'),
  };
}

export function dailyMail(report: Omit<IntelReport, 'mail'>, ref: string, timeZone: string): Rendered {
  const html = [
    `<h1 style="margin:0 0 6px;font-size:22px;line-height:1.4;color:#1f2328">${escape(report.date)} 每日总结</h1>`,
    `<p style="${P}">${escape(report.headline)}</p>`,
  ];
  const text = [`${report.date} 每日总结`, '', report.headline];
  if (report.delayedMinutes) {
    html.push(`<p style="${SMALL}">${lateText(report.delayedMinutes)}：到点时电脑不在线，或采集程序没在运行。</p>`);
    text.push(lateText(report.delayedMinutes) + '：到点时电脑不在线，或采集程序没在运行。');
  }
  if (report.writtenBy === 'program') {
    html.push(`<p style="${SMALL}">模型当时不可用，本期由程序按重要程度整理，没有分析。</p>`);
    text.push('模型当时不可用，本期由程序按重要程度整理，没有分析。');
  }
  if (report.items.length) html.push(`<p style="${H}">最重要的 ${report.items.length} 件事</p>`);
  report.items.forEach((item, index) => {
    html.push(
      `<p style="${P}"><strong>${index + 1}. ${escape(item.title)}</strong><br>${escape(item.what)}${
        item.why ? `<br><span style="color:#59636e">为什么重要：${escape(item.why)}</span>` : ''
      }</p>`
    );
    text.push('', `${index + 1}. ${item.title}`, item.what, ...(item.why ? ['为什么重要：' + item.why] : []));
  });
  const section = (name: string, body: string | string[]): void => addSection(html, text, name, body);
  section('放在一起看', report.links);
  section('判断有什么变化', report.changes);
  section('与你有关', report.relevance);
  section('明天看什么', report.tomorrow);
  if (report.sources.length) {
    html.push(`<p style="${H}">原始出处</p>`);
    text.push('', '原始出处');
    for (const source of report.sources) {
      const time = source.publishedAt ? `（${wallTime(new Date(source.publishedAt), timeZone)}）` : '';
      html.push(`<p style="${SMALL}">${link(source.url, source.publisher + '：' + source.title)}${time}</p>`);
      text.push(`${source.publisher}：${source.title}${time} ${source.url}`);
    }
  }
  text.push('', '#' + ref);
  return { subject: `${DAILY_PREFIX} ${report.date} #${ref}`, html: page(html.join('\n')), text: text.join('\n') };
}
