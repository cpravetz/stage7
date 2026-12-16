import { useCallback, useEffect, useState } from 'react';
import type { Tool } from './useTools';
import { loadTools } from './useToolsRequests';
import { useToolMutations } from './useToolMutations';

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
      setTools(await loadTools());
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
  const mutations = useToolMutations(fetchTools);
  return { tools, isLoading, error, ...mutations, refetch: fetchTools };
}
