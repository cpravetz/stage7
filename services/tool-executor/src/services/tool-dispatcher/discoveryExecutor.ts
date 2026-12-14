import logger from '../../utils/logger';
import type { ToolDiscovery } from '../ToolDiscovery';
import type { PluginGenerator } from '../PluginGenerator';
import type { Tool } from '../../types';

export interface DiscoveryExecutorOptions {
  tool: Tool;
  toolRegistry: Map<string, Tool> | null;
  discovery: ToolDiscovery;
}

export async function discoverAndRegisterTool(options: DiscoveryExecutorOptions): Promise<Record<string, unknown> | null> {
  const { tool, toolRegistry, discovery } = options;

  const discovered = await discovery.discoverAndRegister(tool.name + ' ' + tool.description, {
    register: (t: Tool) => {
      if (toolRegistry) {
        toolRegistry.set(t.id, t);
      }
    },
  });

  if (discovered) {
    logger.info({ toolId: discovered.id, source: (discovered.manifest as Record<string, unknown>)?.source }, 'External tool discovered');
    return {
      status: 'discovered',
      toolId: discovered.id,
      source: (discovered.manifest as Record<string, unknown>)?.source as string,
      packageName: (discovered.manifest as Record<string, unknown>)?.packageName as string,
      installCommand: (discovered.manifest as Record<string, unknown>)?.installCommand as string,
      message: `Discovered external tool: ${discovered.name}. Install it to use this capability.`,
      requiresInstallation: true,
    };
  }

  return null;
}

export async function generatePluginForTool(
  request: {
    description: string;
    requirements?: string[];
    context?: Record<string, unknown>;
  },
  generator: PluginGenerator,
): Promise<{ success: boolean; tool?: Tool; error?: string }> {
  return generator.generate(request);
}
