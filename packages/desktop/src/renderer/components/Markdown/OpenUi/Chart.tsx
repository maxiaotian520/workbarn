/**
 * @license
 * Copyright 2026 The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import styles from './OpenUi.module.css';

export type ChartSeries = { name: string; values: number[] };

type ChartProps = {
  kind: 'bar' | 'line';
  labels: string[];
  series: ChartSeries[];
  title?: string;
};

/** Series colours: theme tokens, then Arco palette colours that follow light and dark themes. */
const COLORS = [
  'var(--primary)',
  'var(--success)',
  'var(--warning)',
  'var(--danger)',
  'rgb(var(--purple-6))',
  'rgb(var(--cyan-6))',
];

const WIDTH = 600;
const HEIGHT = 240;
const PAD = { left: 48, right: 12, top: 12, bottom: 36 };

/** A round upper bound and step for the value axis (1, 2 or 5 times a power of ten). */
export function niceScale(min: number, max: number): { low: number; high: number; step: number } {
  const low = Math.min(0, min);
  const high = Math.max(0, max);
  const span = high - low || 1;
  const rough = span / 4;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 5, 10].map((m) => m * power).find((s) => s >= rough) ?? 10 * power;
  return { low: Math.floor(low / step) * step, high: Math.ceil(high / step) * step || step, step };
}

const format = (value: number): string =>
  Math.abs(value) >= 1000 ? value.toLocaleString(undefined, { maximumFractionDigits: 0 }) : String(+value.toFixed(2));

/** A small bar or line chart drawn as SVG; the values are shown as tooltips. */
const Chart: React.FC<ChartProps> = ({ kind, labels, series, title }) => {
  const clean = series
    .filter((s) => s && Array.isArray(s.values))
    .map((s) => ({ name: String(s.name ?? ''), values: s.values.map((v) => (Number.isFinite(v) ? v : 0)) }));
  const all = clean.flatMap((s) => s.values);
  if (!labels.length || !all.length) return null;
  const { low, high, step } = niceScale(Math.min(...all), Math.max(...all));
  const plotW = WIDTH - PAD.left - PAD.right;
  const plotH = HEIGHT - PAD.top - PAD.bottom;
  const y = (v: number): number => PAD.top + plotH - ((v - low) / (high - low)) * plotH;
  const band = plotW / labels.length;
  const ticks: number[] = [];
  for (let v = low; v <= high + step / 2; v += step) ticks.push(v);
  const labelEvery = Math.max(1, Math.ceil(labels.length / 12));

  return (
    <figure className={styles.chart}>
      {title && <figcaption className={styles.chartTitle}>{title}</figcaption>}
      <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} role='img' aria-label={title || kind} className={styles.chartSvg}>
        {ticks.map((v) => (
          <g key={v}>
            <line x1={PAD.left} x2={WIDTH - PAD.right} y1={y(v)} y2={y(v)} className={styles.chartGrid} />
            <text x={PAD.left - 6} y={y(v) + 4} textAnchor='end' className={styles.chartAxis}>
              {format(v)}
            </text>
          </g>
        ))}
        {labels.map((label, i) =>
          i % labelEvery === 0 ? (
            <text
              key={i}
              x={PAD.left + band * (i + 0.5)}
              y={HEIGHT - 14}
              textAnchor='middle'
              className={styles.chartAxis}
            >
              {label.length > 10 ? label.slice(0, 9) + '…' : label}
            </text>
          ) : null
        )}
        {kind === 'bar'
          ? clean.map((s, si) => {
              const barW = (band * 0.7) / clean.length;
              return s.values.slice(0, labels.length).map((v, i) => {
                const x = PAD.left + band * i + band * 0.15 + barW * si;
                const top = Math.min(y(v), y(0));
                return (
                  <rect
                    key={`${si}-${i}`}
                    x={x}
                    y={top}
                    width={Math.max(1, barW - 2)}
                    height={Math.max(1, Math.abs(y(v) - y(0)))}
                    rx={2}
                    style={{ fill: COLORS[si % COLORS.length] }}
                  >
                    <title>{`${s.name} · ${labels[i]}: ${format(v)}`}</title>
                  </rect>
                );
              });
            })
          : clean.map((s, si) => {
              const points = s.values.slice(0, labels.length).map((v, i) => [PAD.left + band * (i + 0.5), y(v)]);
              const color = COLORS[si % COLORS.length];
              return (
                <g key={si}>
                  <polyline
                    points={points.map((p) => p.join(',')).join(' ')}
                    className={styles.chartLine}
                    style={{ stroke: color }}
                  />
                  {points.map(([px, py], i) => (
                    <circle key={i} cx={px} cy={py} r={3} style={{ fill: color }}>
                      <title>{`${s.name} · ${labels[i]}: ${format(s.values[i])}`}</title>
                    </circle>
                  ))}
                </g>
              );
            })}
      </svg>
      {clean.length > 1 && (
        <div className={styles.legend}>
          {clean.map((s, si) => (
            <span key={si} className={styles.legendItem}>
              <span className={styles.legendSwatch} style={{ background: COLORS[si % COLORS.length] }} />
              {s.name}
            </span>
          ))}
        </div>
      )}
    </figure>
  );
};

export default Chart;
