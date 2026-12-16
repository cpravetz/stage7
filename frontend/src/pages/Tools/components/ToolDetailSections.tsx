import type { Tool } from '../hooks/useTools';
import { getToolCredentialSources } from '../hooks/useToolCredentials';

type CredentialSources = ReturnType<typeof getToolCredentialSources>;

export function stringifyJson(value: unknown): string {
  try {
    return JSON.stringify(value ?? {}, null, 2);
  } catch {
    return String(value ?? {});
  }
}

export function formatDate(value?: string): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

export function ToolDetailEmpty() {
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

export function JsonSection({ title, value }: { title: string; value: unknown }) {
  return (
    <div style={{ marginBottom: 12 }}>
      <h4 style={{ marginBottom: 8 }}>{title}</h4>
      <pre className="code-block" style={{ maxHeight: 200, overflow: 'auto' }}>
        {stringifyJson(value)}
      </pre>
    </div>
  );
}

interface ToolDetailMetaProps {
  tool: Tool;
  createdAt: string | null;
  updatedAt: string | null;
}

export function ToolDetailMeta({ tool, createdAt, updatedAt }: ToolDetailMetaProps) {
  return (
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
  );
}

interface ToolDetailCredentialsProps {
  credentialSources: CredentialSources;
}

export function ToolDetailCredentials({ credentialSources }: ToolDetailCredentialsProps) {
  return (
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
  );
}
