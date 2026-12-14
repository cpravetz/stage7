import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { SchemaFields, sfClearReferenceCache, sfRunLandedStoreWrites } from '../../../components/SchemaFields';
import OutputTemplate from '../../../components/OutputTemplate';
import { getInitialInputValues } from '../../../utils/workspaceHelpers';
import type { Tool } from '../hooks/useTools';
import { useToolExecution } from '../hooks/useToolExecution';
import type { ExecutionHistoryEntry } from '../hooks/useToolExecution';

export interface ToolExecutionPanelProps {
  tool: Tool | null;
  onClose: () => void;
}

const DEFAULT_SCHEMA: Record<string, unknown> = { type: 'object', properties: {} };

function stringifyJson(value: unknown): string {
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

export function ToolExecutionPanel({ tool, onClose }: ToolExecutionPanelProps) {
  const {
    executeTool,
    isExecuting,
    executionResult,
    executionError,
    executionHistory,
    clearExecution,
    clearHistory,
  } = useToolExecution();

  const [inputValues, setInputValues] = useState<Record<string, unknown>>(() =>
    getInitialInputValues(tool?.inputSchema),
  );

  const toolId = tool?.id;
  const inputSchema = tool?.inputSchema;

  useEffect(() => {
    setInputValues(getInitialInputValues(inputSchema));
    clearExecution();
  }, [toolId, inputSchema, clearExecution]);

  if (!tool) {
    return null;
  }

  const schema = (tool.inputSchema || DEFAULT_SCHEMA) as Record<string, unknown>;
  const properties = schema.properties as Record<string, unknown> | undefined;
  const hasInputs = Boolean(properties && Object.keys(properties).length > 0);
  const history = executionHistory.filter((entry) => !entry.toolId || entry.toolId === tool.id);
  const resultValue = executionResult ? executionResult.output ?? executionResult : null;

  const handleExecute = async (e: FormEvent) => {
    e.preventDefault();
    if (isExecuting) return;
    const result = await executeTool(tool.id, inputValues);
    const output = result?.output as { storeWrites?: unknown } | undefined;
    if (sfRunLandedStoreWrites(output?.storeWrites)) {
      sfClearReferenceCache();
    }
  };

  const handleClose = () => {
    if (isExecuting) {
      clearExecution();
    }
    onClose();
  };

  return (
    <div className="card" role="dialog" aria-label={`Execute ${tool.name}`}>
      <div className="panel-header" style={{ marginBottom: 8, justifyContent: 'space-between' }}>
        <h3 style={{ margin: 0 }}>
          Execute {tool.name}{' '}
          <span className={`badge badge-${tool.type}`}>{tool.type}</span>
          {tool.isSkill && (
            <span className="badge" style={{ background: '#6366f1', color: '#fff', marginLeft: 6 }}>
              skill
            </span>
          )}
        </h3>
        <button
          type="button"
          onClick={handleClose}
          aria-label="Close execution panel"
          style={{ background: 'transparent', border: 'none', color: '#94a3b8', fontSize: 18, cursor: 'pointer', padding: '2px 6px' }}
        >
          ×
        </button>
      </div>

      {tool.description && (
        <p className="muted" style={{ marginBottom: 12 }}>
          {tool.description}
        </p>
      )}

      <form className="form" onSubmit={handleExecute}>
        {hasInputs ? (
          <SchemaFields
            schema={schema}
            values={inputValues}
            onChange={(key, value) => {
              setInputValues((prev) => ({ ...prev, [key]: value }));
            }}
          />
        ) : (
          <p className="muted" style={{ marginBottom: 12 }}>
            No inputs required.
          </p>
        )}

        <div className="actions" style={{ marginTop: 12, display: 'flex', gap: 8 }}>
          <button type="submit" disabled={isExecuting}>
            {isExecuting ? 'Executing…' : 'Execute'}
          </button>
          <button type="button" className="secondary" onClick={handleClose}>
            Close
          </button>
        </div>
      </form>

      {executionError && (
        <div className="error-banner" role="alert" style={{ marginTop: 12 }}>
          {executionError}
        </div>
      )}

      {executionResult && (
        <div className="card-inner" style={{ marginTop: 12 }}>
          <h4 style={{ marginTop: 0 }}>Result</h4>
          <OutputTemplate
            outputSchema={tool.outputSchema as unknown as Record<string, unknown> | undefined}
            result={resultValue}
          />
          <details style={{ marginTop: 8 }}>
            <summary className="muted" style={{ cursor: 'pointer', fontSize: 12 }}>
              Raw result
            </summary>
            <pre className="code-block" style={{ maxHeight: 240, overflow: 'auto' }}>
              {stringifyJson(resultValue)}
            </pre>
          </details>
        </div>
      )}

      <div style={{ marginTop: 16 }}>
        <div className="panel-header" style={{ marginBottom: 8, justifyContent: 'space-between' }}>
          <h4 style={{ margin: 0 }}>Execution History</h4>
          {history.length > 0 && (
            <button type="button" className="secondary small" onClick={() => clearHistory?.()}>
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
    </div>
  );
}

export default ToolExecutionPanel;
