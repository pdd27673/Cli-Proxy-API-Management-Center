import type { CollectorLane } from '@/types/collector';

export { formatClock, nowMs, formatWhen, formatAge } from '@/utils/when';

export const startOfLocalDay = (ms: number, daysBack = 0): number => {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - daysBack);
  return d.getTime();
};

export const familyLabel = (family: string): string => {
  const known: Record<string, string> = { claude: 'Claude', gpt: 'GPT', gemini: 'Gemini' };
  return known[family] ?? family;
};

/** Lanes whose every account is out. */
export const lanesAllOut = (families: CollectorLane[]) => families.filter((lane) => lane.allOut);

/** Link to the collector's own panel, next to the page's host. */
export const collectorPanelUrl = (): string => {
  if (typeof window === 'undefined') return 'http://127.0.0.1:8320/';
  return `http://${window.location.hostname || '127.0.0.1'}:8320/`;
};
