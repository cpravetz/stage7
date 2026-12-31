import express, { Application } from 'express';
import request from 'supertest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { requireTenantContext } from '@stage7/shared';
import { referenceOptions } from '../src/routes/tools/referenceData';

// OD-24 D1: the reference-data endpoint gained `career-profiles` over
// profiles/<profileId> and `scriptwriting-characters` over the per-script
// characters/<scriptId> rosters.
// OD-25 D6: the characters source is per-script (the cross-script aggregation
// of OD-24 is deliberately reversed — see the describe block below), reads the
// canonical skill-store layer first, and the save-then-select round-trip works
// without any special-case seeding.
describe('reference-data sources for the converted record-ID fields (OD-24 D1, OD-25 D6)', () => {
  const app: Application = express();
  app.use(express.json());
  // Production mounts every router behind this middleware, which is what turns
  // the gateway-stamped `x-stage7-user-id` header into the request's user. Without
  // it the owner-scoped sources silently read the ownerless deployment scope and
  // a scoping regression would look exactly like "no data yet".
  app.use(requireTenantContext());
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const toolsRouter = require('../src/routes/tools').default;
  app.use('/', toolsRouter);

  // A second app carrying the skill-store API next to the reference-data
  // endpoint, so a save-then-select round-trip can run against the real pair.
  const storeApp: Application = express();
  storeApp.use(express.json());
  storeApp.use(requireTenantContext());
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const skillStoreRouter = require('../src/routes/skill-store').default;
  storeApp.use('/skill-store', skillStoreRouter);
  storeApp.use('/', toolsRouter);

  const ORIGINAL_ASSISTANT_HOME = process.env.ASSISTANT_HOME;
  const ORIGINAL_SKILL_STORE_DIR = process.env.SKILL_STORE_DIR;
  let home = '';
  let storeDir = '';

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-reference-home-'));
    process.env.ASSISTANT_HOME = home;
    storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage7-reference-store-'));
    process.env.SKILL_STORE_DIR = storeDir;
  });

  afterEach(() => {
    if (ORIGINAL_ASSISTANT_HOME === undefined) delete process.env.ASSISTANT_HOME;
    else process.env.ASSISTANT_HOME = ORIGINAL_ASSISTANT_HOME;
    if (ORIGINAL_SKILL_STORE_DIR === undefined) delete process.env.SKILL_STORE_DIR;
    else process.env.SKILL_STORE_DIR = ORIGINAL_SKILL_STORE_DIR;
    for (const dir of [home, storeDir]) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
  });

  function writeProfile(profileId: string, profile: Record<string, unknown>): void {
    const dir = path.join(home, 'profiles');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${profileId}.json`), JSON.stringify(profile), 'utf-8');
  }

  it('returns selectable values for generic sources without leaking career listings into unrelated fields', async () => {
    const { writeSkillStoreRecord } = require('../src/services/skillStoreRecords');
    await writeSkillStoreRecord({ collection: 'assistant', key: 'listings/default', owner: 'user-a', data: [{ id: 'job', title: 'Wrong source' }] });
    await writeSkillStoreRecord({ collection: 'assistant', key: 'hotel-rooms', owner: 'user-a', data: [{ id: 'room-1', name: 'Suite', location: 'Floor 2' }] });
    const unrelated = await request(app).get('/tools/reference-data/hotel-rooms').set('x-stage7-user-id', 'user-a').expect(200);
    expect(unrelated.body.data.options).toEqual([{ value: 'room-1', label: 'Suite', detail: 'Floor 2' }]);
    const jobs = await request(app).get('/tools/reference-data/career-job-discovery-fit-ranking').set('x-stage7-user-id', 'user-a').expect(200);
    expect(jobs.body.data.options).toEqual([{ value: 'job', label: 'Wrong source' }]);
    expect(referenceOptions([{ title: 'Engineer', company: 'Acme', applyUrl: 'https://acme.test/job' }], 'title')).toEqual([{ value: 'Engineer', label: 'Engineer — Acme', url: 'https://acme.test/job' }]);
  });

  it('offers only matching cover-letter templates and honors legacy cover_letter kinds', async () => {
    const { writeSkillStoreRecord } = require('../src/services/skillStoreRecords');
    await writeSkillStoreRecord({ collection: 'assistant', key: 'templates', owner: 'user-a', data: [
      { id: 'letter', name: 'My letter', kind: 'cover_letter' },
      { id: 'resume', name: 'My resume', type: 'resume' },
    ] });
    const response = await request(app).get('/tools/reference-data/career-resume-template-manager')
      .set('x-stage7-user-id', 'user-a').query({ filter: 'type=cover-letter' }).expect(200);
    expect(response.body.data.options).toEqual([{ value: 'letter', label: 'My letter' }]);
  });

  describe('career-profiles source', () => {
    it('returns one option per saved profile, valued by profileId and labelled by name', async () => {
      // Seed where a real run writes (the profile is saved as the skill-store
      // record `profiles/<id>`); the raw-file probe is the last-resort fallback.
      // Writing `<home>/profiles/<id>.json` here would only exercise that
      // fallback — a shape the runtime does not produce — and would pass even if
      // the canonical read-through were broken.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { writeSkillStoreRecord } = require('../src/services/skillStoreRecords');
      // A profile is a single document, which the runtime saves with
      // `reconcile: false` (the document-save path); reconciling it as a
      // collection would collapse it to an empty array.
      await writeSkillStoreRecord({
        collection: 'assistant',
        key: 'profiles/default',
        data: { id: 'default', personal: { name: 'Ada Lovelace', headline: 'Systems thinker' }, targetTitles: ['Engineer'] },
        owner: 'user-a',
        reconcile: false,
      });
      await writeSkillStoreRecord({
        collection: 'assistant',
        key: 'profiles/second',
        data: { id: 'second', personal: { name: 'Grace Hopper', headline: 'Compiler pioneer' } },
        owner: 'user-a',
        reconcile: false,
      });

      const response = await request(app)
        .get('/tools/reference-data/career-profiles')
        .set('x-stage7-user-id', 'user-a')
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
    // Reversed on purpose (OD-25 D6): the OD-24 tests asserted one aggregated
    // option set across every script's roster. A cast list is per-script data,
    // and pooling every roster offered characters the active script never had,
    // so the source now requires the picker's declared script and returns only
    // that roster.
    it('returns only the declared script’s roster when the picker filters by scriptId', async () => {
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
        .query({ filter: 'scriptId=pilot' })
        .expect(200);

      expect(response.body).toHaveProperty('success', true);
      expect(response.body.data.listings).toEqual([
        { value: 'THE ALLY', label: 'THE ALLY' },
      ]);
    });

    it('returns an empty list when no script filter is declared, instead of pooling every roster', async () => {
      const dir = path.join(home, 'characters');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'pilot.json'),
        JSON.stringify([{ id: 'char_ally', name: 'THE ALLY' }]),
        'utf-8'
      );

      const response = await request(app)
        .get('/tools/reference-data/scriptwriting-characters')
        .expect(200);

      expect(response.body).toHaveProperty('success', true);
      expect(response.body.data.listings).toEqual([]);
    });

    it('returns an empty list for a script that has no saved cast', async () => {
      const response = await request(app)
        .get('/tools/reference-data/scriptwriting-characters')
        .query({ filter: 'scriptId=pilot' })
        .expect(200);

      expect(response.body).toHaveProperty('success', true);
      expect(response.body.data.listings).toEqual([]);
    });

    it('reads the canonical user-scoped roster the scene copilot actually writes (not the legacy raw file)', async () => {
      // The three tests above exercise the last-resort raw-file probe. This one
      // seeds the canonical `characters/<scriptId>` record under the run's user,
      // which is what `ctx.store.save` produces at runtime, and reads it as that
      // user. A regression in the canonical read-through fails here even though
      // the raw-file tests still pass.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { writeSkillStoreRecord } = require('../src/services/skillStoreRecords');
      await writeSkillStoreRecord({
        collection: 'assistant',
        key: 'characters/canonical-spec',
        data: [
          { id: 'char_sarah', name: 'SARAH' },
          { id: 'char_marcus', name: 'MARCUS' },
        ],
        owner: 'writer-1',
      });

      const response = await request(app)
        .get('/tools/reference-data/scriptwriting-characters')
        .set('x-stage7-user-id', 'writer-1')
        .query({ filter: 'scriptId=canonical-spec' })
        .expect(200);

      expect(response.body).toHaveProperty('success', true);
      expect((response.body.data.listings as Array<{ label: string }>).map((l) => l.label).sort())
        .toEqual(['MARCUS', 'SARAH']);

      // Another user's picker does not see this roster.
      const other = await request(app)
        .get('/tools/reference-data/scriptwriting-characters')
        .set('x-stage7-user-id', 'writer-2')
        .query({ filter: 'scriptId=canonical-spec' })
        .expect(200);
      expect(other.body.data.listings).toEqual([]);
    });

    // The work order's named acceptance test for D6: save a roster through the
    // skill-store API exactly the way the sandbox runtime does (path-encoded
    // key, wrapper record), then ask the picker for it. Nothing in the test
    // seeds files by hand — the record must be visible through the canonical
    // layer on the first read.
    it('save-then-select round-trip: a roster saved via the skill-store API is selectable with no special-case seeding', async () => {
      // The run's user rides the x-stage7-user-id header on both legs, the way
      // the gateway forwards it at runtime (OD-25 D2) — save and select must
      // land in the same user-scoped slice.
      const saved = await request(storeApp)
        .post('/skill-store/assistant/characters%2Fpilot')
        .set('x-stage7-user-id', 'user-1')
        .send({ data: [{ id: 'char_ally', name: 'THE ALLY' }] });
      expect(saved.status).toBe(201);
      expect(saved.body).toHaveProperty('success', true);

      const response = await request(storeApp)
        .get('/tools/reference-data/scriptwriting-characters')
        .set('x-stage7-user-id', 'user-1')
        .query({ filter: 'scriptId=pilot' })
        .expect(200);

      expect(response.body).toHaveProperty('success', true);
      expect(response.body.data.listings).toEqual([
        { value: 'THE ALLY', label: 'THE ALLY' },
      ]);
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
    // OD-25 D6: the picker narrows options to the cast of the script the form
    // is for — the manifest declares which sibling field holds the script id.
    expect(src).toContain("'x-referenceFilterField': 'scriptId'");
  });
});

// Cast provenance (OD-25 D6): the character roster is a user-data store — it
// exists only because a user saved a cast. A pre-built or example roster
// shipping in the repo would surface characters the user never entered, the
// exact complaint D6 fixes, so the audit below is encoded as a test: grep the
// manifests, seeds, and scaffold code for any character roster committed as
// content. (Character *names* inside generated prose or generation steering —
// the copilot's genre fallback, for instance — are not rosters and are fine.)
describe('no pre-built character roster ships in the repo (OD-25 D6)', () => {
  const repoRoot = path.join(__dirname, '..', '..', '..');

  // Every file that ships with the product and could carry a planted roster:
  // skill manifests and assistant code, seed data, and anything the setup or
  // scaffold writes into a fresh install.
  const auditGlobs = [
    'services/tool-executor/src/assistants/**/*.{ts,js,json}',
    'services/tool-executor/seed/**/*',
    'services/tool-executor/scaffold/**/*',
    'services/tool-executor/src/scaffold/**/*',
    'scripts/**/*',
    'setup.sh',
  ];

  function filesFor(pattern: string): string[] {
    // A glob star expanded by the shell is fine here: the audit is a grep over
    // the working tree at test time, exactly the check the work order names.
    const { execFileSync } = require('child_process') as { execFileSync: Function };
    let out: string;
    try {
      out = execFileSync('bash', ['-c', `compgen -G '${pattern}' 2>/dev/null || true`], {
        cwd: repoRoot,
        encoding: 'utf8',
      });
    } catch {
      return [];
    }
    return out.split('\n').filter(Boolean).filter((f) => fs.statSync(path.join(repoRoot, f)).isFile());
  }

  it('no manifest, seed, or scaffold file contains a saved character roster', () => {
    const offenders: string[] = [];
    for (const pattern of auditGlobs) {
      for (const file of filesFor(pattern)) {
        const content = fs.readFileSync(path.join(repoRoot, file), 'utf8');
        // A roster is an array of character records. Match a JSON/TS array
        // literal whose entries carry a character id next to a name — the save
        // shape `persistSubmission` writes and the reference source reads.
        const rosterPattern = /\[\s*(?:\{\s*[^[\]]{0,400}?'char_[A-Za-z0-9-]+'\s*[^[\]]{0,400}?name\s*:|[^[\]]{0,200}name\s*:\s*['"][A-Z][^[\]]{0,200}?'char_)/;
        if (rosterPattern.test(content)) offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });
});
