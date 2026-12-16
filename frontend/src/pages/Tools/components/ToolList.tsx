import type { Tool } from '../hooks/useTools';
import { buildSortFieldOptions, buildTypeOptions, ToolListBody, ToolListFilters, ToolListHeader } from './ToolListSections';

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

export function ToolList(props: ToolListProps) {
  const typeOptions = buildTypeOptions(props.tools, props.typeFilter);
  const sortFieldOptions = buildSortFieldOptions(props.sortField);
  const hasActiveFilters = props.searchQuery.trim() !== '' || props.typeFilter !== 'all';
  const clearFilters = () => {
    props.onSearchChange('');
    props.onTypeFilterChange('all');
  };
  return (
    <div className="card">
      <ToolListHeader toolsCount={props.tools.length} />
      {props.error && <div className="error-banner">{props.error}</div>}
      <ToolListFilters searchQuery={props.searchQuery} onSearchChange={props.onSearchChange} typeFilter={props.typeFilter} onTypeFilterChange={props.onTypeFilterChange} sortField={props.sortField} onSortFieldChange={props.onSortFieldChange} sortDirection={props.sortDirection} onSortDirectionChange={props.onSortDirectionChange} typeOptions={typeOptions} sortFieldOptions={sortFieldOptions} />
      <ToolListBody tools={props.tools} isLoading={props.isLoading} hasActiveFilters={hasActiveFilters} onClearFilters={clearFilters} sortField={props.sortField} onSortFieldChange={props.onSortFieldChange} sortDirection={props.sortDirection} onSortDirectionChange={props.onSortDirectionChange} onEditTool={props.onEditTool} onExecuteTool={props.onExecuteTool} onDeleteTool={props.onDeleteTool} onViewCredentials={props.onViewCredentials} />
    </div>
  );
}

export default ToolList;
