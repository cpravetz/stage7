import { useEffect, useState } from 'react';
import type { SpendPeriod, SpendUsage, UserSpendLimit } from '../../utils/spendLimits';
import { clearPersistedSpendLimit, loadSpendLimit, persistSpendLimit } from './spendLimitApi';

export function useSpendLimit() {
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [savedLimit, setSavedLimit] = useState<UserSpendLimit | null>(null);
  const [usage, setUsage] = useState<SpendUsage | null>(null);
  const [amount, setAmount] = useState('');
  const [period, setPeriod] = useState<SpendPeriod>('month');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  useEffect(() => {
    const token = { cancelled: false };
    void loadSpendLimit(token, { setLoading, setLoadError, setSavedLimit, setUsage, setAmount, setPeriod });
    return () => { token.cancelled = true; };
  }, []);
  const setters = { setSaving, setSaveError, setSavedLimit };
  const saveLimit = () => persistSpendLimit({ amount, period, savedLimit, ...setters });
  const clearLimit = () => clearPersistedSpendLimit({ savedLimit, ...setters });
  return {
    loading, loadError, savedLimit, usage, amount, setAmount, period, setPeriod,
    saving, saveError, saveLimit, clearLimit,
  };
}
