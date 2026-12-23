/**
 * The assistant display-name registry, tool-executor side.
 *
 * The run seam needs a human-readable display name per assistant id. The
 * producing source is the assistant registry: the on-disk `assistant.json`
 * manifests under `src/assistants/` — the same files the worker-pool's
 * AssistantLoader compiles from, shipped with this service. Names are read
 * lazily per id from the runtime assistants directory, using the same
 * `__dirname`-relative resolution `routes/skill-compilation.ts` uses,
 * correct from both `dist/` and ts-jest.
 *
 * A name that no manifest supplies is reported as absent: the envelope
 * omits `actor.name` (haux falls back to the raw id) — the seam never
 * fabricates one.
 */

import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * The runtime assistants directory: `src/assistants` next to the compiled
 * output. From `dist/haux/` the relative climb reaches `dist/assistants`'s
 * source twin, `src/assistants` — the same convention
 * `routes/skill-compilation.ts` uses, which resolves identically under
 * ts-jest.
 */
function assistantsDir(): string {
  return join(__dirname, '../../src/assistants');
}

const manifestCache = new Map<string, string | null>();

/** Read one assistant manifest's display name; null when absent or malformed. */
function manifestName(assistantId: string): string | null {
  if (manifestCache.has(assistantId)) return manifestCache.get(assistantId) ?? null;
  let name: string | null = null;
  try {
    const raw = readFileSync(join(assistantsDir(), assistantId, 'assistant.json'), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed !== null && typeof parsed === 'object'
      && typeof (parsed as Record<string, unknown>)['name'] === 'string'
      && ((parsed as Record<string, unknown>)['name'] as string).trim() !== ''
    ) {
      name = ((parsed as Record<string, unknown>)['name'] as string).trim();
    }
  } catch {
    // No manifest on disk (or unreadable) — the name is genuinely unknown.
    name = null;
  }
  manifestCache.set(assistantId, name);
  return name;
}

/**
 * The display name for an assistant id, from the on-disk registry manifest.
 * Undefined when no manifest supplies one — the envelope then omits
 * `actor.name` rather than inventing a label.
 */
export function assistantDisplayName(assistantId: string | undefined): string | undefined {
  if (!assistantId) return undefined;
  return manifestName(assistantId) ?? undefined;
}

/**
 * The connection to post through. With the D4 topology one connection
 * carries every assistant: `HAUX_HOOK_URL` + `HAUX_HOOK_SECRET`.
 */
export function hauxConnectionFor(): { url: string; credential: string } | null {
  const url = (process.env.HAUX_HOOK_URL || '').trim();
  const credential = (process.env.HAUX_HOOK_SECRET || '').trim();
  if (url) return { url, credential };
  return null;
}

/** The actor id used when a run carries no assistant id at all. */
export const HAUX_DEFAULT_ACTOR_ID = 'stage7-assistant';
