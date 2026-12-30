// Agent declarations for the Haux backend contract.
// Each assistant in stage7's registry is declared as a Haux agent with a
// stable id, name, purpose, and the commands it supports.
// `run.start` and canonical-skill `capability.set` are declared; run.stop,
// run.pause and run.resume are rejected until stage7 implements them.

import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import logger from '../utils/logger';
import { buildCatalog } from '../adk/bootstrap';
import { getBlueprint, type AssistantId } from '../adk/catalog';
import { TEMPLATE_ASSISTANT_DIRNAME } from '../adk/validate';
import { settingsSchemaFor } from './assistant-settings';
import { actionFor, capabilityFor, type HauxAction, type HauxCapability } from './skill-contract';

export interface HauxAgentDeclaration {
  id: string;
  name: string;
  purpose: string;
  commands: string[];
  inputSchema?: unknown;
  settingsSchema?: unknown;
  secretFields?: string[];
  /** Canonical skill ids; Haux calls these tools. Lower-order tools stay internal. */
  tools?: string[];
  capabilities?: HauxCapability[];
  actions?: HauxAction[];
  reports: string[];
}

const skillTargets: Record<string, string> = {
  career: 'career-job-discovery-fit-ranking',
  songwriting: 'songwriter_genre_trend_evaluator',
};

const agentAliases: Record<string, string> = { songwriter: 'songwriting', scriptwriter: 'scriptwriting' };

export function canonicalAgentId(agentId: string): string {
  return agentAliases[agentId] ?? agentId;
}

export function skillTargetFor(assistantId: string): string | undefined {
  return skillTargets[assistantId];
}

export function discoverAssistants(baseDir: string): HauxAgentDeclaration[] {
  const out: HauxAgentDeclaration[] = [];
  let entries: string[];
  try { entries = readdirSync(baseDir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name); } catch { return out; }
  for (const dir of entries) {
    // The scaffolding folder is a template for new Assistants, not a live
    // Assistant — it must never be declared to Haux as an agent.
    if (dir === TEMPLATE_ASSISTANT_DIRNAME) continue;
    try {
      const raw = readFileSync(join(baseDir, dir, 'assistant.json'), 'utf8');
      const m = JSON.parse(raw) as { id?: string; name?: string; description?: string };
      out.push({
        id: m.id || dir,
        name: m.name || dir,
        purpose: m.description || '',
        commands: ['run.start'],
        reports: [],
      });
    } catch { /* skip */ }
  }
  // Capabilities and authored settings attach after discovery, so a failure
  // degrades to a declaration without the field — never to a crashed
  // discovery or a fabricated one.
  const catalog = tryBuildCatalog();
  for (const a of out) {
    const tools = catalog ? catalogToolIds(catalog, a.id) : undefined;
    if (tools) a.tools = tools;
    const blueprint = catalog ? getBlueprint(catalog, a.id as AssistantId) : undefined;
    if (blueprint) {
      const capabilities = blueprint.canonicalSkills.map((tool) => {
        try {
          return capabilityFor(tool, skillTargetFor(a.id) === tool.id ? settingsSchemaFor(a.id) : undefined);
        } catch (err) {
          logger.warn({ assistantId: a.id, toolId: tool.id, err: err instanceof Error ? err.message : String(err) }, 'Haux capability settings schema unavailable; declaring the capability without settings');
          return { id: tool.id, name: tool.name, ...(tool.description ? { description: tool.description } : {}), enabled: true };
        }
      });
      if (capabilities.length) {
        a.capabilities = capabilities;
        a.commands.push('capability.set', 'tool.set');
      }
      const actions = blueprint.canonicalSkills.map((tool) => {
        try {
          return actionFor(tool);
        } catch (err) {
          logger.warn({ assistantId: a.id, toolId: tool.id, err: err instanceof Error ? err.message : String(err) }, 'Haux action input schema unavailable; not advertising a start form');
          return undefined;
        }
      }).filter((action): action is HauxAction => action !== undefined);
      if (actions.length) a.actions = actions;
    }
    const schema = settingsSchemaFor(a.id);
    if (schema) a.settingsSchema = schema;
  }
  return out;
}

/** The ADK catalog, or null when it cannot be built — a declaration without
 * `tools`/`capabilities` is honest; a wrong one is not. */
let catalogCache: ReturnType<typeof buildCatalog> | undefined;
function tryBuildCatalog(): ReturnType<typeof buildCatalog> | null {
  if (catalogCache) return catalogCache;
  try {
    return catalogCache = buildCatalog();
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'Assistant catalog unavailable, Haux declarations will omit tools');
    return null;
  }
}

/** The user-facing skill ids from the blueprint; Haux calls these tools. */
function catalogToolIds(catalog: ReturnType<typeof buildCatalog>, assistantId: string): string[] | undefined {
  const blueprint = getBlueprint(catalog, assistantId as AssistantId);
  if (!blueprint) return undefined;
  const ids = blueprint.canonicalSkills
    .map((t) => t.id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
  return ids.length > 0 ? ids : undefined;
}

export function internalToolIds(assistantId: string): string[] {
  const catalog = tryBuildCatalog();
  const blueprint = catalog ? getBlueprint(catalog, assistantId as AssistantId) : undefined;
  return blueprint?.lowerOrderTools.map((tool) => tool.id) ?? [];
}

export const AGENTS = discoverAssistants(join(__dirname, '..', 'assistants')).map((a) => ({
  ...a,
  ...(a.actions?.length ? { inputSchema: {
    type: 'object',
    properties: {
      toolId: { type: 'string', title: 'Skill', description: 'The skill selected by Haux' },
      input: { type: 'object', title: 'Skill inputs', description: 'Details for the selected skill' },
    },
    required: ['toolId'],
  } } : {}),
}));
