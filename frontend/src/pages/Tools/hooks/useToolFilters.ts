import { useMemo, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import type { Tool } from './useTools';

export type ToolTypeFilter = 'all' | Tool['type'];
export type TypeFilter = ToolTypeFilter;

export type ToolSortField = 'name' | 'description' | 'type' | 'createdAt' | 'updatedAt';
export type SortField = ToolSortField;

export type ToolSortDirection = 'asc' | 'desc';
export type SortDirection = ToolSortDirection;

export type FilterableTool = {
  name: string;
  description?: string;
  type?: string;
  createdAt?: string;
  updatedAt?: string;
};

export type ToolFilterState = {
  searchQuery: string;
  typeFilter: ToolTypeFilter;
  sortField: ToolSortField;
  sortDirection: ToolSortDirection;
};

export type ToolFiltersState = ToolFilterState;
export type ToolFilters = ToolFilterState;
export type ToolFilterOptions = Partial<ToolFilterState>;

export type UseToolFiltersReturn<T extends FilterableTool> = ToolFilterState & {
  setSearchQuery: Dispatch<SetStateAction<string>>;
  setTypeFilter: Dispatch<SetStateAction<ToolTypeFilter>>;
  setSortField: Dispatch<SetStateAction<ToolSortField>>;
  setSortDirection: Dispatch<SetStateAction<ToolSortDirection>>;
  filteredAndSortedTools: T[];
};

export type UseToolFiltersResult<T extends FilterableTool> = UseToolFiltersReturn<T>;

export function filterAndSortTools<T extends FilterableTool>(
  tools: readonly T[],
  {
    searchQuery = '',
    typeFilter = 'all',
    sortField = 'name',
    sortDirection = 'asc',
  }: ToolFilterOptions = {},
): T[] {
  const q = searchQuery.toLowerCase().trim();
  const filtered = tools.filter((t) => {
    if (typeFilter !== 'all' && t.type !== typeFilter) return false;
    if (!q) return true;
    return (
      (t.name ?? '').toLowerCase().includes(q) ||
      t.description?.toLowerCase().includes(q) ||
      (t.type ?? '').toLowerCase().includes(q)
    );
  });

  const direction = sortDirection === 'desc' ? -1 : 1;
  return [...filtered].sort((a, b) => {
    const aValue = a[sortField] ?? '';
    const bValue = b[sortField] ?? '';
    if (sortField === 'createdAt' || sortField === 'updatedAt') {
      const aTime = Date.parse(aValue);
      const bTime = Date.parse(bValue);
      if (!Number.isNaN(aTime) && !Number.isNaN(bTime)) return direction * (aTime - bTime);
    }
    return direction * aValue.localeCompare(bValue);
  });
}

export const applyToolFilters = filterAndSortTools;

export function useToolFilters<T extends FilterableTool>(
  tools: readonly T[] = [],
): UseToolFiltersReturn<T> {
  const [searchQuery, setSearchQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<ToolTypeFilter>('all');
  const [sortField, setSortField] = useState<ToolSortField>('name');
  const [sortDirection, setSortDirection] = useState<ToolSortDirection>('asc');

  const filteredAndSortedTools = useMemo(
    () => filterAndSortTools(tools, { searchQuery, typeFilter, sortField, sortDirection }),
    [tools, searchQuery, typeFilter, sortField, sortDirection],
  );

  return {
    searchQuery,
    setSearchQuery,
    typeFilter,
    setTypeFilter,
    sortField,
    setSortField,
    sortDirection,
    setSortDirection,
    filteredAndSortedTools,
  };
}

export default useToolFilters;
