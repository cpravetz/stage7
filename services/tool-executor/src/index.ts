import express from 'express';
import toolRoutes from './routes/tools';
import workflowRoutes from './routes/workflows';
import workspaceRoutes from './routes/workspaces';
import watchRoutes from './routes/watches';
import triggerRoutes from './routes/triggers';
import eventRoutes from './routes/events';
import approvalRoutes from './routes/approvals';
import chatRoutes from './routes/chat';
import mcpServerRoutes from './routes/mcpServers';
import mcpDiscoveryRoutes from './routes/mcpDiscovery';
import skillStoreRoutes from './routes/skill-store';
import harnessRoutes from './routes/harness';
import skillCompilationRoutes from './routes/skill-compilation';
import batchExecutionRoutes from './routes/batch-execution';
import { Tool } from './types';
import { toolRegistry, toolStore, triggerScheduler } from './utils/sharedInstance';
import {
  careerWorkflow,
  songwritingWorkflow,
  ctoWorkflow,
  healthcareWorkflow,
  hrWorkflow,
  educationWorkflow,
  marketingWorkflow,
  productWorkflow,
  contentWorkflow,
  restaurantWorkflow,
  salesWorkflow,
  supportWorkflow,
  sportsWorkflow,
  eventWorkflow,
  executiveWorkflow,
  financeWorkflow,
  hotelWorkflow,
  investmentWorkflow,
  legalWorkflow,
  scriptwritingWorkflow,
  analyticsWorkflow,
} from './data/skills';
import { AssistantWorkflow } from './adk/workflow-common';
import logger from './utils/logger';
import { healthRouter, requestId } from '@stage7/shared';
import { toolExecutorErrorMiddleware } from './utils/errorMiddleware';
import { runUserRootMigration } from './utils/userRootMigration';
import { PluginGenerator } from './services/PluginGenerator';
import { buildDefaultTools } from './defaultTools';
import { checkPersistenceRoot } from './utils/persistenceRoot';

process.on('unhandledRejection', (reason, promise) => {
  logger.error({ reason: String(reason) }, 'Unhandled Rejection');
});
process.on('uncaughtException', (error) => {
  logger.error({ error: error.message, stack: error.stack }, 'Uncaught Exception');
});

const app: express.Application = express();
app.use(requestId());
app.use(express.json({ limit: '10mb' }));

// The default registration set is composed in ./defaultTools — the single
// source of truth the catalog/runtime parity test also reads.
const allDefaults = buildDefaultTools();

// A tool is exposed as a user-facing Skill when it has a user trigger, unless it
// is explicitly marked isSkill:false or it is a lower-order tool that wrappers
// delegate to via __execute_tool (and should not surface their own UX).
//
// Previously only canonicalIds (6 assistants: cto, healthcare, restaurant,
// career, career-extended, hr) were promoted to isSkill:true, which hid every
// Skill from the other 15 assistants entirely. The canonical set was also the
// wrong signal: it was an artifact of which assistants exported a
// canonicalSkills array, not a property of the tool itself.
const lowerOrderIds = new Set<string>();
for (const tool of allDefaults) {
  const lower = (tool.manifest?.lowerOrderTools as string[] | undefined) || [];
  for (const id of lower) if (id) lowerOrderIds.add(id);
}

for (const tool of allDefaults) {
  if (tool.isSkill === undefined) {
    const hasUserTrigger = (tool.triggers || []).some((trigger) => trigger.kind === 'user');
    tool.isSkill = hasUserTrigger && !lowerOrderIds.has(tool.id);
  }
  if (!toolRegistry.get(tool.id)) {
    // registerDefault: built-ins are never written to the runtime ToolStore.
    toolRegistry.registerDefault(tool);
  }
}
logger.info({ count: toolRegistry.list().length }, 'Registered default tools');

// Re-register tools that were created at runtime (POST /tools,
// POST /plugins/generate, ToolDiscovery) and persisted by ToolStore.
// Built-in defaults always win: a persisted copy whose id collides with a
// default is skipped, so a stale snapshot can never shadow a real tool.
{
  let restored = 0;
  let skipped = 0;
  let persisted: Tool[] = [];
  try {
    persisted = toolStore.loadAll();
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'Failed to load persisted tool store');
  }
  for (const tool of persisted) {
    if (toolRegistry.get(tool.id)) {
      skipped++;
      continue;
    }
    try {
      toolRegistry.registerOrReplace(tool);
      restored++;
    } catch (err) {
      logger.warn({ toolId: tool.id, err: err instanceof Error ? err.message : String(err) }, 'Skipped persisted tool that failed to register');
    }
  }
  logger.info({ restored, skipped, total: persisted.length }, 'Hydrated persisted tools from store');
}

// Adopt plugins that were deployed to disk (PluginGenerator.deploy) so code
// tools survive a restart. Same skip-if-already-registered rule: each plugin
// directory is loaded in its own try/catch so one bad directory cannot stop boot.
{
  let adopted = 0;
  let skippedPlugins = 0;
  let deployed: Array<{ id: string; name: string; deployPath: string; language: string }> = [];
  try {
    deployed = PluginGenerator.listDeployed();
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'Failed to list deployed plugins');
  }
  for (const plugin of deployed) {
    if (toolRegistry.get(plugin.id)) {
      skippedPlugins++;
      // Already registered (e.g. hydrated from the tool store) but the plugin
      // directory is still ours to manage, so undeploying removes its files.
      toolRegistry.markDeployedPlugin(plugin.id);
      continue;
    }
    try {
      const tool = PluginGenerator.loadDeployed(plugin.id);
      if (!tool) continue;
      toolRegistry.registerOrReplace(tool);
      toolRegistry.markDeployedPlugin(plugin.id);
      adopted++;
    } catch (err) {
      logger.warn({ pluginId: plugin.id, err: err instanceof Error ? err.message : String(err) }, 'Failed to adopt deployed plugin');
    }
  }
  logger.info({ adopted, skipped: skippedPlugins, total: deployed.length }, 'Adopted deployed plugins');
}

app.use('/api/tool-executor', healthRouter({
  service: 'tool-executor',
  check: {
    fields: () => {
      const skillScheduleCount = triggerScheduler.list().schedules.length;
      const missionScheduleCount = triggerScheduler.listMissionSchedules().schedules.length;
      return {
        tools: toolRegistry.list().length,
        scheduler: {
          running: triggerScheduler.isRunning(),
          schedules: skillScheduleCount + missionScheduleCount,
          skillSchedules: skillScheduleCount,
          missionSchedules: missionScheduleCount,
        },
      };
    },
  },
}));

app.get('/api/tool-executor/tools', (_req, res) => {
  res.json({ tools: toolRegistry.list().filter((t) => t.isSkill !== true) });
});

// Skills are the user-facing tools (isSkill === true). They are intentionally
// excluded from /tools so the global Tools page only lists general tools, but the
// assistant workspace needs their manifests (triggers, input/config schemas) to
// render launch controls and route "Please configure" to the right settings
// section. Expose them under their own endpoint.
app.get('/api/tool-executor/skills', (_req, res) => {
  res.json({ skills: toolRegistry.list().filter((t) => t.isSkill === true) });
});

// Assistant-specific skills endpoint for Haux AUX Situation view.
// Returns the skills bound to a specific assistant (e.g., career, songwriter).
const assistantWorkflows: AssistantWorkflow[] = [
  careerWorkflow,
  songwritingWorkflow,
  ctoWorkflow,
  healthcareWorkflow,
  hrWorkflow,
  educationWorkflow,
  marketingWorkflow,
  productWorkflow,
  contentWorkflow,
  restaurantWorkflow,
  salesWorkflow,
  supportWorkflow,
  sportsWorkflow,
  eventWorkflow,
  executiveWorkflow,
  financeWorkflow,
  hotelWorkflow,
  investmentWorkflow,
  legalWorkflow,
  scriptwritingWorkflow,
  analyticsWorkflow,
];

// Map engagement assistant IDs (from eng-auto-artifact-<id>) to workflow assistant names
const engagementToWorkflowAssistant: Record<string, string> = {
  career: 'Career',
  songwriter: 'Songwriting',
  cto: 'CTO',
  healthcare: 'Healthcare',
  hr: 'HR',
  education: 'Education',
  marketing: 'Marketing',
  product: 'Product',
  content: 'Content',
  restaurant: 'Restaurant',
  sales: 'Sales',
  support: 'Support',
  sports: 'Sports',
  event: 'Event',
  executive: 'Executive',
  finance: 'Finance',
  hotel: 'Hotel',
  investment: 'Investment',
  legal: 'Legal',
  scriptwriting: 'Scriptwriting',
  analytics: 'Analytics',
};

function findAssistantWorkflow(assistantId: string): AssistantWorkflow | undefined {
  const workflowAssistantName = engagementToWorkflowAssistant[assistantId.toLowerCase()] || assistantId;
  return assistantWorkflows.find((w) => w.assistant.toLowerCase() === workflowAssistantName.toLowerCase());
}

app.get('/api/tool-executor/assistants/:assistantId/skills', (req, res) => {
  const workflow = findAssistantWorkflow(req.params.assistantId);
  if (!workflow) {
    return res.status(404).json({ error: `Assistant not found: ${req.params.assistantId}` });
  }
  res.json({ skills: workflow.skills });
});

app.use('/api/tool-executor', toolRoutes);
app.use('/api/tool-executor', batchExecutionRoutes);
app.use('/api/tool-executor', mcpServerRoutes);
app.use('/api/tool-executor', mcpDiscoveryRoutes);
app.use('/api/tool-executor/workflows', workflowRoutes);
app.use('/api/tool-executor/workspaces', workspaceRoutes);
app.use('/api/tool-executor/watches', watchRoutes);
app.use('/api/tool-executor/triggers', triggerRoutes);
app.use('/api/tool-executor/events', eventRoutes);
app.use('/api/tool-executor', approvalRoutes);
app.use('/api/tool-executor', chatRoutes);

// Skill persistence. Mounted at the root because the runtime in spawned
// skill processes addresses it as /api/skill-store, not under the
// tool-executor prefix. A second mount under the tool-executor prefix keeps
// the same router reachable through the gateway's /api/tool-executor proxy —
// the path frontend panels use (OD-27 D2: the Overview panel reads the
// user-scoped event-stage record through it). One router, two addresses;
// the owner-scoping lives in the router, not the mount.
app.use('/api/skill-store', skillStoreRoutes);
app.use('/api/tool-executor/skill-store', skillStoreRoutes);

// Harness² — the propose–probe–compose loop.
app.use('/api/tool-executor', harnessRoutes);
app.use('/api/v1', skillCompilationRoutes);

app.use(toolExecutorErrorMiddleware);

const PORT = process.env.PORT || 3500;

if (require.main === module) {
  // Fail fast before listening: skills write through this root, and a root
  // that cannot be created or written means every store save silently
  // succeeds while persisting nothing. The check resolves the same root the
  // executors inject per run and proves it with a probe file.
  try {
    checkPersistenceRoot();
  } catch (err) {
    logger.error(
      { err: err instanceof Error ? err.message : String(err) },
      'Assistant persistence root check failed; refusing to start tool-executor',
    );
    process.exit(1);
  }

  app.listen(PORT, () => {
    logger.info({ port: PORT, tools: toolRegistry.list().length }, 'Tool Executor service listening');
  });

  // One-time claim of ownerless store files into per-user roots (OD-25 D2,
  // Decision 2). Non-blocking: boot and the trigger scheduler never wait on
  // it, and a per-file conflict aborts that file's claim, not the boot. A
  // second boot finds nothing in the scanned locations — idempotent by design.
  void runUserRootMigration().catch((err) =>
    logger.error({ err: err instanceof Error ? err.message : String(err) }, 'User-root migration failed at boot'),
  );

  // Load persisted adaptations before the first tick, so a "run this every
  // Monday" created yesterday is honoured on the first interval rather than the
  // first restart after this one.
  void triggerScheduler
    .refresh()
    .then(() => {
      triggerScheduler.start();
      const { schedules, issues } = triggerScheduler.list();
      const missionSchedules = triggerScheduler.listMissionSchedules();
      logger.info(
        {
          schedules: schedules.length + missionSchedules.schedules.length,
          skillSchedules: schedules.length,
          missionSchedules: missionSchedules.schedules.length,
          issues: issues.length + missionSchedules.issues.length,
        },
        'Trigger scheduler ready',
      );
    })
    .catch((err) => {
      // A scheduler that fails to load its records must not take the service
      // down; the blueprints it can read from the registry still work.
      logger.error(
        { err: err instanceof Error ? err.message : String(err) },
        'Trigger scheduler failed to start; schedule triggers are inactive',
      );
    });
}

export {
  careerSkills,
  productSkills,
  contentSkills,
  legalSkills,
  salesSkills,
  educationSkills,
  hrSkills,
  executiveSkills,
  ctoSkills,
  hotelSkills,
  sportsSkills,
  eventSkills,
  marketingSkills,
  supportSkills,
  analyticsSkills,
  financeSkills,
  healthcareSkills,
  restaurantSkills,
  investmentSkills,
  songwritingSkills,
  scriptwritingSkills,
} from './data/skills';
export {
  ctoCanonicalSkills,
  healthcareCanonicalSkills,
  restaurantCanonicalSkills,
  careerCanonicalSkills,
  hrCanonicalSkills,
} from './data/skills';
export {
  careerCanonicalExtendedSkills,
  careerCanonicalInternalTools,
} from './adk/career-canonical-extended';
export default app;
