import { useCallback, useEffect, useState } from 'react';
import { fetchJSON, postJSON, putJSON, deleteResource } from '../../../utils/api';

export type JsonSchema = {
  type?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  [key: string]: unknown;
};

export type Tool = {
  id: string;
  name: string;
  description: string;
  type: 'code' | 'openapi' | 'mcp' | 'native' | 'reasoning';
  manifest?: Record<string, unknown>;
  inputSchema?: JsonSchema;
  configSchema?: JsonSchema;
  outputSchema?: JsonSchema;
  isSkill?: boolean;
  createdAt?: string;
  updatedAt?: string;
  triggers?: unknown[];
};

export function useTools() {
  const [tools, setTools] = useState<Tool[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fetchTools = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      const data = await fetchJSON<{ tools: Tool[] }>('/api/tool-executor/tools');
      setTools((data.tools || []).filter((t) => !t.isSkill));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load tools');
      setTools([]);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchTools();
  }, [fetchTools]);

  const createTool = useCallback(async (tool: Partial<Tool>) => {
    const created = await postJSON<Tool>('/api/tool-executor/tools', tool);
    await fetchTools();
    return created;
  }, [fetchTools]);

  const updateTool = useCallback(async (id: string, updates: Partial<Tool>) => {
    const updated = await putJSON<Tool>(`/api/tool-executor/tools/${encodeURIComponent(id)}`, updates);
    await fetchTools();
    return updated;
  }, [fetchTools]);

  const deleteTool = useCallback(async (id: string) => {
    await deleteResource(`/api/tool-executor/tools/${encodeURIComponent(id)}`);
    await fetchTools();
  }, [fetchTools]);

  const registerTool = useCallback(async (tool: Partial<Tool>) => {
    const registered = await postJSON<Tool>('/api/tool-executor/tools', tool);
    await fetchTools();
    return registered;
  }, [fetchTools]);

  const unregisterTool = useCallback(async (id: string) => {
    await deleteResource(`/api/tool-executor/tools/${encodeURIComponent(id)}`);
    await fetchTools();
  }, [fetchTools]);

  return {
    tools,
    isLoading,
    error,
    createTool,
    updateTool,
    deleteTool,
    registerTool,
    unregisterTool,
    refetch: fetchTools,
  };
}
