// Persisted per-assistant settings applied from Haux `agent.update` commands.
//
// One JSON document per assistant id, so a settings write can never corrupt
// a neighbor. A missing or unreadable document is the normal empty case —
// like ToolStore, a bad file is logged and treated as empty rather than
// thrown, so a corrupt document can never take the channel down.
//
// Directory follows the service's env-with-fallback convention (ToolStore,
// PluginGenerator): HAUX_SETTINGS_DIR when set, otherwise /tmp. A deployment
// that wants settings to survive restarts points HAUX_SETTINGS_DIR at a
// durable path — the same choice it already makes for TOOL_STORE_DIR.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { join } from 'path';
import logger from '../utils/logger';
import type { HauxCapability } from './skill-contract';

const DEFAULT_SETTINGS_DIR = '/tmp/stage7-haux-settings';

/** Assistant ids are directory names; refuse anything that could escape. */
function safeAssistantId(assistantId: string): string {
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(assistantId)) {
    throw new Error(`invalid assistant id: ${assistantId}`);
  }
  return assistantId;
}

function settingsPath(assistantId: string): string {
  const dir = process.env.HAUX_SETTINGS_DIR || DEFAULT_SETTINGS_DIR;
  return join(dir, `${safeAssistantId(assistantId)}.json`);
}

/** The assistant's persisted settings, or {} when none were ever applied. */
export function loadAssistantSettings(assistantId: string): Record<string, unknown> {
  const file = settingsPath(assistantId);
  try {
    if (!existsSync(file)) return {};
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    logger.warn({ file }, 'Haux assistant settings document is not an object, treating as empty');
    return {};
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err), file }, 'Haux assistant settings unreadable, treating as empty');
    return {};
  }
}

/** Persist an assistant's settings, replacing the previous document. */
export function saveAssistantSettings(assistantId: string, settings: Record<string, unknown>): void {
  const file = settingsPath(assistantId);
  mkdirSync(file.slice(0, file.lastIndexOf('/')), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(settings, null, 2), 'utf8');
  renameSync(tmp, file);
}

export interface CapabilityState {
  enabled?: boolean;
  settings?: Record<string, unknown>;
}

function capabilityPath(tenantId: string, assistantId: string, capabilityId: string): string {
  const dir = process.env.HAUX_SETTINGS_DIR || DEFAULT_SETTINGS_DIR;
  return join(dir, 'capabilities', encodeURIComponent(tenantId), safeAssistantId(assistantId), `${safeAssistantId(capabilityId)}.json`);
}

export function loadCapabilityState(tenantId: string, assistantId: string, capabilityId: string): CapabilityState {
  const file = capabilityPath(tenantId, assistantId, capabilityId);
  try {
    if (!existsSync(file)) return {};
    const value: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const state = value as Record<string, unknown>;
      return {
        ...(typeof state.enabled === 'boolean' ? { enabled: state.enabled } : {}),
        ...(state.settings !== null && typeof state.settings === 'object' && !Array.isArray(state.settings) ? { settings: state.settings as Record<string, unknown> } : {}),
      };
    }
    logger.warn({ file }, 'Haux capability settings document is not an object');
  } catch (err) {
    logger.warn({ file, err: err instanceof Error ? err.message : String(err) }, 'Haux capability settings unreadable');
  }
  return {};
}

export function saveCapabilityState(tenantId: string, assistantId: string, capabilityId: string, state: CapabilityState): void {
  const file = capabilityPath(tenantId, assistantId, capabilityId);
  mkdirSync(join(file, '..'), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  renameSync(tmp, file);
}

export function declaredCapability(capability: HauxCapability, tenantId: string | undefined, assistantId: string): HauxCapability {
  if (!tenantId) return capability;
  const state = loadCapabilityState(tenantId, assistantId, capability.id);
  return { ...capability, ...(state.enabled !== undefined ? { enabled: state.enabled } : {}) };
}
