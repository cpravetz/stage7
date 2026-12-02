import path from 'path';
import { httpRequest, interServiceTimeoutMs } from '@stage7/shared';
import { ToolRegistry } from '../services/ToolRegistry';
import { ToolStore } from '../services/ToolStore';
import { ToolExecutor } from '../services/ToolExecutor';
import { AssistantWorkspaceManager } from '../services/AssistantWorkspaceManager';
import { PluginGenerator } from '../services/PluginGenerator';
import { mcpToolExecutive } from '../services/MCPToolExecutive';
import { setToolRegistry } from '../services/ToolIntegrator';
import { TriggerScheduler } from '../services/TriggerScheduler';
import { createTriggerRecordStore } from '../services/TriggerRecordStore';
import { createEventLog } from '../services/EventLog';
import { HarnessEditService } from '../services/HarnessEditService';
import { ToolManifestLoader } from '../services/ToolManifestLoader';
import logger from '../utils/logger';
import { allWorkflows } from '../data/skills';
import type { MissionScheduleDispatch } from '../services/TriggerScheduler';

export const toolStore = new ToolStore();
export const toolRegistry = new ToolRegistry(toolStore);
export const workspaceManager = new AssistantWorkspaceManager();
export const eventLog = createEventLog();
export const executor = new ToolExecutor(toolRegistry.getMap(), workspaceManager, eventLog);
export const pluginGenerator = new PluginGenerator();

/** The Harness² inner loop. Opt-in per assistant and per tenant. */
export const harnessEditService = new HarnessEditService({ registry: toolRegistry });

pluginGenerator.setRegistry(toolRegistry);
mcpToolExecutive.setRegistry(toolRegistry);
setToolRegistry(toolRegistry);

/**
 * Load native tool manifests from colocated tool folders and register them as
 * built-in defaults. Each tool folder contains its own manifest.json; native
 * tools bind in-process to tool-executor executor classes, so no code file or
 * TypeScript build step is required to add one.
 */
export const toolManifestLoader = new ToolManifestLoader([
  path.resolve(__dirname, '../../../../tools'),
]);
const loadedTools = toolManifestLoader.loadAll();
for (const { tool } of loadedTools) {
  toolRegistry.registerDefault(tool);
}
logger.info({ count: loadedTools.length }, 'Native tool manifests loaded');

// file_ops was deduped into file_storage (same executor, same contract).
// Prompts and skills still reference the retired id, so the registry resolves it.
if (toolRegistry.get('file_storage')) {
  toolRegistry.registerAlias('file_ops', 'file_storage');
}

const TEMPORAL_HTTP_URL = process.env.TEMPORAL_HTTP_URL || 'http://temporal:4100';

/**
 * One schedule manager serves Skill triggers and mission jobs. Skill runs use
 * the local registry/executor; mission runs dispatch to the existing Stage7
 * Temporal HTTP service. The registry is re-read each tick so new Skills are
 * scheduled without a second scheduler or container.
 */
export const triggerScheduler = new TriggerScheduler({
  getTools: () => toolRegistry.list(),
  getWorkflows: () => allWorkflows,
  execute: (tool, input, opts) => executor.executeOrRequestCredentials(tool, input, undefined, opts),
  // One queue, shared with the gate that writes it (§7.3): a card the user can see
  // must be the record the approve endpoint resolves.
  approvals: executor.pendingApprovals,
  runMission: async (scheduled: MissionScheduleDispatch) => {
    const response = await httpRequest(`${TEMPORAL_HTTP_URL}/api/temporal/missions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      timeoutMs: interServiceTimeoutMs(),
      body: JSON.stringify({
        missionId: scheduled.missionId,
        tenantId: scheduled.tenantId,
        assistantId: scheduled.assistantId,
        prompt: scheduled.prompt,
        contextChunks: scheduled.contextChunks,
        metadata: {
          ...scheduled.metadata,
          scheduled: true,
          scheduleId: scheduled.scheduleId,
          scheduledFor: scheduled.scheduledFor,
        },
      }),
    });
    if (!response.ok) {
      throw new Error(`Temporal service rejected scheduled mission (${response.status})`);
    }
    const result = await response.json() as { workflowId?: unknown };
    if (typeof result.workflowId !== 'string') {
      throw new Error('Temporal service returned no workflowId for scheduled mission');
    }
    return { workflowId: result.workflowId };
  },
  store: createTriggerRecordStore(),
});