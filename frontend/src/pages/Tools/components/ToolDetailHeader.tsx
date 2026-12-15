import type { Tool } from '../hooks/useTools';

interface ToolDetailHeaderProps {
  tool: Tool;
  onEdit: () => void;
  onExecute: () => void;
  onDelete: () => void;
  onViewCredentials: () => void;
}

export function ToolDetailHeader({ tool, onEdit, onExecute, onDelete, onViewCredentials }: ToolDetailHeaderProps) {
  return (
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
        <button type="button" className="secondary small" onClick={onExecute} aria-label={`Execute ${tool.name}`}>
          Execute
        </button>
        <button type="button" className="secondary small" onClick={onEdit} aria-label={`Edit ${tool.name}`}>
          Edit
        </button>
        <button type="button" className="secondary small" onClick={onViewCredentials} aria-label={`View credentials for ${tool.name}`}>
          View Credentials
        </button>
        <button type="button" className="danger small" onClick={onDelete} aria-label={`Delete ${tool.name}`}>
          Delete
        </button>
      </div>
    </div>
  );
}
