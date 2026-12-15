import type { CSSProperties, ReactNode } from 'react';
import type { Tool } from '../hooks/useTools';
import { ToolListTable } from './ToolListTable';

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

export function buildTypeOptions(tools: Tool[], typeFilter: string): Array<{ value: string; label: string }> {
  const typeOptions = [...BASE_TYPE_OPTIONS];
  for (const tool of tools) {
    if (tool.type && !typeOptions.some((option) => option.value === tool.type)) {
      typeOptions.push({ value: tool.type, label: tool.type });
    }
  }
  if (typeFilter && !typeOptions.some((option) => option.value === typeFilter)) {
    typeOptions.push({ value: typeFilter, label: typeFilter });
  }
  return typeOptions;
}

export function buildSortFieldOptions(sortField: string): Array<{ value: string; label: string }> {
  const sortFieldOptions = [...SORT_FIELD_OPTIONS];
  if (sortField && !sortFieldOptions.some((option) => option.value === sortField)) {
    sortFieldOptions.push({ value: sortField, label: sortField });
  }
  return sortFieldOptions;
}

export function ToolListHeader({ toolsCount }: { toolsCount: number }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
      <h3 style={{ margin: 0 }}>Registered Tools</h3>
      <span className="muted" style={{ fontSize: 12 }}>
        {toolsCount} {toolsCount === 1 ? 'tool' : 'tools'}
      </span>
    </div>
  );
}

interface FilterSelectProps {
  label: string;
  ariaLabel: string;
  value: string;
  onChange: (value: string) => void;
  children: ReactNode;
}

function FilterSelect({ label, ariaLabel, value, onChange, children }: FilterSelectProps) {
  return (
    <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
      <span className="muted">{label}</span>
      <select aria-label={ariaLabel} value={value} onChange={(e) => onChange(e.target.value)} style={selectStyle}>
        {children}
      </select>
    </label>
  );
}

interface ToolListFiltersProps {
  searchQuery: string;
  onSearchChange: (query: string) => void;
  typeFilter: string;
  onTypeFilterChange: (filter: string) => void;
  sortField: string;
  onSortFieldChange: (field: string) => void;
  sortDirection: 'asc' | 'desc';
  onSortDirectionChange: (direction: 'asc' | 'desc') => void;
  typeOptions: Array<{ value: string; label: string }>;
  sortFieldOptions: Array<{ value: string; label: string }>;
}

export function ToolListFilters(props: ToolListFiltersProps) {
  const { searchQuery, onSearchChange, typeFilter, onTypeFilterChange, sortField, onSortFieldChange, sortDirection, onSortDirectionChange, typeOptions, sortFieldOptions } = props;
  return (
    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 10 }}>
      <input
        type="text"
        placeholder="Search tools..."
        aria-label="Search tools"
        value={searchQuery}
        onChange={(e) => onSearchChange(e.target.value)}
        style={{ flex: 1, minWidth: 180, boxSizing: 'border-box' }}
      />
      <FilterSelect label="Type" ariaLabel="Filter by type" value={typeFilter} onChange={onTypeFilterChange}>
        {typeOptions.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </FilterSelect>
      <FilterSelect label="Sort by" ariaLabel="Sort by" value={sortField} onChange={onSortFieldChange}>
        {sortFieldOptions.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </FilterSelect>
      <FilterSelect label="Direction" ariaLabel="Sort direction" value={sortDirection} onChange={(value) => onSortDirectionChange(value as 'asc' | 'desc')}>
        <option value="asc">Ascending</option>
        <option value="desc">Descending</option>
      </FilterSelect>
    </div>
  );
}

interface ToolListBodyProps {
  tools: Tool[];
  isLoading: boolean;
  hasActiveFilters: boolean;
  onClearFilters: () => void;
  sortField: string;
  onSortFieldChange: (field: string) => void;
  sortDirection: 'asc' | 'desc';
  onSortDirectionChange: (direction: 'asc' | 'desc') => void;
  onEditTool: (tool: Tool) => void;
  onExecuteTool: (tool: Tool) => void;
  onDeleteTool: (tool: Tool) => void;
  onViewCredentials: (tool: Tool) => void;
}

export function ToolListBody(props: ToolListBodyProps) {
  if (props.isLoading) return <p className="loading">Loading tools…</p>;
  if (props.tools.length === 0) {
    return (
      <div className="empty-state">
        <div style={{ marginBottom: props.hasActiveFilters ? 10 : 0 }}>
          {props.hasActiveFilters ? 'No tools match your search or filters.' : 'No tools found'}
        </div>
        {props.hasActiveFilters && (
          <button type="button" className="secondary small" onClick={props.onClearFilters}>
            Clear filters
          </button>
        )}
      </div>
    );
  }
  return <ToolListTable {...props} />;
}
