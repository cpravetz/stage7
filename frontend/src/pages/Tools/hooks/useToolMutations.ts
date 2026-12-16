import { useCallback } from 'react';
import type { Tool } from './useTools';
import {
  createToolRequest,
  deleteToolRequest,
  updateToolRequest,
} from './useToolsRequests';

export function useToolMutations(fetchTools: () => Promise<void>) {
  const createTool = useCallback(async (tool: Partial<Tool>) => {
    const created = await createToolRequest(tool);
    await fetchTools();
    return created;
  }, [fetchTools]);
  const updateTool = useCallback(async (id: string, updates: Partial<Tool>) => {
    const updated = await updateToolRequest(id, updates);
    await fetchTools();
    return updated;
  }, [fetchTools]);
  const deleteTool = useCallback(async (id: string) => {
    await deleteToolRequest(id);
    await fetchTools();
  }, [fetchTools]);
  const registerTool = useCallback(async (tool: Partial<Tool>) => {
    const registered = await createToolRequest(tool);
    await fetchTools();
    return registered;
  }, [fetchTools]);
  const unregisterTool = useCallback(async (id: string) => {
    await deleteToolRequest(id);
    await fetchTools();
  }, [fetchTools]);
  return { createTool, updateTool, deleteTool, registerTool, unregisterTool };
}
