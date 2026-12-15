import { fetchJSON, postJSON, putJSON, deleteResource } from '../../../utils/api';
import type { Tool } from './useTools';

export async function loadTools(): Promise<Tool[]> {
  const data = await fetchJSON<{ tools: Tool[] }>('/api/tool-executor/tools');
  return (data.tools || []).filter((t) => !t.isSkill);
}

export async function createToolRequest(tool: Partial<Tool>): Promise<Tool> {
  return postJSON<Tool>('/api/tool-executor/tools', tool);
}

export async function updateToolRequest(id: string, updates: Partial<Tool>): Promise<Tool> {
  return putJSON<Tool>(`/api/tool-executor/tools/${encodeURIComponent(id)}`, updates);
}

export async function deleteToolRequest(id: string): Promise<void> {
  await deleteResource(`/api/tool-executor/tools/${encodeURIComponent(id)}`);
}
