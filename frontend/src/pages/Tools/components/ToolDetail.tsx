import type { Tool } from '../hooks/useTools';
import { getToolCredentialSources } from '../hooks/useToolCredentials';

export interface ToolDetailProps {
  tool: Tool | null;
  onEdit: () => void;
  onExecute: () => void;
  onDelete: () => void;
  onViewCredentials: () => void;
}

function stringifyJson(value: unknown): string {
  try {
    return JSON.stringify(value ?? {}, null, 2);
  } catch {
    return String(value ?? {});
  }
}

function formatDate(value?: string): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function JsonSection({ title, value }: { title: string; value: unknown }) {
  return (
    <div style={{ marginBottom: 12 }}>
      <h4 style={{ marginBottom: 8 }}>{title}</h4>
      <pre className="code-block" style={{ maxHeight: 200, overflow: 'auto' }}>
        {stringifyJson(value)}
      </pre>
    </div>
  );
}

export function ToolDetail({ tool, onEdit, onExecute, onDelete, onViewCredentials }: ToolDetailProps) {
  if (!tool) {
    return (
      <div className="card">
        <div className="empty-state">
          <div style={{ marginBottom: 10 }}>No tool selected</div>
          <p className="muted" style={{ margin: 0 }}>
            Select a tool to view its details.
          </p>
        </div>
      </div>
    );
  }

  const credentialSources = getToolCredentialSources(tool);
  const createdAt = formatDate(tool.createdAt);
  const updatedAt = formatDate(tool.updatedAt);

  return (
    <div className="card">
      <div className="panel-header" style={{ marginBottom: 8, justifyContent: 'space-between' }}>
        <h3 style={{ margin: 0 }}>
          {tool.name}{' '}
          <span className={`badge badge-${tool.type}`}>{tool.type}</span>
          {tool.isSkill && (
            <span className="badge" style={{ background: '#6366f1', color: '#fff', marginLeft: 6 }}>
              skill
            </span>
          )}
        </h3>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="secondary small"
            onClick={onExecute}
            aria-label={`Execute ${tool.name}`}
          >
            Execute
          </button>
          <button
            type="button"
            className="secondary small"
            onClick={onEdit}
            aria-label={`Edit ${tool.name}`}
          >
            Edit
          </button>
          <button
            type="button"
            className="secondary small"
            onClick={onViewCredentials}
            aria-label={`View credentials for ${tool.name}`}
          >
            View Credentials
          </button>
          <button
            type="button"
            className="danger small"
            onClick={onDelete}
            aria-label={`Delete ${tool.name}`}
          >
            Delete
          </button>
        </div>
      </div>

      <p className="muted" style={{ marginBottom: 8 }}>
        {tool.description || '(no description)'}
      </p>

      <div style={{ display: 'flex', gap: 16, fontSize: 12, color: '#94a3b8', marginBottom: 12, flexWrap: 'wrap' }}>
        <span>
          ID: <span className="mono">{tool.id}</span>
        </span>
        {createdAt && <span>Created {createdAt}</span>}
        {updatedAt && <span>Updated {updatedAt}</span>}
        <span>
          Type: <span className="mono">{tool.type}</span>
        </span>
      </div>

      <JsonSection title="Manifest" value={tool.manifest ?? {}} />
      <JsonSection title="Input Schema" value={tool.inputSchema ?? {}} />
      <JsonSection title="Config Schema" value={tool.configSchema ?? tool.manifest?.configSchema ?? {}} />
      <JsonSection title="Output Schema" value={tool.outputSchema ?? {}} />

      <div style={{ marginTop: 12 }}>
        <h4 style={{ marginBottom: 8 }}>Credentials</h4>
        {credentialSources.length > 0 ? (
          <>
            <p className="muted" style={{ marginBottom: 8 }}>
              Runtime credentials (not tool inputs). The tool executor resolves these values at
              runtime; they are not exposed to the Agent or entered in the tool input form.
            </p>
            <ul style={{ margin: 0, paddingLeft: 20 }}>
              {credentialSources.map((credential) => (
                <li key={credential.key}>
                  {credential.label}: {credential.source}
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p className="muted" style={{ marginBottom: 8 }}>
            No credentials are configured for this tool.
          </p>
        )}
        <p className="muted" style={{ marginBottom: 0 }}>
          Credential management is available from the View Credentials action above.
        </p>
      </div>
    </div>
  );
}

export default ToolDetail;
