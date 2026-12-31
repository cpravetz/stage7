// Authored per-assistant settings for the Haux declaration.
//
// Haux's /setup renders a settings form from a declaration's `settingsSchema`
// and writes changes back as `agent.update` commands carrying a flat
// `settings` record (haux protocol v0.13.2). Its form only renders leaf
// fields — string, number, integer, boolean and string enums — so a schema
// here must stay inside that subset. Anything richer (arrays, nested objects)
// would render a form whose values nothing can read; portals.json's list
// fields, for one, deliberately have no entry for that reason.
//
// Every field below is one the assistant genuinely reads (provenance noted
// per entry); nothing is invented to fill the form. Each field also declares
// where an applied value takes effect: as a default merged into a
// Haux-initiated run — the run input, or the run's `input.config` block —
// when the run payload leaves it unset. A value present in the run payload
// always wins. Runs started anywhere else (worker pool, missions) never see
// these values.
//
// An assistant without an entry in ASSISTANT_SETTINGS declares no
// settingsSchema at all: Haux then shows its honest "no settings" empty
// state rather than a form that saves nowhere.

/** A leaf field Haux's settings form can render (haux protocol v0.13.2). */
export interface HauxSettingsProperty extends Record<string, unknown> {
  type: 'string' | 'number' | 'integer' | 'boolean';
  title: string;
  description: string;
  enum?: string[];
  default?: string | number | boolean;
}

/** The schema shape Haux's Setup expects: an object with leaf properties. */
export interface HauxSettingsSchema extends Record<string, unknown> {
  type: 'object';
  properties: Record<string, HauxSettingsProperty>;
}

/** Where an applied setting value is merged into a Haux-initiated run. */
export interface SettingInjection {
  /** 'input' — a top-level run-input field; 'inputConfig' — the run's config block. */
  container: 'input' | 'inputConfig';
  /** The input key the assistant's skill actually reads. */
  key: string;
}

interface AssistantSettings {
  schema: HauxSettingsSchema;
  injections: Record<string, SettingInjection>;
}

/** career — fields from `career-job-discovery-fit-ranking.ts`:
 * `maxPerBoard` is the skill's own wrapper config (read at input.config,
 * line ~124); `autoApplyThreshold` and `dryRun` are declared run inputs of
 * the same skill. All three change what a Haux-started job search does. */
const CAREER_SETTINGS: AssistantSettings = {
  schema: {
    type: 'object',
    properties: {
      maxPerBoard: {
        type: 'number',
        title: 'Maximum listings per job board',
        description: 'Caps how many listings each job board contributes to a ranked job search started here. Leave unset for the built-in cap of 50.',
        default: 50,
      },
      'boardTokens.greenhouse': {
        type: 'string', title: 'Greenhouse board tokens',
        description: 'Public Greenhouse board slugs, not API keys; comma-separated (e.g. stripe).',
      },
      'boardTokens.ashby': {
        type: 'string', title: 'Ashby board tokens',
        description: 'Public Ashby board slugs, not API keys; comma-separated (e.g. ashby).',
      },
      'boardTokens.lever': {
        type: 'string', title: 'Lever board tokens',
        description: 'Public Lever board slugs, not API keys; comma-separated (e.g. leverdemo).',
      },
      autoApplyThreshold: {
        type: 'number',
        title: 'Apply automatically at this fit score',
        description: 'When set, a job search started here automatically applies to every role scoring at or above this fit score. Leave unset to never apply automatically.',
      },
      dryRun: {
        type: 'boolean',
        title: 'Preview applications before submitting',
        description: 'When on, applications from a job search started here are prepared but not submitted. Turning this off submits real applications for roles above the fit score above.',
        default: true,
      },
    },
  },
  injections: {
    maxPerBoard: { container: 'inputConfig', key: 'maxPerBoard' },
    'boardTokens.greenhouse': { container: 'inputConfig', key: 'boardTokens.greenhouse' },
    'boardTokens.ashby': { container: 'inputConfig', key: 'boardTokens.ashby' },
    'boardTokens.lever': { container: 'inputConfig', key: 'boardTokens.lever' },
    autoApplyThreshold: { container: 'input', key: 'autoApplyThreshold' },
    dryRun: { container: 'input', key: 'dryRun' },
  },
};

/** songwriting — fields from `songwriter-genre-trend-evaluator.ts`:
 * `genre`, `market` and `provider` are per-run inputs the trend report reads
 * (its own market hint: "Leave empty to fall back to defaultMarket"). A
 * saved setting becomes the default a Haux-started report uses when the
 * report does not name its own. */
const SONGWRITING_SETTINGS: AssistantSettings = {
  schema: {
    type: 'object',
    properties: {
      defaultGenre: {
        type: 'string',
        title: 'Default genre',
        description: 'Music genre a trend report started here analyzes when the report does not name one, for example pop, folk or edm.',
      },
      defaultMarket: {
        type: 'string',
        title: 'Default market',
        description: 'Market or region a trend report started here covers when the report does not name one, for example US, UK or JP.',
      },
      provider: {
        type: 'string',
        enum: ['spotify', 'soundcharts', 'billboard', 'musixmatch', 'chartmetric'],
        title: 'Trend data source',
        description: 'Where trend reports started here get their data when the report does not pick a source.',
      },
    },
  },
  injections: {
    defaultGenre: { container: 'input', key: 'genre' },
    defaultMarket: { container: 'input', key: 'market' },
    provider: { container: 'input', key: 'provider' },
  },
};

const ASSISTANT_SETTINGS: Record<string, AssistantSettings | undefined> = {
  career: CAREER_SETTINGS,
  songwriting: SONGWRITING_SETTINGS,
};

/** The authored settings schema for an assistant id, or undefined when none
 * is authored — undefined means "declare no settingsSchema", never an empty
 * object that would render a blank form. */
export function settingsSchemaFor(assistantId: string): HauxSettingsSchema | undefined {
  return ASSISTANT_SETTINGS[assistantId]?.schema;
}

/**
 * Validate a settings record against an assistant's authored schema.
 * Returns the validated values, or a named error: an unknown key or a
 * wrong-typed value is refused, never silently dropped or saved.
 */
export function validateSettings(
  assistantId: string,
  settings: Record<string, unknown>,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const schema = ASSISTANT_SETTINGS[assistantId]?.schema;
  if (!schema) return { ok: false, error: `assistant "${assistantId}" does not declare any settings` };

  const value: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(settings)) {
    const property = schema.properties[key];
    if (!property) {
      return { ok: false, error: `unknown setting "${key}" for assistant "${assistantId}"` };
    }
    if (raw === undefined || raw === null) continue; // unset: keep the stored/default value
    if (key.startsWith('boardTokens.') && typeof raw === 'string' && raw.trim() === '') { value[key] = raw; continue; }
    if (property.enum) {
      if (typeof raw !== 'string' || !property.enum.includes(raw)) {
        return { ok: false, error: `setting "${key}" must be one of: ${property.enum.join(', ')}` };
      }
    } else if (property.type === 'boolean') {
      if (typeof raw !== 'boolean') return { ok: false, error: `setting "${key}" must be true or false` };
    } else if (property.type === 'number') {
      if (typeof raw !== 'number' || !Number.isFinite(raw)) return { ok: false, error: `setting "${key}" must be a number` };
    } else if (property.type === 'integer') {
      if (typeof raw !== 'number' || !Number.isInteger(raw)) return { ok: false, error: `setting "${key}" must be a whole number` };
    } else if (property.type === 'string') {
      if (typeof raw !== 'string' || raw.trim() === '') return { ok: false, error: `setting "${key}" must be a non-empty piece of text` };
    }
    value[key] = raw;
  }
  return { ok: true, value };
}

/**
 * Merge an assistant's persisted settings into a run input as defaults —
 * pure: returns a new object, and any value already present in the run
 * payload wins. Unknown assistants and unset settings change nothing.
 */
export function applySettingsToRunInput(
  assistantId: string | undefined,
  input: Record<string, unknown>,
  settings: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!assistantId || !settings) return input;
  const configured = ASSISTANT_SETTINGS[assistantId];
  if (!configured) return input;

  const merged: Record<string, unknown> = { ...input };
  const existingConfig = merged.config !== undefined && typeof merged.config === 'object' && !Array.isArray(merged.config)
    ? { ...(merged.config as Record<string, unknown>) }
    : {};
  let configChanged = false;

  for (const [settingKey, raw] of Object.entries(settings)) {
    const injection = configured.injections[settingKey];
    if (!injection || raw === undefined) continue;
    if (injection.container === 'input') {
      if (merged[injection.key] === undefined) merged[injection.key] = raw;
    } else {
      const parts = injection.key.split('.');
      if (parts[0] === 'boardTokens' && parts.length === 2) {
        const board = parts[1];
        const boards = existingConfig.boardTokens !== null && typeof existingConfig.boardTokens === 'object' && !Array.isArray(existingConfig.boardTokens)
          ? { ...(existingConfig.boardTokens as Record<string, unknown>) } : {};
        if (boards[board] === undefined) {
          boards[board] = typeof raw === 'string' ? raw.split(',').map((part) => part.trim()).filter(Boolean) : raw;
          existingConfig.boardTokens = boards;
          configChanged = true;
        }
      } else if (existingConfig[injection.key] === undefined) {
        existingConfig[injection.key] = raw;
        configChanged = true;
      }
    }
  }
  if (configChanged) merged.config = existingConfig;
  return merged;
}
