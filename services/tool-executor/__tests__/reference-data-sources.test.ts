import express, { Application } from 'express';
import request from 'supertest';
import fs from 'fs';
import os from 'os';
import path from 'path';

// OD-24 D1: the reference-data endpoint gains two sources over the canonical shared
// stores D2 introduced — `career-profiles` over profiles/<profileId>, and
// `scriptwriting-characters` over the per-script characters/<scriptId> rosters.
describe('reference-data sources for the converted record-ID fields (OD-24 D1)', () => {
  const app: Application = express();
  app.use(express.json());
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const toolsRouter = require('../src/routes/tools').default;
  app.use('/', toolsRouter);

  const ORIGINAL_ASSISTANT_HOME = process.env.ASSISTANT_HOME;
  let home = '';

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-reference-home-'));
    process.env.ASSISTANT_HOME = home;
  });

  afterEach(() => {
    if (ORIGINAL_ASSISTANT_HOME === undefined) delete process.env.ASSISTANT_HOME;
    else process.env.ASSISTANT_HOME = ORIGINAL_ASSISTANT_HOME;
    try {
      fs.rmSync(home, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  function writeProfile(profileId: string, profile: Record<string, unknown>): void {
    const dir = path.join(home, 'profiles');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${profileId}.json`), JSON.stringify(profile), 'utf-8');
  }

  describe('career-profiles source', () => {
    it('returns one option per saved profile, valued by profileId and labelled by name', async () => {
      writeProfile('default', {
        id: 'default',
        personal: { name: 'Ada Lovelace', headline: 'Systems thinker' },
        targetTitles: ['Engineer'],
      });
      writeProfile('second', {
        id: 'second',
        personal: { name: 'Grace Hopper', headline: 'Compiler pioneer' },
      });

      const response = await request(app)
        .get('/tools/reference-data/career-profiles')
        .expect(200);

      expect(response.body).toHaveProperty('success', true);
      expect(response.body.data.listings).toEqual([
        { value: 'default', label: 'Ada Lovelace' },
        { value: 'second', label: 'Grace Hopper' },
      ]);
    });

    it('falls back to the headline, then the profileId, when a profile has no name', async () => {
      writeProfile('headline-only', {
        id: 'headline-only',
        personal: { name: '', headline: 'Platform engineer' },
      });
      writeProfile('anonymous', {
        id: 'anonymous',
        personal: {},
      });

      const response = await request(app)
        .get('/tools/reference-data/career-profiles')
        .expect(200);

      expect(response.body.data.listings).toEqual([
        { value: 'anonymous', label: 'anonymous' },
        { value: 'headline-only', label: 'Platform engineer' },
      ]);
    });

    it('returns an empty list when no profiles exist, so the fields fall back to their default', async () => {
      const response = await request(app)
        .get('/tools/reference-data/career-profiles')
        .expect(200);

      expect(response.body).toHaveProperty('success', true);
      expect(response.body.data.listings).toEqual([]);
    });
  });

  describe('scriptwriting-characters source', () => {
    it('returns one option per saved character across every script roster, valued by name', async () => {
      const dir = path.join(home, 'characters');
      fs.mkdirSync(dir, { recursive: true });
      // The Scene, Beat & Dialogue Copilot's save shape: records keyed by
      // normalized name, one roster file per script id.
      fs.writeFileSync(
        path.join(dir, 'default.json'),
        JSON.stringify([
          { id: 'char_sarah', name: 'SARAH' },
          { id: 'char_marcus', name: 'MARCUS' },
        ]),
        'utf-8'
      );
      fs.writeFileSync(
        path.join(dir, 'pilot.json'),
        JSON.stringify([{ id: 'char_ally', name: 'THE ALLY' }]),
        'utf-8'
      );

      const response = await request(app)
        .get('/tools/reference-data/scriptwriting-characters')
        .expect(200);

      expect(response.body).toHaveProperty('success', true);
      expect(response.body.data.listings).toEqual([
        { value: 'SARAH', label: 'SARAH' },
        { value: 'MARCUS', label: 'MARCUS' },
        { value: 'THE ALLY', label: 'THE ALLY' },
      ]);
    });

    it('de-duplicates a character who appears in more than one script roster', async () => {
      const dir = path.join(home, 'characters');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'default.json'),
        JSON.stringify([{ id: 'char_sarah', name: 'SARAH' }]),
        'utf-8'
      );
      fs.writeFileSync(
        path.join(dir, 'pilot.json'),
        JSON.stringify([{ id: 'char_sarah_2', name: 'SARAH' }]),
        'utf-8'
      );

      const response = await request(app)
        .get('/tools/reference-data/scriptwriting-characters')
        .expect(200);

      expect(response.body.data.listings).toEqual([{ value: 'SARAH', label: 'SARAH' }]);
    });

    it('returns an empty list when no cast has been saved yet', async () => {
      const response = await request(app)
        .get('/tools/reference-data/scriptwriting-characters')
        .expect(200);

      expect(response.body).toHaveProperty('success', true);
      expect(response.body.data.listings).toEqual([]);
    });
  });
});

// The manifest audit for D1: every converted field carries its reference binding, and
// no record-ID field that should have converted is left as bare free text. The
// compiler embeds manifests verbatim, so auditing the source files is the audit.
describe('converted reference-select manifests (OD-24 D1)', () => {
  const repoRoot = path.join(__dirname, '..', '..', '..');

  function sourceOf(relative: string): string {
    return fs.readFileSync(path.join(repoRoot, relative), 'utf8');
  }

  it('binds the Resume & Template Manager id field to its own collection', () => {
    const src = sourceOf(
      'services/tool-executor/src/assistants/career/skills/career-resume-template-manager.ts'
    );
    const idBlock = src.slice(src.indexOf('id: {'), src.indexOf('name: {'));
    expect(idBlock).toContain("'x-referenceSource': 'career-resume-template-manager'");
    expect(idBlock).toContain("'x-referenceLabel': 'your saved resumes and templates'");
    // Per the spec there is deliberately no type filter: resumes and cover letters
    // are offered together, labelled by name.
    expect(idBlock).not.toContain('x-referenceFilter');
  });

  it('binds both profileId fields to the career-profiles source', () => {
    for (const file of [
      'services/tool-executor/src/assistants/career/skills/career-job-discovery-fit-ranking.ts',
      'services/tool-executor/src/assistants/career/skills/career-job-market-positioning-evaluator.ts',
    ]) {
      const src = sourceOf(file);
      expect(src).toContain("'x-referenceSource': 'career-profiles'");
      // The default fallback survives so an empty store still runs.
      expect(src).toContain("default: 'default'");
    }
  });

  it('binds the scene copilot characters field to the shared per-script cast source', () => {
    const src = sourceOf(
      'services/tool-executor/src/assistants/scriptwriting/skills/scene-beat-dialogue-copilot.ts'
    );
    expect(src).toContain("SchemaProps.referenceArray('scriptwriting-characters'");
    expect(src).toContain("'x-referenceValueField': 'name'");
  });
});
