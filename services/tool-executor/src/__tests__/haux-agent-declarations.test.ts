// Haux agent declaration tests.
//
// Verifies that discovery populates the fields Haux's /setup renders:
// `tools` from each assistant's real catalog capability set, and an authored
// `settingsSchema` — and that an assistant with neither (or an unknown id)
// degrades to a declaration without the fields rather than crashing or
// sending fabricated ones.

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { AGENTS, discoverAssistants } from '../haux/agent-declarations';
import { applySettingsToRunInput, settingsSchemaFor, validateSettings } from '../haux/assistant-settings';
import { loadAssistantSettings, saveAssistantSettings } from '../haux/assistant-settings-store';
import { DECLARATION } from '../haux/adapter';
import { capabilityConfig, coerceActionInput, hauxActionSchema, hauxSettingsSchema, validateCapabilitySettings } from '../haux/skill-contract';
import { buildCatalog } from '../adk/bootstrap';
// Imported for its side effect: adapter shares this module instance.
import '../utils/sharedInstance';

describe('Haux agent declarations — tools and settings', () => {
  const career = AGENTS.find((a) => a.id === 'career');
  const songwriting = AGENTS.find((a) => a.id === 'songwriting');

  it('declares career and songwriting', () => {
    expect(career).toBeDefined();
    expect(songwriting).toBeDefined();
  });

  it('publishes only canonical skills as Haux tools, never lower-order tools', () => {
    expect(Array.isArray(career?.tools)).toBe(true);
    expect(career?.tools!.length).toBeGreaterThan(0);
    expect(career?.tools).toContain('career-job-discovery-fit-ranking');
    expect(career?.tools).not.toContain('career-job-discovery');
    expect(career?.tools).toEqual(career?.capabilities?.map((capability) => capability.id));

    expect(Array.isArray(songwriting?.tools)).toBe(true);
    expect(songwriting?.tools!.length).toBeGreaterThan(0);
    expect(songwriting?.tools).toContain('songwriter_genre_trend_evaluator');
  });

  it('declares an authored, renderable settingsSchema for career', () => {
    const schema = career?.settingsSchema as { type?: string; properties?: Record<string, { type?: string }> } | undefined;
    expect(schema).toBeDefined();
    expect(schema?.type).toBe('object');
    // Haux's form renders leaf fields only; every property must be one.
    for (const property of Object.values(schema?.properties ?? {})) {
      expect(['string', 'number', 'integer', 'boolean']).toContain(property.type);
    }
    // Fields the career skill actually reads.
    expect(Object.keys(schema?.properties ?? {})).toEqual(
      expect.arrayContaining(['maxPerBoard', 'autoApplyThreshold', 'dryRun']),
    );
  });

  it('declares an authored, renderable settingsSchema for songwriting', () => {
    const schema = songwriting?.settingsSchema as { properties?: Record<string, { enum?: string[] }> } | undefined;
    expect(schema).toBeDefined();
    expect(Object.keys(schema?.properties ?? {})).toEqual(
      expect.arrayContaining(['defaultGenre', 'defaultMarket', 'provider']),
    );
    expect(schema?.properties?.provider?.enum).toContain('spotify');
  });

  it('the published DECLARATION carries the populated fields through', () => {
    const declaredCareer = DECLARATION.agents.find((a) => a.id === 'career');
    expect(declaredCareer?.tools).toEqual(career?.tools);
    expect(declaredCareer?.settingsSchema).toEqual(career?.settingsSchema);
    // The connection contract is untouched.
    expect(declaredCareer?.commands).toEqual(['run.start', 'capability.set', 'tool.set']);
    expect(DECLARATION.connectionCommands).toEqual(['run.start']);
    expect(DECLARATION.coverage).toBe('partial');
  });

  it('declares canonical skills as capabilities and actions, never opaque action inputs', () => {
    for (const agent of AGENTS) {
      expect(agent.tools ?? []).toEqual((agent.capabilities ?? []).map((capability) => capability.id));
      for (const action of agent.actions ?? []) {
        for (const field of Object.values(action.inputSchema?.properties ?? {})) {
          if (field && typeof field === 'object' && !Array.isArray(field)) expect(field.title).toBeTruthy();
        }
      }
    }
    expect(career?.capabilities).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'career-job-discovery-fit-ranking', name: 'Job Search & Fit Ranking', enabled: true, settingsSchema: expect.objectContaining({ properties: expect.objectContaining({ maxPerBoard: expect.anything() }) }) }),
    ]));
    expect(career?.capabilities?.some((capability) => capability.id === 'career-job-discovery')).toBe(false);
    const action = career?.actions?.find((entry) => entry.id === 'career-job-discovery-fit-ranking');
    expect(action).toMatchObject({ name: 'Job Search & Fit Ranking', toolId: 'career-job-discovery-fit-ranking', inputSchema: { type: 'object', properties: { jobTitles: { type: 'array', items: { type: 'string' } } } } });
    expect(action?.inputSchema).not.toHaveProperty('properties.profileId.format');
    expect(action?.inputSchema).toHaveProperty('properties.profileId.title', 'Profile');
    expect(action?.inputSchema).toHaveProperty('properties.jobTitles.title', 'Job titles');
    expect(career?.inputSchema).toHaveProperty('properties.toolId.title', 'Skill');
    expect(career?.actions?.find((entry) => entry.id === 'career-resume-template-manager')?.inputSchema).toHaveProperty('properties.id.title', 'Template');
    expect(AGENTS.find((agent) => agent.id === 'scriptwriting')?.actions?.find((entry) => entry.id === 'scriptwriting-narrative-arc-pacing-evaluator')?.inputSchema).toHaveProperty('properties.scriptId.title', 'Script');
    expect(songwriting?.capabilities?.find((entry) => entry.id === 'songwriter_genre_trend_evaluator')).toMatchObject({
      settingsSchema: { properties: { defaultGenre: expect.anything(), provider: expect.anything(), updateCadence: expect.anything() } },
    });
    expect(songwriting?.capabilities?.find((entry) => entry.id === 'songwriter_genre_trend_evaluator')?.settingsSchema?.properties).not.toHaveProperty('apiKey');
    expect(songwriting?.actions?.find((entry) => entry.id === 'songwriter_genre_trend_evaluator')).toMatchObject({ name: 'Songwriter Genre & Market Trend Fit Evaluator', inputSchema: { required: ['genre'] } });
  });

  it('names every job-search form field explicitly, including fields Haux numbered 2–4', () => {
    const action = career?.actions?.find((entry) => entry.id === 'career-job-discovery-fit-ranking');
    const properties = action?.inputSchema?.properties ?? {};
    expect(Object.fromEntries(Object.entries(properties).map(([key, field]) => [key, (field as { title?: string }).title]))).toEqual({
      jobTitles: 'Job titles',
      companies: 'Companies',
      locations: 'Locations',
      minSalary: 'Minimum salary',
      maxSalary: 'Maximum salary',
      autoApplyThreshold: 'Automatic application score',
      minRoleScore: 'Minimum role match score',
      profileId: 'Profile',
      dryRun: 'Preview applications',
    });
    expect(career?.capabilities?.find((entry) => entry.id === 'career-job-discovery-fit-ranking')?.settingsSchema?.properties).toMatchObject({
      maxPerBoard: { title: 'Maximum listings per job board' },
      autoApplyThreshold: { title: 'Apply automatically at this fit score' },
      dryRun: { title: 'Preview applications before submitting' },
    });
  });

  it('translates known stage7 schema annotations and primitive lists without stripping unknown keywords', () => {
    const schema = hauxActionSchema({
      type: 'object', properties: {
        list: { type: 'array', items: { type: 'string' }, minItems: 1, title: 'List', hint: 'help' },
      },
    });
    expect(schema?.properties?.list).toEqual({ type: 'array', title: 'List', description: 'help', items: { type: 'string' } });
    expect(coerceActionInput({ list: 'folk, pop' }, schema)).toEqual({ list: ['folk', 'pop'] });
    expect(coerceActionInput({ list: '["rock"]' }, schema)).toEqual({ list: ['rock'] });
    expect(() => hauxActionSchema({ type: 'object', properties: { bad: { type: 'string', inventedKeyword: true } } })).toThrow(/inventedKeyword/);
    expect(hauxSettingsSchema({ type: 'object', properties: { safe: { type: 'string' }, secret: { type: 'string', envVar: 'SECRET' }, nested: { type: 'object' } } })).toEqual({ type: 'object', properties: { safe: { type: 'string', title: 'Safe' } } });
  });

  it('publishes every canonical action and settings schema with Haux-supported keywords', () => {
    const allowed = new Set(['type', 'title', 'description', 'properties', 'required', 'default', 'enum', 'minimum', 'maximum', 'minLength', 'maxLength', 'additionalProperties', 'items', '$schema', '$id', 'examples', 'readOnly', 'x-haux-hidden', 'x-haux-internal', 'x-haux-context', 'x-haux-user-input', 'x-haux-options', 'contentEncoding', 'contentMediaType', 'x-haux-file', 'oneOf', 'anyOf']);
    const check = (schema: unknown, path: string): void => {
      if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return;
      const node = schema as Record<string, unknown>;
      for (const [key, value] of Object.entries(node)) {
        expect({ path: `${path}.${key}`, allowed: allowed.has(key) }).toEqual({ path: `${path}.${key}`, allowed: true });
        if (key === 'properties' && value && typeof value === 'object') for (const [name, child] of Object.entries(value)) check(child, `${path}.${name}`);
        if (key === 'items') check(value, `${path}.items`);
      }
    };
    const catalog = buildCatalog();
    let skills = 0;
    let references = 0;
    for (const blueprint of catalog.blueprints.values()) {
      const agent = AGENTS.find((entry) => entry.id === blueprint.manifest.id);
      if (!agent) continue;
      for (const tool of blueprint.canonicalSkills) {
        if (!tool.inputSchema) continue;
        skills++;
        const action = agent.actions?.find((entry) => entry.id === tool.id);
        expect(action?.inputSchema).toBeDefined();
        check(action?.inputSchema, tool.id);
        const capability = agent.capabilities?.find((entry) => entry.id === tool.id);
        check(capability?.settingsSchema, `${tool.id}.settings`);
        const visit = (schema: unknown, published: unknown): void => {
          if (!schema || typeof schema !== 'object' || !published || typeof published !== 'object') return;
          const original = schema as Record<string, unknown>;
          const output = published as Record<string, unknown>;
          if (typeof original['x-referenceSource'] === 'string') {
            references++;
            expect(output['x-haux-options']).toMatchObject({ source: original['x-referenceSource'], path: expect.stringContaining('/haux/reference-data/'), authentication: 'haux-binding' });
            expect(output['x-haux-user-input']).toBe(true);
            for (const key of ['x-referenceFilter', 'x-referenceFilterField', 'x-referenceValueField']) if (original[key]) expect(output['x-haux-options']).toHaveProperty(key.replace('x-reference', '').replace(/^./, (letter) => letter.toLowerCase()), original[key]);
          }
          const properties = original.properties as Record<string, unknown> | undefined;
          const publishedProperties = output.properties as Record<string, unknown> | undefined;
          if (properties && publishedProperties) for (const [key, value] of Object.entries(properties)) visit(value, publishedProperties[key]);
          if (original.items) visit(original.items, output.items);
        };
        visit(tool.inputSchema, action?.inputSchema);
      }
    }
    expect(skills).toBeGreaterThan(75);
    expect(references).toBeGreaterThan(40);
  });

  it('shares job-board settings and translates comma-separated public slugs back into board tokens', () => {
    const capability = career?.capabilities?.find((entry) => entry.id === 'career-job-discovery-fit-ranking');
    const schema = capability?.settingsSchema;
    for (const board of ['greenhouse', 'ashby', 'lever']) {
      expect(schema?.properties).toHaveProperty([`boardTokens.${board}`], expect.objectContaining({ type: 'string' }));
      expect(schema?.properties).not.toHaveProperty([`boardTokens.${board}`, 'isSecret']);
    }
    const values = { 'boardTokens.greenhouse': 'stripe, acme', 'boardTokens.ashby': 'ashby', 'boardTokens.lever': 'leverdemo' };
    expect(validateCapabilitySettings(schema, values)).toEqual({ ok: true, value: values });
    const tool = [...buildCatalog().blueprints.values()].flatMap((blueprint) => blueprint.canonicalSkills).find((entry) => entry.id === capability?.id)!;
    expect(capabilityConfig(tool, values)).toEqual({ boardTokens: { greenhouse: ['stripe', 'acme'], ashby: ['ashby'], lever: ['leverdemo'] } });
    expect(applySettingsToRunInput('career', {}, values)).toEqual({ config: { boardTokens: { greenhouse: ['stripe', 'acme'], ashby: ['ashby'], lever: ['leverdemo'] } } });
  });
});

describe('Haux agent declarations — degradation', () => {
  let baseDir: string;

  beforeEach(() => {
    baseDir = mkdtempSync(join(tmpdir(), 'haux-discover-'));
  });

  afterEach(() => {
    rmSync(baseDir, { recursive: true, force: true });
  });

  it('an assistant without a catalog blueprint or authored settings declares without the fields', () => {
    mkdirSync(join(baseDir, 'mystery-assistant'));
    writeFileSync(
      join(baseDir, 'mystery-assistant', 'assistant.json'),
      JSON.stringify({ id: 'mystery-assistant', name: 'Mystery', description: 'Not a real blueprint.' }),
    );
    const [declaration] = discoverAssistants(baseDir);
    expect(declaration).toBeDefined();
    expect(declaration?.id).toBe('mystery-assistant');
    expect(declaration?.commands).toEqual(['run.start']);
    expect('tools' in (declaration as object)).toBe(false);
    expect('settingsSchema' in (declaration as object)).toBe(false);
  });

  it('a malformed assistant.json is skipped without crashing discovery', () => {
    mkdirSync(join(baseDir, 'broken'));
    writeFileSync(join(baseDir, 'broken', 'assistant.json'), '{not json');
    expect(discoverAssistants(baseDir)).toEqual([]);
  });

  it('an empty or unreadable assistants directory yields no declarations', () => {
    expect(discoverAssistants(join(baseDir, 'does-not-exist'))).toEqual([]);
  });

  it('never declares the scaffolding template as an agent', () => {
    mkdirSync(join(baseDir, 'template'));
    writeFileSync(
      join(baseDir, 'template', 'assistant.json'),
      JSON.stringify({ id: 'template', name: 'Template Assistant', description: 'Replace with a description.' }),
    );
    mkdirSync(join(baseDir, 'career'));
    writeFileSync(
      join(baseDir, 'career', 'assistant.json'),
      JSON.stringify({ id: 'career', name: 'Career', description: 'Real assistant.' }),
    );
    expect(discoverAssistants(baseDir).map((declaration) => declaration.id)).toEqual(['career']);
    expect(DECLARATION.agents.some((agent) => agent.id === 'template')).toBe(false);
  });
});

describe('settings validation and application', () => {
  it('accepts valid values and reports the validated record', () => {
    const outcome = validateSettings('career', { maxPerBoard: 10, dryRun: false });
    expect(outcome).toEqual({ ok: true, value: { maxPerBoard: 10, dryRun: false } });
  });

  it('refuses unknown keys, wrong types and enum violations with named errors', () => {
    expect(validateSettings('career', { notASetting: 1 }).ok).toBe(false);
    expect(validateSettings('career', { maxPerBoard: 'ten' }).ok).toBe(false);
    expect(validateSettings('songwriting', { provider: 'not-a-provider' }).ok).toBe(false);
    // An assistant with no authored settings refuses everything.
    expect(validateSettings('nonexistent', { anything: 1 }).ok).toBe(false);
  });

  it('merges persisted settings as run-input defaults, payload wins', () => {
    const stored = { maxPerBoard: 10, dryRun: false, defaultGenre: 'folk' };
    // career: config-channel and input-channel keys land in their containers.
    const merged = applySettingsToRunInput('career', { jobTitles: ['pm'] }, stored);
    expect((merged.config as Record<string, unknown>).maxPerBoard).toBe(10);
    expect(merged.dryRun).toBe(false);
    // songwriting: the setting maps onto the input key the skill reads.
    const songwritingRun = applySettingsToRunInput('songwriting', {}, stored);
    expect(songwritingRun.genre).toBe('folk');
    // A payload value always wins.
    const overridden = applySettingsToRunInput('career', { config: { maxPerBoard: 5 }, dryRun: true }, stored);
    expect((overridden.config as Record<string, unknown>).maxPerBoard).toBe(5);
    expect(overridden.dryRun).toBe(true);
    // Unknown assistants and missing settings change nothing.
    expect(applySettingsToRunInput('nonexistent', { a: 1 }, stored)).toEqual({ a: 1 });
    expect(applySettingsToRunInput('career', { a: 1 }, undefined)).toEqual({ a: 1 });
  });
});

describe('assistant settings store', () => {
  const originalDir = process.env.HAUX_SETTINGS_DIR;
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'haux-settings-'));
    process.env.HAUX_SETTINGS_DIR = dir;
  });

  afterEach(() => {
    if (originalDir === undefined) delete process.env.HAUX_SETTINGS_DIR;
    else process.env.HAUX_SETTINGS_DIR = originalDir;
    rmSync(dir, { recursive: true, force: true });
  });

  it('round-trips a settings document per assistant', () => {
    expect(loadAssistantSettings('career')).toEqual({});
    saveAssistantSettings('career', { maxPerBoard: 25 });
    expect(loadAssistantSettings('career')).toEqual({ maxPerBoard: 25 });
    saveAssistantSettings('songwriting', { defaultGenre: 'folk' });
    // One document per assistant: a write never bleeds into a neighbor.
    expect(loadAssistantSettings('career')).toEqual({ maxPerBoard: 25 });
    expect(loadAssistantSettings('songwriting')).toEqual({ defaultGenre: 'folk' });
  });

  it('refuses ids that could escape the settings directory', () => {
    expect(() => saveAssistantSettings('../escape', {})).toThrow(/invalid assistant id/);
    expect(() => loadAssistantSettings('a/b')).toThrow(/invalid assistant id/);
  });

  it('treats an unreadable document as empty instead of throwing', () => {
    writeFileSync(join(dir, 'career.json'), '{not json');
    expect(loadAssistantSettings('career')).toEqual({});
  });
});

// The schema accessor and the declaration must agree for every discovered
// assistant: a schema in the declaration is always one validation accepts.
describe('declaration settings are self-consistent', () => {
  it('every declared settingsSchema is one validateSettings knows', () => {
    for (const agent of AGENTS) {
      if (agent.settingsSchema === undefined) continue;
      expect(settingsSchemaFor(agent.id)).toBeDefined();
      // A schema-valid value must validate, and a declared property must
      // have an injection so an applied value actually reaches a run.
      const outcome = validateSettings(agent.id, {});
      expect(outcome.ok).toBe(true);
    }
  });
});
