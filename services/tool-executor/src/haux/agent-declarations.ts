// Agent declarations for the Haux backend contract.
// Each assistant in stage7's registry is declared as a Haux agent with a
// stable id, name, purpose, and the commands it supports.
// Only `run.start` is declared — run.stop, run.pause, run.resume are
// rejected until stage7 implements them.

import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import logger from '../utils/logger';
import { buildCatalog } from '../adk/bootstrap';
import { getBlueprint, type AssistantId } from '../adk/catalog';
import { settingsSchemaFor } from './assistant-settings';

export interface HauxAgentDeclaration {
  id: string;
  name: string;
  purpose: string;
  commands: string[];
  inputSchema?: unknown;
  settingsSchema?: unknown;
  secretFields?: string[];
  /** Tool ids the assistant can use — its full catalog capability set. */
  tools?: string[];
  reports: string[];
}

export function discoverAssistants(baseDir: string): HauxAgentDeclaration[] {
  const out: HauxAgentDeclaration[] = [];
  let entries: string[];
  try { entries = readdirSync(baseDir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name); } catch { return out; }
  for (const dir of entries) {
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
    const schema = settingsSchemaFor(a.id);
    if (schema) a.settingsSchema = schema;
  }
  return out;
}

/** The ADK catalog, or null when it cannot be built — a declaration without
 * `tools` is honest; a wrong one is not. */
function tryBuildCatalog(): ReturnType<typeof buildCatalog> | null {
  try {
    return buildCatalog();
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'Assistant catalog unavailable, Haux declarations will omit tools');
    return null;
  }
}

/** An assistant's tool ids from its catalog blueprint: canonical skills plus
 * lower-order tools. Undefined when the catalog has no blueprint for the id. */
function catalogToolIds(catalog: ReturnType<typeof buildCatalog>, assistantId: string): string[] | undefined {
  const blueprint = getBlueprint(catalog, assistantId as AssistantId);
  if (!blueprint) return undefined;
  const ids = [...blueprint.canonicalSkills, ...blueprint.lowerOrderTools]
    .map((t) => t.id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
  return ids.length > 0 ? ids : undefined;
}

export const AGENTS = discoverAssistants(join(__dirname, '..', 'assistants')).map((a) => ({
  ...a,
  inputSchema: {
    type: 'object',
    properties: {
      toolId: { type: 'string', title: 'Tool', description: 'Id of the tool the agent runs' },
      input: { type: 'object', title: 'Input', description: 'The tool execution input' },
    },
    required: ['toolId'],
  },
}));
