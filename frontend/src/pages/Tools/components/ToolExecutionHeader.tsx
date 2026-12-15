import type { Tool } from '../hooks/useTools';

interface ToolExecutionHeaderProps {
  tool: Tool;
  onClose: () => void;
}

export function ToolExecutionHeader({ tool, onClose }: ToolExecutionHeaderProps) {
  return (
    <>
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
          onClick={onClose}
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
    </>
  );
}
