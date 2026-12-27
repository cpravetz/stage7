// Agent declarations for the Haux backend contract.
// Each assistant in stage7's registry is declared as a Haux agent with a
// stable id, name, purpose, and the commands it supports.
// Only `run.start` is declared — run.stop, run.pause, run.resume are
// rejected until stage7 implements them.

import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';

export interface HauxAgentDeclaration {
  id: string;
  name: string;
  purpose: string;
  commands: string[];
  inputSchema?: unknown;
  settingsSchema?: unknown;
  secretFields?: string[];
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
  return out;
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
