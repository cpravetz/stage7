import type { CSSProperties } from 'react';
import type { Tool } from '../hooks/useTools';

const headerButtonStyle: CSSProperties = {
  background: 'transparent',
  border: 'none',
  color: 'inherit',
  fontSize: 'inherit',
  fontWeight: 'inherit',
  textTransform: 'inherit',
  letterSpacing: 'inherit',
  padding: 0,
  cursor: 'pointer',
};

interface SortableHeaderProps {
  label: string;
  field: string;
  sortField: string;
  sortDirection: 'asc' | 'desc';
  onSortFieldChange: (field: string) => void;
  onSortDirectionChange: (direction: 'asc' | 'desc') => void;
}

function SortableHeader({ label, field, sortField, sortDirection, onSortFieldChange, onSortDirectionChange }: SortableHeaderProps) {
  const handleClick = () => {
    if (sortField === field) {
      onSortDirectionChange(sortDirection === 'asc' ? 'desc' : 'asc');
    } else {
      onSortFieldChange(field);
      onSortDirectionChange('asc');
    }
  };
  const indicator = sortField === field ? (sortDirection === 'asc' ? ' ↑' : ' ↓') : '';
  return (
    <button type="button" onClick={handleClick} style={headerButtonStyle}>
      {label}
      {indicator}
    </button>
  );
}

interface ToolListTableProps {
  tools: Tool[];
  sortField: string;
  onSortFieldChange: (field: string) => void;
  sortDirection: 'asc' | 'desc';
  onSortDirectionChange: (direction: 'asc' | 'desc') => void;
  onEditTool: (tool: Tool) => void;
  onExecuteTool: (tool: Tool) => void;
  onDeleteTool: (tool: Tool) => void;
  onViewCredentials: (tool: Tool) => void;
}

function ToolRow({ tool, onEditTool, onExecuteTool, onDeleteTool, onViewCredentials }: ToolListTableProps & { tool: Tool }) {
  return (
    <tr>
      <td>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <span style={{ fontWeight: 600 }}>{tool.name}</span>
          {tool.isSkill && (
            <span className="badge" style={{ background: '#6366f1', color: '#fff' }}>
              skill
            </span>
          )}
        </div>
      </td>
      <td>
        <span className="badge">{tool.type}</span>
      </td>
      <td>
        {tool.description ? tool.description : <span className="muted">(no description)</span>}
      </td>
      <td>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <button type="button" className="secondary small" onClick={() => onExecuteTool(tool)} aria-label={`Execute ${tool.name}`}>
            Execute
          </button>
          <button type="button" className="secondary small" onClick={() => onEditTool(tool)} aria-label={`Edit ${tool.name}`}>
            Edit
          </button>
          <button type="button" className="secondary small" onClick={() => onViewCredentials(tool)} aria-label={`View credentials for ${tool.name}`}>
            Credentials
          </button>
          <button type="button" className="danger small" onClick={() => onDeleteTool(tool)} aria-label={`Delete ${tool.name}`}>
            Delete
          </button>
        </div>
      </td>
    </tr>
  );
}

export function ToolListTable(props: ToolListTableProps) {
  return (
    <div className="table-container" style={{ maxHeight: '60vh', overflowY: 'auto' }}>
      <table className="data-table">
        <thead>
          <tr>
            <th><SortableHeader label="Name" field="name" {...props} /></th>
            <th><SortableHeader label="Type" field="type" {...props} /></th>
            <th><SortableHeader label="Description" field="description" {...props} /></th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          {props.tools.map((tool) => (
            <ToolRow key={tool.id} tool={tool} {...props} />
          ))}
        </tbody>
      </table>
    </div>
  );
}
