import { CircuitBreaker } from '../hooks/useBrainData';
import { getCircuitBreakerBadgeClass, getCircuitBreakerLabel } from '../utils/brainHelpers';

export interface ProviderFailuresPanelProps {
  circuitBreakers: CircuitBreaker[];
  providerCallCounts: Record<string, { total: number; failures: number }>;
}

export const ProviderFailuresPanel = ({
  circuitBreakers,
  providerCallCounts,
}: ProviderFailuresPanelProps) => {
  return (
    <div className="card">
      <h3 style={{ marginTop: '16px' }}>Provider Failures</h3>
      <p className="muted" style={{ fontSize: '12px', marginBottom: '12px' }}>
        Provider-level fatal errors (401/403/auth/quota). A breaker trips only on
        configuration or quota errors and resets on any successful call.
        This is separate from the attempt-error count in the Activity Log below.
      </p>
      {circuitBreakers.length > 0 ? (
        <table className="data-table">
          <thead>
            <tr>
              <th>Provider</th>
              <th>State</th>
              <th>Failures</th>
              <th>Failure Rate</th>
            </tr>
          </thead>
          <tbody>
            {circuitBreakers.map((cb) => {
              const stats = providerCallCounts[cb.provider] || { total: 0, failures: 0 };
              const rate = stats.total > 0 ? (stats.failures / stats.total) * 100 : 0;
              return (
                <tr key={cb.provider}>
                  <td>{cb.provider}</td>
                  <td>
                    <span
                      className={`badge ${getCircuitBreakerBadgeClass(cb.state)}`}
                    >
                      {getCircuitBreakerLabel(cb.state)}
                    </span>
                  </td>
                  <td>{cb.failures}</td>
                  <td>{rate.toFixed(1)}%</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : (
        <p>No provider failure data.</p>
      )}
    </div>
  );
};
