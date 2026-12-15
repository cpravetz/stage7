import { useFeedStore } from '../../../stores/feedStore';
import { BrainLogEntry } from '../utils/brainHelpers';
import { getStatusBadgeClass, getStatusLabel, paginateLogs, formatDuration } from '../utils/brainHelpers';
import { PAGE_SIZE } from '../utils/brainHelpers';
import type { Dispatch, SetStateAction } from 'react';

export interface ActivityLogPanelProps {
  combinedLogs: BrainLogEntry[];
  serviceLogsLoading: boolean;
  onRefresh: () => void;
  page: number;
  setPage: Dispatch<SetStateAction<number>>;
  onRowClick: (entry: BrainLogEntry) => void;
}

export const ActivityLogPanel = ({
  combinedLogs,
  serviceLogsLoading,
  onRefresh,
  page,
  setPage,
  onRowClick,
}: ActivityLogPanelProps) => {
  const { errorCount, completionCount, cacheHitCount } = (() => {
    const errorCount = combinedLogs.filter((l) => l.type === 'error' && l.error).length;
    const completionCount = combinedLogs.filter((l) => l.type === 'completion').length;
    const cacheHitCount = combinedLogs.filter((l) => l.type === 'cache_hit').length;
    return { errorCount, completionCount, cacheHitCount };
  })();

  const { pagedLogs, totalPages } = paginateLogs(combinedLogs, page, PAGE_SIZE);
  const connected = useFeedStore.getState().connected;

  return (
    <div className="card" style={{ marginTop: '1.5rem' }}>
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          marginBottom: '12px',
        }}
      >
        <h3 style={{ margin: 0 }}>
          Activity Log
          <span className="muted" style={{ fontSize: '13px', marginLeft: '8px' }}>
            ({completionCount} completed, {cacheHitCount} cached, {errorCount} errors)
          </span>
        </h3>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <span
            className={`connection-status ${connected ? 'online' : 'offline'}`}
            style={{ fontSize: '12px' }}
          >
            {connected ? 'Live' : 'Offline'}
          </span>
          <button className="secondary" onClick={onRefresh} disabled={serviceLogsLoading}>
            {serviceLogsLoading ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </div>
      <p className="muted" style={{ fontSize: '12px', marginBottom: '12px' }}>
        Real-time errors arrive over the WebSocket feed. Service logs are fetched
        periodically as a historical record.
      </p>
      {combinedLogs.length === 0 ? (
        <div className="empty-state">No activity logged yet.</div>
      ) : (
        <>
          <div className="table-container">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Status</th>
                  <th>Provider</th>
                  <th>Model</th>
                  <th>Mission</th>
                  <th>Duration</th>
                  <th>Tokens</th>
                  <th>Error / Preview</th>
                </tr>
              </thead>
              <tbody>
                {pagedLogs.map((l, i) => (
                  <tr key={`${l.timestamp}-${i}`} onClick={() => onRowClick(l)} style={{ cursor: 'pointer' }}>
                    <td style={{ fontSize: '12px' }}>
                      {new Date(l.timestamp).toLocaleTimeString()}
                    </td>
                    <td>
                      <span
                        className={`badge ${getStatusBadgeClass(l.type)}`}
                      >
                        {getStatusLabel(l.type)}
                      </span>
                    </td>
                    <td style={{ fontSize: '12px' }}>{l.provider || '—'}</td>
                    <td style={{ fontSize: '12px' }}>{l.model || '—'}</td>
                    <td style={{ fontSize: '12px' }}>{l.missionId || (l.type === 'error' ? '—' : '')}</td>
                    <td style={{ fontSize: '12px' }}>{formatDuration(l.durationMs)}</td>
                    <td style={{ fontSize: '12px' }}>{l.tokensUsed || '—'}</td>
                    <td style={{ fontSize: '12px' }}>
                      {l.error ? (
                        <span style={{ color: '#ef4444' }}>{l.error}</span>
                      ) : (
                        <span className="muted">
                          {l.promptPreview ? l.promptPreview.slice(0, 80) : '—'}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div style={{ display: 'flex', justifyContent: 'center', gap: '8px', marginTop: '12px' }}>
            <button className="secondary" disabled={page === 0} onClick={() => setPage((p: number) => Math.max(0, p - 1))}>
              Prev
            </button>
            <span style={{ fontSize: '12px', alignSelf: 'center' }}>
              Page {page + 1} of {totalPages}
            </span>
            <button
              className="secondary"
              disabled={page >= totalPages - 1}
              onClick={() => setPage((p: number) => Math.min(totalPages - 1, p + 1))}
            >
              Next
            </button>
          </div>
        </>
      )}
    </div>
  );
};
