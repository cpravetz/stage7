import type { Tool } from '../hooks/useTools';
import { useToolCredentials, getToolConfigFields } from '../hooks/useToolCredentials';
import { SchemaFields } from '../../../components/SchemaFields';

interface ToolCredentialManagerProps {
  tool: Tool | null;
  onClose: () => void;
}

export function ToolCredentialManager({ tool, onClose }: ToolCredentialManagerProps) {
  const { credentials, isLoading, error, success, isSaving, isDeleting, updateCredential, saveCredentials, deleteCredentials } =
    useToolCredentials(tool?.id ?? null, { enabled: !!tool });
  const { properties, required } = getToolConfigFields(tool);
  const schema = { type: 'object', properties, required };

  if (!tool) return null;

  return (
    <div className="tool-credential-manager">
      <div className="tool-credential-manager__header">
        <h3>Credentials: {tool.name}</h3>
        <button type="button" onClick={onClose}>Close</button>
      </div>
      {isLoading && <p>Loading credentials...</p>}
      {error && <p className="error">{error}</p>}
      {success && <p className="success">{success}</p>}
      <SchemaFields
        schema={schema}
        values={credentials}
        onChange={(key, value) => updateCredential(key, String(value ?? ''))}
        namePrefix="tool-credential"
      />
      <div className="tool-credential-manager__actions">
        <button type="button" disabled={isSaving} onClick={() => saveCredentials(credentials)}>
          {isSaving ? 'Saving...' : 'Save'}
        </button>
        <button type="button" disabled={isDeleting} onClick={() => deleteCredentials()}>
          {isDeleting ? 'Deleting...' : 'Delete All'}
        </button>
      </div>
    </div>
  );
}

export default ToolCredentialManager;
