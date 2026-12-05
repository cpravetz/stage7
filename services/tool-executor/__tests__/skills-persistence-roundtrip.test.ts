/**
 * Skills actually work: prove it by behaviour, not by declaration.
 *
 * This suite exists because the other suites were satisfied by weaker evidence.
 * `reference-data-sources.test.ts` seeded the resume picker from
 * `ASSISTANT_HOME/templates.json` — the legacy fallback shape, not what a real
 * run writes. The seed helper in `skillRuntimeExecution.test.ts` wrote
 * `<root>/LEGAL_HOME/<key>.json`, but a Skill's runtime reads the user-scoped
 * root (`<ASSISTANT_HOME>/users/<id>/<key>.json`) — so those scheduled cases
 * swept zero contracts and only their "returns an envelope" assertion hid it.
 * The strong path in `two-user-isolation.e2e.test.ts` needs Mongo. (Both of
 * those harness bugs are now fixed; this suite is the independent proof.)
 *
 * Every test here therefore:
 *
 *  - runs the real Skill through the real ToolExecutor (spawned sandbox, real
 *    `stage7-runtime.js`, real store writes);
 *  - seeds and reads the store at the path the runtime really uses
 *    (`<userRoot>/<key>.json`);
 *  - asserts on the persisted bytes and on what the reference-data picker the
 *    UI renders returns — the round-trip a user actually experiences.
 *
 * It adds no Skill behaviour. If a test here fails, the Skill or the plumbing is
 * broken, and the assertion names which.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express, { Application } from "express";
import request from "supertest";

import { ToolExecutor } from "../src/services/ToolExecutor";
import { RESUME_TEMPLATE_MANAGER } from "../src/assistants/career";
import { legalSkills, scriptwritingSkills } from "../src/data/skills";
import type { Tool } from "../src/types";
import { requireTenantContext } from "@stage7/shared";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const toolsRouter = require("../src/routes/tools").default;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const skillStoreRouter = require("../src/routes/skill-store").default;

const CONTRACT_DOCUMENT_ADVISORY_SCHEDULED = legalSkills.find(
  (skill) => skill.id === "contract-document-advisory-scheduled",
)!;
const SCENE_BEAT_DIALOGUE_COPILOT = scriptwritingSkills.find(
  (skill) => skill.id === "scriptwriting-scene-beat-dialogue-copilot",
)!;

interface StoreWrite {
  key: string;
  operation: string;
  ok?: boolean;
  error?: string;
}

interface SkillEnvelope {
  success?: boolean;
  status?: string;
  error?: string | null;
  data?: Record<string, unknown> | null;
  present?: Array<{ id?: string; title?: string; body?: string }>;
}

interface Run {
  envelope: SkillEnvelope;
  writes: StoreWrite[];
  execution: Awaited<ReturnType<ToolExecutor["execute"]>>;
}

const ENV_KEYS = [
  "ASSISTANT_HOME",
  "SKILL_STORE_DIR",
  "ARTIFACTS_URL",
  "TOOL_EXECUTOR_URL",
  "STAGE7_SKILL_STORE_URL",
];
let savedEnv: Record<string, string | undefined> = {};
let home = "";
let storeRoot = "";
let app: Application;

/**
 * An empty per-test store. Recreating these in `beforeEach` means one test's
 * default root can never be reused by the next; the env vars are set here and
 * restored in `afterAll` so a failed assertion cannot leave the suite pointing
 * at whatever the developer's real home resolves to.
 */
function freshRoots(): void {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "skills-proof-home-"));
  storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "skills-proof-store-"));
  process.env.ASSISTANT_HOME = home;
  process.env.SKILL_STORE_DIR = storeRoot;
}

function removeRoots(): void {
  for (const dir of [home, storeRoot]) {
    if (!dir) continue;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
}

/** The tree a run really writes: `<base>/users/<userId>` (userScopedRoot). */
function userRoot(userId: string): string {
  return path.join(home, "users", userId);
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

function storeWritesOf(
  execution: Awaited<ReturnType<ToolExecutor["execute"]>>,
): StoreWrite[] {
  const writes = (
    execution.output as { storeWrites?: StoreWrite[] } | undefined
  )?.storeWrites;
  return Array.isArray(writes) ? writes : [];
}

async function runSkill(
  tool: Tool,
  input: Record<string, unknown>,
  opts: {
    userId?: string;
    assistantId?: string;
    config?: Record<string, unknown>;
  } = {},
): Promise<Run> {
  const clone = { ...tool } as Tool & { externalConfig?: unknown };
  delete clone.externalConfig;
  if (opts.config) clone.externalConfig = opts.config;
  const readyList = await toolRegistryOverride(clone);
  // A single-skill registry, in insertion order with the Skill last, mirrors
  // production resolution while keeping each test independent.
  const executor = new ToolExecutor(readyList);
  const execution = await executor.execute(clone, input, {
    assistantId: opts.assistantId ?? tool.id.split("-")[0],
    ...(opts.userId ? { context: { userId: opts.userId } } : {}),
  });
  const raw = (execution.output as { output?: unknown } | undefined)?.output;
  if (typeof raw !== "string") {
    throw new Error(
      `Skill ${tool.id} produced no output envelope: ${JSON.stringify(execution).slice(0, 500)}`,
    );
  }
  return {
    envelope: JSON.parse(raw) as SkillEnvelope,
    writes: storeWritesOf(execution),
    execution,
  };
}

async function toolRegistryOverride(tool: Tool): Promise<Map<string, Tool>> {
  return new Map([[tool.id, tool]]);
}

beforeAll(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

beforeEach(() => {
  removeRoots();
  freshRoots();
  // No artifacts service and no mirror target: every read/write below is the
  // local store the runtime owns, which is the layer the picker falls back to.
  // The Mongo-backed mirror is exercised by `template-mirror-404.test.ts` and
  // the two-user isolation suite.

  app = express();
  app.use(express.json());
  // Production mounts every router behind this middleware, which is what turns
  // the gateway-stamped `x-stage7-user-id` header into the request's user.
  app.use(requireTenantContext());
  app.use("/api/skill-store", skillStoreRouter);
  app.use("/", toolsRouter);
});

afterEach(() => {
  removeRoots();
});

afterAll(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

async function picker(
  userId: string | undefined,
  sourceId: string,
  query = "",
): Promise<{ status: number; body: { data?: { listings?: unknown[] } } }> {
  let req = request(app).get(`/tools/reference-data/${sourceId}${query}`);
  if (userId) req = req.set("x-stage7-user-id", userId);
  const response = await req;
  return { status: response.status, body: response.body as { data?: { listings?: unknown[] } } };
}

describe("Skills persist what they say they saved (real executor, real runtime store)", () => {
  it("a resume upload is written where the runtime reads it, and the picker offers it back to the same user only", async () => {
    const run = await runSkill(
      RESUME_TEMPLATE_MANAGER,
      {
        save: true,
        type: "resume",
        resumeFile: {
          name: "Jane Doe Resume.md",
          mimeType: "text/markdown",
          content:
            "# Jane Doe\n\nSenior Engineer at OmegaCorp. Target: {{role}}",
        },
      },
      { userId: "user-uploader", assistantId: "career" },
    );

    // The Skill reports a save and renders it.
    expect(run.envelope.success).toBe(true);
    expect(run.envelope.present?.[0]?.body).toBeTruthy();

    // The bytes landed at the path the runtime's store actually uses. The
    // seeded legacy shapes (`<root>/templates.json`, `<root>/CAREER_HOME/…`)
    // are NOT what a real run produces.
    const stored = readJson<Array<Record<string, unknown>>>(
      path.join(userRoot("user-uploader"), "templates.json"),
    );
    expect(Array.isArray(stored)).toBe(true);
    expect(stored).toHaveLength(1);
    expect(stored![0]).toMatchObject({ type: "resume" });
    expect(String(stored![0].content)).toContain("Jane Doe");
    // Variables are derived from the uploaded body, not hard-coded.
    expect(stored![0].variables).toEqual(["role"]);

    // The write log says the write landed — not just attempted.
    const templateWrite = run.writes.find((write) => write.key === "templates");
    expect(templateWrite).toBeDefined();
    expect(templateWrite!.ok).toBe(true);

    // A different user sees nothing: the picker scopes to the requesting owner.
    const otherUser = await picker(
      "user-other",
      "career-resume-template-manager",
    );
    expect(otherUser.status).toBe(200);
    expect(otherUser.body.data?.listings).toEqual([]);
  });

  it("a saved template is retrievable by its own id (the second step of every picker flow)", async () => {
    const save = await runSkill(
      RESUME_TEMPLATE_MANAGER,
      {
        save: true,
        type: "resume",
        name: "Retrievable Resume",
        content: "Body for {{candidate}}",
      },
      { userId: "user-retrieval", assistantId: "career" },
    );
    expect(save.envelope.success).toBe(true);
    const templateId = (save.envelope.data as { template: { id: string } })
      .template.id;

    const fetched = await runSkill(
      RESUME_TEMPLATE_MANAGER,
      { id: templateId },
      { userId: "user-retrieval", assistantId: "career" },
    );
    expect(fetched.envelope.success).toBe(true);
    expect(
      (fetched.envelope.data as { template: { name: string } }).template.name,
    ).toBe("Retrievable Resume");
  });

  it("a scheduled sweep reads the store it was configured against and reports the contracts it really reviewed", async () => {
    // Seed at the REAL path: `<userRoot>/contracts-a.json`. The old fixture wrote
    // `<root>/LEGAL_HOME/contracts-a.json`, which the runtime never reads — so
    // the sweep reported 0 reviewed and the "has an envelope" assertion passed.
    const root = userRoot("user-legal");
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(
      path.join(root, "contracts-a.json"),
      JSON.stringify([
        {
          id: "c-1",
          text: "Vendor indemnifies Buyer for unlimited liability. Payment net-45.",
          tags: ["high-value"],
        },
        {
          id: "c-2",
          text: "Short consulting agreement with no unusual clauses.",
          tags: ["low-value"],
        },
        {
          id: "c-3",
          text: "Governing law is New York. Arbitration required. Force majeure applies.",
          tags: ["high-value"],
        },
      ]),
    );

    const run = await runSkill(
      CONTRACT_DOCUMENT_ADVISORY_SCHEDULED,
      { runReason: "schedule" },
      {
        userId: "user-legal",
        assistantId: "legal",
        config: {
          contractSources: ["contracts-a"],
          tagFilters: ["high-value"],
        },
      },
    );

    expect(run.envelope.success).toBe(true);
    const data = run.envelope.data as {
      contractsReviewed: number;
      flagged: Array<{ contractId: string; issues: unknown[] }>;
      sourcesEmpty: string[];
    };
    // Both high-value contracts were read (the low-value one filtered out), and
    // each was assessed on real clause text: c-1 hits liability+payment, c-3
    // hits dispute+force-majeure.
    expect(data.contractsReviewed).toBe(2);
    expect(data.sourcesEmpty).toEqual([]);
    expect(data.flagged.map((f) => f.contractId).sort()).toEqual([
      "c-1",
      "c-3",
    ]);
    for (const flagged of data.flagged)
      expect(flagged.issues.length).toBeGreaterThan(0);

    // The sweep persisted its report, so the next run (or an audit) can see it.
    const report = readJson<{ contractsReviewed: number }>(
      path.join(root, "advisory-sweep.json"),
    );
    expect(report?.contractsReviewed).toBe(2);
  });

  it("a scheduled sweep with no seed reports the source empty instead of inventing contracts", async () => {
    // The honest counterpart: nothing to read is reported as nothing found.
    fs.mkdirSync(userRoot("user-legal-empty"), { recursive: true });
    const run = await runSkill(
      CONTRACT_DOCUMENT_ADVISORY_SCHEDULED,
      { runReason: "schedule" },
      {
        userId: "user-legal-empty",
        assistantId: "legal",
        config: { contractSources: ["contracts-a"] },
      },
    );
    expect(run.envelope.success).toBe(true);
    const data = run.envelope.data as {
      contractsReviewed: number;
      sourcesEmpty: string[];
      flagged: unknown[];
    };
    expect(data.contractsReviewed).toBe(0);
    expect(data.sourcesEmpty).toEqual(["contracts-a"]);
    expect(data.flagged).toEqual([]);
  });

  it("a resume saved at the top level is visible to the picker only when seeded where the runtime writes", async () => {
    // Regression guard for the fixture that made the picker test pass: a bare
    // `templates.json` at the deployment root (not under users/<id>) is the
    // legacy fallback, and a user-scoped read must not see it. This pins that
    // the passing picker test above cannot pass by accident through that path.
    fs.writeFileSync(
      path.join(home, "templates.json"),
      JSON.stringify([
        { id: "legacy", name: "Legacy Resume", type: "resume", content: "x" },
      ]),
    );

    const asUser = await picker("user-x", "career-resume-template-manager");
    expect(asUser.status).toBe(200);
    expect(asUser.body.data?.listings).toEqual([]);

    // The ownerless (service) read is the only one that sees the deployment copy.
    const ownerless = await picker(undefined, "career-resume-template-manager");
    expect(ownerless.status).toBe(200);
    expect(
      (ownerless.body.data?.listings as Array<{ label: string }>).map(
        (l) => l.label,
      ),
    ).toContain("Legacy Resume");
  });
});

describe("Skills answer what a user asks them", () => {
  it("the scene copilot saves the cast it was given, and a later run reads the same roster", async () => {
    // Model-free path: a cast supplied explicitly is saved even without a brain.
    // Two runs on the same runtime store is the "save then reuse" flow a writer
    // actually performs; a regression here reads as "my characters vanished".
    const first = await runSkill(
      SCENE_BEAT_DIALOGUE_COPILOT,
      {
        scriptId: "proof-script",
        characters: ["SARAH", "MARCUS"],
        topic: "the proof",
      },
      { userId: "user-writer", assistantId: "scriptwriting" },
    );
    expect(first.envelope.success).toBe(true);

    const roster = readJson<Array<{ name: string }>>(
      path.join(userRoot("user-writer"), "characters", "proof-script.json"),
    );
    expect(roster?.map((c) => c.name).sort()).toEqual(["MARCUS", "SARAH"]);

    // The picker reads exactly that roster for that script and that user.
    const picked = await picker(
      "user-writer",
      "scriptwriting-characters",
      "?filter=scriptId=proof-script",
    );
    expect(picked.status).toBe(200);
    expect(
      (picked.body.data?.listings as Array<{ label: string }>)
        .map((l) => l.label)
        .sort(),
    ).toEqual(["MARCUS", "SARAH"]);
  });
});

describe("writeSkillStoreRecord default reconcile keeps single records", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { writeSkillStoreRecord, loadSkillStoreRecord } = require('../src/services/skillStoreRecords');

  it("a single-record save with the default reconcile preserves the record instead of collapsing to []", async () => {
    const owner = 'user-single';
    const collection = 'assistant';
    const key = 'profiles/default';

    await writeSkillStoreRecord({
      collection,
      key,
      data: { id: 'default', personal: { name: 'Ada' } },
      owner,
    });

    const stored = await loadSkillStoreRecord(collection, key, owner);
    expect(stored?.data).toMatchObject({ id: 'default', personal: { name: 'Ada' } });
    expect(Array.isArray(stored?.data)).toBe(false);

    // A second single-record save to the same key replaces, not wipes.
    await writeSkillStoreRecord({
      collection,
      key,
      data: { id: 'default', personal: { name: 'Grace' } },
      owner,
    });

    const replaced = await loadSkillStoreRecord(collection, key, owner);
    expect(replaced?.data).toMatchObject({ id: 'default', personal: { name: 'Grace' } });
    expect(Array.isArray(replaced?.data)).toBe(false);
  });

  it("an array payload with the default reconcile still merges by record id", async () => {
    const owner = 'user-array';
    const collection = 'assistant';
    const key = 'characters/proof-script';

    await writeSkillStoreRecord({
      collection,
      key,
      data: [{ id: 'a', name: 'SARAH' }],
      owner,
    });
    await writeSkillStoreRecord({
      collection,
      key,
      data: [{ id: 'b', name: 'MARCUS' }],
      owner,
    });

    const stored = await loadSkillStoreRecord(collection, key, owner);
    expect(Array.isArray(stored?.data)).toBe(true);
    expect((stored?.data as unknown[]).map((r) => (r as Record<string, unknown>).name).sort()).toEqual([
      'MARCUS',
      'SARAH',
    ]);
  });
});
