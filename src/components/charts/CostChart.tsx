import type { CSSProperties } from 'react';
import type { CollectorTimeseries } from '@/types/collector';
import { formatUsd } from '@/utils/money';
import styles from './CostChart.module.scss';

const FAMILY_COLORS: Record<string, string> = {
  claude: 'var(--series-1)',
  gpt: 'var(--series-2)',
};
const colorFor = (family: string): string => FAMILY_COLORS[family] ?? 'var(--series-3)';

/** Aim for at most this many x-axis labels; more would collide on narrow screens. */
const MAX_LABELS = 8;

export interface CostChartProps {
  data: CollectorTimeseries;
  locale: string;
  /** Tooltip and axis text for a bucket start. */
  bucketLabel: (ts: number) => string;
  ariaLabel: (total: string) => string;
  emptyText: string;
  familyLabel: (family: string) => string;
  /** Print x-axis labels under the bars. */
  axisLabels?: boolean;
  /** Plot height in px. */
  height?: number;
}

/** Cost over time, stacked by family. Plain markup: no chart library, no animation. */
export function CostChart({
  data,
  locale,
  bucketLabel,
  ariaLabel,
  emptyText,
  familyLabel,
  axisLabels = false,
  height = 164,
}: CostChartProps) {
  const series = data.series.filter((s) => s.cost.some((c) => c !== null && c > 0));
  const totals = data.buckets.map((_, i) => series.reduce((sum, s) => sum + (s.cost[i] ?? 0), 0));
  const max = Math.max(...totals, 0);
  const grand = totals.reduce((a, b) => a + b, 0);
  const usd = (v: number) => formatUsd(v, locale);

  if (max <= 0) return <p className={styles.empty}>{emptyText}</p>;

  const labelEvery = Math.max(1, Math.ceil(data.buckets.length / MAX_LABELS));
  const plot = { '--chart-height': `${height}px` } as CSSProperties;

  return (
    <div>
      <div
        className={styles.chart}
        data-labels={axisLabels || undefined}
        style={plot}
        role="img"
        aria-label={ariaLabel(usd(grand))}
      >
        {[0, 0.5, 1].map((f) => (
          <div key={f} className={styles.gridline} style={{ bottom: `${f * 100}%` }}>
            <span>{usd(max * f)}</span>
          </div>
        ))}
        <div className={styles.bars}>
          {data.buckets.map((ts, i) => (
            <div key={ts} className={styles.bar} title={`${bucketLabel(ts)} · ${usd(totals[i])}`}>
              {series.map((s) => {
                const cost = s.cost[i] ?? 0;
                if (cost <= 0) return null;
                return (
                  <i
                    key={s.key}
                    style={{ height: `${(cost / max) * 100}%`, background: colorFor(s.key) }}
                  />
                );
              })}
              {axisLabels && i % labelEvery === 0 && (
                <span aria-hidden="true">{bucketLabel(ts)}</span>
              )}
            </div>
          ))}
        </div>
      </div>
      <ul className={styles.legend}>
        {series.map((s) => (
          <li key={s.key}>
            <i style={{ background: colorFor(s.key) }} />
            {familyLabel(s.key)}
            <b>{usd(s.cost.reduce<number>((a, c) => a + (c ?? 0), 0))}</b>
          </li>
        ))}
      </ul>
    </div>
  );
}
