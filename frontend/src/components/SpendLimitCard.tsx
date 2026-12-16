import { SpendLimitErrors, SpendLimitForm, SpendLimitUsage } from './SpendLimitCard/SpendLimitForm';
import { useSpendLimit } from './SpendLimitCard/useSpendLimit';

export default function SpendLimitCard() {
  const data = useSpendLimit();
  return (
    <div className="card">
      <h3>LLM Spending Limit</h3>
      <p style={{ color: '#94a3b8', fontSize: 13 }}>
        Cap the estimated cost of model calls per period. Figures are estimates
        from token usage and per-model pricing. When the cap is reached, LLM
        activity pauses until the period rolls over.
      </p>
      <SpendLimitErrors loadError={data.loadError} saveError={data.saveError} />
      {data.loading ? (
        <p className="loading">Loading spending limit...</p>
      ) : (
        <>
          <SpendLimitUsage savedLimit={data.savedLimit} usage={data.usage} />
          <SpendLimitForm
            amount={data.amount}
            setAmount={data.setAmount}
            period={data.period}
            setPeriod={data.setPeriod}
            saving={data.saving}
            savedLimit={data.savedLimit}
            onSave={data.saveLimit}
            onClear={data.clearLimit}
          />
        </>
      )}
    </div>
  );
}
