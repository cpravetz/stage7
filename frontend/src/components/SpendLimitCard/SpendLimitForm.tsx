import type { Dispatch, SetStateAction } from 'react';
import { formatUsage, type SpendPeriod, type SpendUsage, type UserSpendLimit } from '../../utils/spendLimits';
import { PERIOD_LABELS } from './helpers';

interface SpendLimitUsageProps {
  savedLimit: UserSpendLimit | null;
  usage: SpendUsage | null;
}

export function SpendLimitUsage({ savedLimit, usage }: SpendLimitUsageProps) {
  if (savedLimit) {
    return usage ? (
      <p data-testid="spend-usage" style={{ color: '#94a3b8', fontSize: 13 }}>
        {formatUsage(usage.spent, savedLimit.limit, savedLimit.period)}
      </p>
    ) : null;
  }
  if (usage && usage.spent > 0) {
    return (
      <p data-testid="spend-usage" style={{ color: '#94a3b8', fontSize: 13 }}>
        Estimated usage this {usage.period}: ${usage.spent.toFixed(2)} (estimated)
      </p>
    );
  }
  return <p className="muted">No spending limit set. Model activity is uncapped.</p>;
}

interface SpendLimitErrorsProps {
  loadError: string | null;
  saveError: string | null;
}

export function SpendLimitErrors({ loadError, saveError }: SpendLimitErrorsProps) {
  return (
    <>
      {loadError && (
        <div className="error-banner" role="alert">
          {loadError} — retry by reloading the page.
        </div>
      )}
      {saveError && (
        <div className="error-banner" role="alert">{saveError}</div>
      )}
    </>
  );
}

interface SpendLimitFormProps {
  amount: string;
  setAmount: Dispatch<SetStateAction<string>>;
  period: SpendPeriod;
  setPeriod: Dispatch<SetStateAction<SpendPeriod>>;
  saving: boolean;
  savedLimit: UserSpendLimit | null;
  onSave: () => Promise<void>;
  onClear: () => Promise<void>;
}

export function SpendLimitForm(props: SpendLimitFormProps) {
  const { amount, setAmount, period, setPeriod, saving, savedLimit, onSave, onClear } = props;
  return (
    <form className="form" onSubmit={(e) => { e.preventDefault(); void onSave(); }}>
      <label style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 8 }}>
        <span style={{ fontSize: 12, color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
          Max Estimated Spend (USD)
        </span>
        <input
          type="number"
          min={0.01}
          step="any"
          placeholder="e.g. 25.00"
          aria-label="Max estimated spend (USD, estimated)"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
        />
      </label>
      <label style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 8 }}>
        <span style={{ fontSize: 12, color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
          Period
        </span>
        <select
          aria-label="Spending limit period"
          value={period}
          onChange={(e) => {
            if ((PERIOD_LABELS as Record<string, string>)[e.target.value]) {
              setPeriod(e.target.value as SpendPeriod);
            }
          }}
        >
          {(Object.keys(PERIOD_LABELS) as SpendPeriod[]).map((p) => (
            <option key={p} value={p}>{PERIOD_LABELS[p]}</option>
          ))}
        </select>
      </label>
      <div style={{ marginTop: 12, display: 'flex', gap: 8 }}>
        <button type="submit" disabled={saving}>
          {saving ? 'Saving...' : 'Save Limit'}
        </button>
        {savedLimit && (
          <button type="button" disabled={saving} onClick={() => { void onClear(); }}>
            Clear Limit
          </button>
        )}
      </div>
    </form>
  );
}
