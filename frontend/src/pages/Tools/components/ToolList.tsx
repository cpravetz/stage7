import type { CSSProperties } from 'react';
import type { Tool } from '../hooks/useTools';

export interface ToolListProps {
  tools: Tool[];
  isLoading: boolean;
  error: string | null;
  searchQuery: string;
  onSearchChange: (query: string) => void;
  typeFilter: string;
  onTypeFilterChange: (filter: string) => void;
  sortField: string;
  onSortFieldChange: (field: string) => void;
  sortDirection: 'asc' | 'desc';
  onSortDirectionChange: (direction: 'asc' | 'desc') => void;
  onEditTool: (tool: Tool) => void;
  onExecuteTool: (tool: Tool) => void;
  onDeleteTool: (tool: Tool) => void;
  onViewCredentials: (tool: Tool) => void;
}

const BASE_TYPE_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'all', label: 'All types' },
  { value: 'code', label: 'Code' },
  { value: 'openapi', label: 'OpenAPI' },
  { value: 'mcp', label: 'MCP' },
  { value: 'native', label: 'Native' },
  { value: 'reasoning', label: 'Reasoning' },
];

const SORT_FIELD_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'name', label: 'Name' },
  { value: 'description', label: 'Description' },
  { value: 'type', label: 'Type' },
  { value: 'createdAt', label: 'Created' },
  { value: 'updatedAt', label: 'Updated' },
];

const selectStyle: CSSProperties = {
  background: '#0f172a',
  border: '1px solid #334155',
  borderRadius: 6,
  padding: '8px 10px',
  color: '#e2e8f0',
  fontSize: 14,
};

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

export function ToolList({
  tools,
  isLoading,
  error,
  searchQuery,
  onSearchChange,
  typeFilter,
  onTypeFilterChange,
  sortField,
  onSortFieldChange,
  sortDirection,
  onSortDirectionChange,
  onEditTool,
  onExecuteTool,
  onDeleteTool,
  onViewCredentials,
}: ToolListProps) {
  const typeOptions = [...BASE_TYPE_OPTIONS];
  for (const tool of tools) {
    if (tool.type && !typeOptions.some((option) => option.value === tool.type)) {
      typeOptions.push({ value: tool.type, label: tool.type });
    }
  }
  if (typeFilter && !typeOptions.some((option) => option.value === typeFilter)) {
    typeOptions.push({ value: typeFilter, label: typeFilter });
  }

  const sortFieldOptions = [...SORT_FIELD_OPTIONS];
  if (sortField && !sortFieldOptions.some((option) => option.value === sortField)) {
    sortFieldOptions.push({ value: sortField, label: sortField });
  }

  const hasActiveFilters = searchQuery.trim() !== '' || typeFilter !== 'all';

  const clearFilters = () => {
    onSearchChange('');
    onTypeFilterChange('all');
  };

  const handleSortHeaderClick = (field: string) => {
    if (sortField === field) {
      onSortDirectionChange(sortDirection === 'asc' ? 'desc' : 'asc');
    } else {
      onSortFieldChange(field);
      onSortDirectionChange('asc');
    }
  };

  const sortIndicator = (field: string) =>
    sortField === field ? (sortDirection === 'asc' ? ' ↑' : ' ↓') : '';

  const renderSortableHeader = (label: string, field: string) => (
    <button
      type="button"
      onClick={() => handleSortHeaderClick(field)}
      style={headerButtonStyle}
    >
      {label}
      {sortIndicator(field)}
    </button>
  );

  return (
    <div className="card">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
        <h3 style={{ margin: 0 }}>Registered Tools</h3>
        <span className="muted" style={{ fontSize: 12 }}>
          {tools.length} {tools.length === 1 ? 'tool' : 'tools'}
        </span>
      </div>

      {error && <div className="error-banner">{error}</div>}

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 10 }}>
        <input
          type="text"
          placeholder="Search tools..."
          aria-label="Search tools"
          value={searchQuery}
          onChange={(e) => onSearchChange(e.target.value)}
          style={{ flex: 1, minWidth: 180, boxSizing: 'border-box' }}
        />
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
          <span className="muted">Type</span>
          <select
            aria-label="Filter by type"
            value={typeFilter}
            onChange={(e) => onTypeFilterChange(e.target.value)}
            style={selectStyle}
          >
            {typeOptions.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
          <span className="muted">Sort by</span>
          <select
            aria-label="Sort by"
            value={sortField}
            onChange={(e) => onSortFieldChange(e.target.value)}
            style={selectStyle}
          >
            {sortFieldOptions.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
          <span className="muted">Direction</span>
          <select
            aria-label="Sort direction"
            value={sortDirection}
            onChange={(e) => onSortDirectionChange(e.target.value as 'asc' | 'desc')}
            style={selectStyle}
          >
            <option value="asc">Ascending</option>
            <option value="desc">Descending</option>
          </select>
        </label>
      </div>

      {isLoading ? (
        <p className="loading">Loading tools…</p>
      ) : tools.length === 0 ? (
        <div className="empty-state">
          <div style={{ marginBottom: hasActiveFilters ? 10 : 0 }}>
            {hasActiveFilters ? 'No tools match your search or filters.' : 'No tools found'}
          </div>
          {hasActiveFilters && (
            <button type="button" className="secondary small" onClick={clearFilters}>
              Clear filters
            </button>
          )}
        </div>
      ) : (
        <div className="table-container" style={{ maxHeight: '60vh', overflowY: 'auto' }}>
          <table className="data-table">
            <thead>
              <tr>
                <th>{renderSortableHeader('Name', 'name')}</th>
                <th>{renderSortableHeader('Type', 'type')}</th>
                <th>{renderSortableHeader('Description', 'description')}</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {tools.map((tool) => (
                <tr key={tool.id}>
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
                    {tool.description ? (
                      tool.description
                    ) : (
                      <span className="muted">(no description)</span>
                    )}
                  </td>
                  <td>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="secondary small"
                        onClick={() => onExecuteTool(tool)}
                        aria-label={`Execute ${tool.name}`}
                      >
                        Execute
                      </button>
                      <button
                        type="button"
                        className="secondary small"
                        onClick={() => onEditTool(tool)}
                        aria-label={`Edit ${tool.name}`}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="secondary small"
                        onClick={() => onViewCredentials(tool)}
                        aria-label={`View credentials for ${tool.name}`}
                      >
                        Credentials
                      </button>
                      <button
                        type="button"
                        className="danger small"
                        onClick={() => onDeleteTool(tool)}
                        aria-label={`Delete ${tool.name}`}
                      >
                        Delete
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export default ToolList;
