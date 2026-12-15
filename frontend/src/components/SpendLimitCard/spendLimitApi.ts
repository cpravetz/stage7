import { apiClient } from '../../services/apiClient';
import type { SpendPeriod, SpendUsage, UserSpendLimit } from '../../utils/spendLimits';
import { parseAmount, type SpendLimitsMe } from './helpers';

interface LoadSetters {
  setLoading: (value: boolean) => void;
  setLoadError: (value: string | null) => void;
  setSavedLimit: (value: UserSpendLimit | null) => void;
  setUsage: (value: SpendUsage | null) => void;
  setAmount: (value: string) => void;
  setPeriod: (value: SpendPeriod) => void;
}

export function loadSpendLimit(token: { cancelled: boolean }, setters: LoadSetters) {
  setters.setLoading(true);
  setters.setLoadError(null);
  return apiClient.get<SpendLimitsMe>('/api/brain/spend-limits/me')
    .then((res) => {
      if (token.cancelled) return;
      setters.setSavedLimit(res.limit);
      setters.setUsage(res.usage);
      if (res.limit) {
        setters.setAmount(String(res.limit.limit));
        setters.setPeriod(res.limit.period);
      }
    })
    .catch((err: unknown) => {
      if (!token.cancelled) setters.setLoadError(err instanceof Error ? err.message : 'Failed to load spending limit');
    })
    .finally(() => {
      if (!token.cancelled) setters.setLoading(false);
    });
}

interface SaveArgs {
  amount: string;
  period: SpendPeriod;
  savedLimit: UserSpendLimit | null;
  setSaving: (value: boolean) => void;
  setSaveError: (value: string | null) => void;
  setSavedLimit: (value: UserSpendLimit | null) => void;
}

export async function persistSpendLimit(args: SaveArgs) {
  const limit = parseAmount(args.amount);
  if (limit === undefined) {
    args.setSaveError('Enter a positive USD amount for the spending limit.');
    return;
  }
  const previous = args.savedLimit;
  args.setSaving(true);
  args.setSaveError(null);
  args.setSavedLimit({ limit, period: args.period });
  try {
    await apiClient.put<{ limit: UserSpendLimit }>('/api/brain/spend-limits/me', { limit, period: args.period });
  } catch (err) {
    args.setSavedLimit(previous);
    args.setSaveError(err instanceof Error ? err.message : 'Failed to save the spending limit');
  } finally {
    args.setSaving(false);
  }
}

interface ClearArgs {
  savedLimit: UserSpendLimit | null;
  setSaving: (value: boolean) => void;
  setSaveError: (value: string | null) => void;
  setSavedLimit: (value: UserSpendLimit | null) => void;
}

export async function clearPersistedSpendLimit(args: ClearArgs) {
  const previous = args.savedLimit;
  args.setSaving(true);
  args.setSaveError(null);
  args.setSavedLimit(null);
  try {
    await apiClient.delete('/api/brain/spend-limits/me');
  } catch (err) {
    args.setSavedLimit(previous);
    args.setSaveError(err instanceof Error ? err.message : 'Failed to clear the spending limit');
  } finally {
    args.setSaving(false);
  }
}
