import type { ExecutionHistoryEntry } from '../hooks/useToolExecution';

export function stringifyJson(value: unknown): string {
  try {
    return JSON.stringify(value ?? {}, null, 2);
  } catch {
    return String(value ?? {});
  }
}

function formatDate(value?: string): string {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function historyEntryStatus(entry: ExecutionHistoryEntry): string {
  if (entry.error) return 'Failed';
  if (entry.result) return 'Completed';
  return 'Running…';
}

function ExecutionHistoryItem({ entry }: { entry: ExecutionHistoryEntry }) {
  const resultValue = entry.result ? entry.result.output ?? entry.result : null;
  return (
    <li
      style={{
        border: '1px solid #334155',
        borderRadius: 6,
        padding: 10,
        marginBottom: 8,
      }}
    >
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center', marginBottom: 8 }}>
        <strong>{historyEntryStatus(entry)}</strong>
        <span className="muted" style={{ fontSize: 12 }}>
          {formatDate(entry.startedAt)}
        </span>
        {typeof entry.durationMs === 'number' && (
          <span className="muted" style={{ fontSize: 12 }}>
            {entry.durationMs} ms
          </span>
        )}
      </div>
      <div style={{ marginBottom: entry.error || resultValue !== null ? 8 : 0 }}>
        <strong style={{ display: 'block', marginBottom: 4 }}>Input</strong>
        <pre className="code-block" style={{ maxHeight: 160, overflow: 'auto', margin: 0 }}>
          {stringifyJson(entry.input)}
        </pre>
      </div>
      {entry.error && <div className="error-banner">{entry.error}</div>}
      {resultValue !== null && (
        <div>
          <strong style={{ display: 'block', marginBottom: 4 }}>Result</strong>
          <pre className="code-block" style={{ maxHeight: 160, overflow: 'auto', margin: 0 }}>
            {stringifyJson(resultValue)}
          </pre>
        </div>
      )}
    </li>
  );
}

interface ToolExecutionHistoryProps {
  history: ExecutionHistoryEntry[];
  onClearHistory: () => void;
}

export function ToolExecutionHistory({ history, onClearHistory }: ToolExecutionHistoryProps) {
  return (
    <div style={{ marginTop: 16 }}>
      <div className="panel-header" style={{ marginBottom: 8, justifyContent: 'space-between' }}>
        <h4 style={{ margin: 0 }}>Execution History</h4>
        {history.length > 0 && (
          <button type="button" className="secondary small" onClick={() => onClearHistory()}>
            Clear History
          </button>
        )}
      </div>
      {history.length === 0 ? (
        <p className="muted" style={{ marginBottom: 0 }}>
          No executions yet.
        </p>
      ) : (
        <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
          {history.map((entry) => (
            <ExecutionHistoryItem key={entry.id} entry={entry} />
          ))}
        </ul>
      )}
    </div>
  );
}
