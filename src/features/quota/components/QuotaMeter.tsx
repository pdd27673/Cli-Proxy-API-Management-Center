/**
 * Quota meter: a thin track whose fill is coloured by the shared quota level (green / amber / red).
 * `percent === null` renders an empty track (unknown is never coloured). `index` is written to
 * `--meter-index` for the full-page skin's per-row entrance stagger; compact skins ignore it.
 */

import type { CSSProperties } from 'react';
import { quotaLevel } from '@/utils/attention';
import type { QuotaClassMap } from '../types';

export interface QuotaMeterProps {
  percent: number | null;
  classes: QuotaClassMap;
  index?: number;
}

export function QuotaMeter({ percent, classes, index }: QuotaMeterProps) {
  const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
  const normalized = percent === null ? null : clamp(percent, 0, 100);
  const widthPercent = Math.round((normalized ?? 0) * 100) / 100;
  const style: CSSProperties & { '--meter-index'?: number } = { width: `${widthPercent}%` };
  if (index !== undefined) {
    style['--meter-index'] = index;
  }

  return (
    <div className={classes.quotaBar} data-quota-level={quotaLevel(normalized)}>
      <div className={classes.quotaBarFill} style={style} />
    </div>
  );
}
