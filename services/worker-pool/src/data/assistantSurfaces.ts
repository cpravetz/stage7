import type { AssistantDefinition, AssistantSurface } from '@stage7/shared';

/**
 * OD-46 Part 1: parses and validates the optional `surfaces` block of an
 * assistant manifest. A malformed surface fails startup naming the assistant
 * and surface — the same fail-loud contract as the rest of the manifest
 * parser — while an absent block is the normal case: no surface, no tab, no
 * crash. No surface id, assistant id, or Haux name is hardcoded here; the
 * block is data.
 */

const SURFACE_TYPES = ['external-embed'] as const;

/** Same-origin probe paths only: the gateway probe must not become an SSRF pivot. */
const isSameOriginProbePath = (path: string): boolean =>
  path.startsWith('/') && !path.startsWith('//');

export class AssistantSurfaceConfigError extends Error {
  constructor(assistantId: string, surfaceId: string, problem: string) {
    super(`Assistant "${assistantId}" surface "${surfaceId}": ${problem}`);
    this.name = 'AssistantSurfaceConfigError';
  }
}

function fail(assistantId: string, surfaceId: string, problem: string): never {
  throw new AssistantSurfaceConfigError(assistantId, surfaceId, problem);
}

/**
 * Validates one surface entry. Returns a typed surface or throws naming the
 * assistant and surface id.
 */
export function parseAssistantSurface(
  assistantId: string,
  surfaceId: string,
  raw: unknown,
): AssistantSurface {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail(assistantId, surfaceId, 'must be a JSON object.');
  }
  const parsed = raw as Record<string, unknown>;

  if (!SURFACE_TYPES.includes(parsed.type as 'external-embed')) {
    fail(assistantId, surfaceId, `"type" must be one of ${SURFACE_TYPES.join(', ')}.`);
  }
  if (typeof parsed.title !== 'string' || !parsed.title.trim()) {
    fail(assistantId, surfaceId, '"title" must be a non-empty string.');
  }
  if (typeof parsed.baseUrlEnv !== 'string' || !parsed.baseUrlEnv.trim()) {
    fail(assistantId, surfaceId, '"baseUrlEnv" must be a non-empty string.');
  }

  const embed = parsed.embed;
  if (embed !== undefined) {
    if (!embed || typeof embed !== 'object' || Array.isArray(embed)) {
      fail(assistantId, surfaceId, '"embed" must be an object.');
    }
    const params = (embed as Record<string, unknown>).params;
    if (params !== undefined) {
      if (!params || typeof params !== 'object' || Array.isArray(params)) {
        fail(assistantId, surfaceId, '"embed.params" must be an object of string values.');
      }
      for (const [key, value] of Object.entries(params as Record<string, unknown>)) {
        if (typeof value !== 'string') {
          fail(assistantId, surfaceId, `"embed.params.${key}" must be a string.`);
        }
      }
    }
  }

  const deepLink = parsed.deepLink;
  if (deepLink !== undefined) {
    if (!deepLink || typeof deepLink !== 'object' || Array.isArray(deepLink)) {
      fail(assistantId, surfaceId, '"deepLink" must be an object.');
    }
    const dl = deepLink as Record<string, unknown>;
    if (typeof dl.param !== 'string' || !dl.param.trim()) {
      fail(assistantId, surfaceId, '"deepLink.param" must be a non-empty string.');
    }
    if (typeof dl.value !== 'string' || !dl.value.trim()) {
      fail(assistantId, surfaceId, '"deepLink.value" must be a non-empty string.');
    }
    // The v0.12 hook ingress opens eng-auto-ingress-<connectionId>; a deep
    // link that cannot carry the connection id would silently render the
    // wrong surface (the exact failure this contract replaces).
    if (!/\{connectionId\}/.test(dl.value)) {
      fail(assistantId, surfaceId, '"deepLink.value" must contain the {connectionId} template variable.');
    }
  }

  const probe = parsed.probe;
  if (probe !== undefined) {
    if (!probe || typeof probe !== 'object' || Array.isArray(probe)) {
      fail(assistantId, surfaceId, '"probe" must be an object.');
    }
    const path = (probe as Record<string, unknown>).path;
    if (path !== undefined) {
      if (typeof path !== 'string' || !isSameOriginProbePath(path)) {
        fail(assistantId, surfaceId, '"probe.path" must be a same-origin path starting with "/".');
      }
    }
  }

  const popout = parsed.popout;
  if (popout !== undefined && typeof popout !== 'boolean') {
    fail(assistantId, surfaceId, '"popout" must be a boolean.');
  }

  const connection = parsed.connection;
  if (connection !== undefined && (typeof connection !== 'string' || !connection.trim())) {
    fail(assistantId, surfaceId, '"connection" must be a non-empty string.');
  }

  return {
    type: parsed.type as 'external-embed',
    title: parsed.title as string,
    baseUrlEnv: parsed.baseUrlEnv as string,
    embed: embed as AssistantSurface['embed'],
    deepLink: deepLink as AssistantSurface['deepLink'],
    popout: popout as boolean | undefined,
    probe: probe as AssistantSurface['probe'],
    connection: connection as string | undefined,
  };
}

/**
 * Parses the optional `surfaces` block of a manifest. Returns undefined when
 * the block is absent or empty — the no-surface case — and throws on a
 * malformed entry.
 */
export function parseAssistantSurfaces(
  assistantId: string,
  raw: unknown,
): Record<string, AssistantSurface> | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AssistantSurfaceConfigError(assistantId, '*', '"surfaces" must be an object of surface entries.');
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length === 0) return undefined;
  const surfaces: Record<string, AssistantSurface> = {};
  for (const [surfaceId, value] of entries) {
    surfaces[surfaceId] = parseAssistantSurface(assistantId, surfaceId, value);
  }
  return surfaces;
}

/** Reads the parsed surfaces off a definition (undefined when none). */
export function surfacesOf(definition: AssistantDefinition): Record<string, AssistantSurface> | undefined {
  return definition.surfaces;
}
