import type { SpendPeriod, SpendUsage, UserSpendLimit } from '../../utils/spendLimits';

export interface SpendLimitsMe {
  limit: UserSpendLimit | null;
  usage: SpendUsage | null;
}

export const PERIOD_LABELS: Record<SpendPeriod, string> = {
  day: 'Day',
  week: 'Week',
  month: 'Month',
};

export function parseAmount(raw: string): number | undefined {
  const parsed = Number(raw);
  return raw.trim() !== '' && Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}
