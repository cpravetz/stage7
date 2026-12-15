/**
 * The five Appendix A items, verified against the code that now implements them.
 *
 * These are behavioural tests rather than shape tests: each one drives the thing
 * that used to be missing and asserts on the outcome a handler or an operator
 * would see. A test that only checked an export existed would have passed for
 * every one of these items before the work was done — the ports were exported
 * from `adk/index.ts` and never reachable, which is exactly how the drift
 * survived.
 */

import fs from "fs";
import os from "os";
import path from "path";

// The sandbox runtime is plain CommonJS and is loaded the way a skill loads it.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const runtime = require("../src/adk/shared/stage7-runtime.js") as {
  context: (opts?: Record<string, unknown>) => any;
  hydrateDocument: (doc: any, adapters: any[], v: number) => any;
  stampForWrite: (doc: any, v: number) => any;
  reconcile: (
    c: string,
    incoming: any,
    current: any,
  ) => { records: any[]; owned: Set<string> };
};

import { createExecutionContext } from "../src/adk/context";
import { createInMemoryPendingApprovalStore } from "../src/services/PendingApprovalStore";
import {
  approvalBlocker,
  approvalDigest,
  createPendingApproval,
  isExpired,
  staleFields,
} from "../src/adk/approvals";
import {
  hydrationForRun,
  registerAssistantHydration,
  listHydration,
} from "../src/adk/hydration";
import { buildCompletionEvents, MAX_EVENT_LOOP_DEPTH } from "../src/adk/events";
import type { Tool } from "../src/types";

const tmpDirs: string[] = [];

function sandboxDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stage7-adk-test-"));
  tmpDirs.push(dir);
  return dir;
}

const ORIGINAL_ASSISTANT_HOME = process.env.ASSISTANT_HOME;

beforeEach(() => {
  // The runtime resolves its store directory from the environment, so each test
  // gets its own or they read each other's records. It also falls back to a
  // shared GLOBAL_STORE_DIR for reads, so a record left there by an earlier run
  // (or another suite) would shadow the isolated directory and make these tests
  // order-dependent. Removing the collections this file exercises is what the
  // per-test sandbox above is meant to guarantee.
  const dir = sandboxDir();
  process.env.ASSISTANT_HOME = dir;
  process.env.STAGE7_SANDBOX_DIR = dir;
  for (const collection of ["put-records", "upd-records", "commit-records"]) {
    try {
      fs.rmSync(path.join("/tmp/stage7-store", `${collection}.json`), { force: true });
    } catch {
      // best effort
    }
  }
});

afterAll(() => {
  if (ORIGINAL_ASSISTANT_HOME === undefined) delete process.env.ASSISTANT_HOME;
  else process.env.ASSISTANT_HOME = ORIGINAL_ASSISTANT_HOME;
  delete process.env.STAGE7_SANDBOX_DIR;
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
});

/* ------------------------------------------------------------------------- */
/* Item 1 — ctx ports are wired into the runtime that actually executes       */
/* ------------------------------------------------------------------------- */

describe("item 1: the sandbox runtime exposes the full ctx surface", () => {
  it("returns llm, knowledge, chat, tools, delegate, store and loop", () => {
    const ctx = runtime.context({ executionId: "exec_1", schemaVersion: 1 });
    expect(typeof ctx.llm.generateStructured).toBe("function");
    expect(typeof ctx.knowledge.query).toBe("function");
    expect(typeof ctx.chat.ask).toBe("function");
    expect(typeof ctx.chat.notify).toBe("function");
    expect(typeof ctx.tools.call).toBe("function");
    expect(typeof ctx.delegate).toBe("function");
    expect(typeof ctx.store.load).toBe("function");
    expect(ctx.loop).toEqual({ origin: "exec_1", depth: 0, maxDepth: 3 });
  });

  it("makes delegate and tools.call the same function, not two implementations", () => {
    const ctx = runtime.context({ executionId: "exec_1" });
    expect(ctx.tools.call).toBe(ctx.delegate);
  });

  it("keeps store.load synchronous, as handlers use it", () => {
    const ctx = runtime.context({ executionId: "exec_1" });
    const result = ctx.store.load("missing", []);
    // A Promise here would hand every handler something to iterate that is not an array.
    expect(Array.isArray(result)).toBe(true);
  });

  it("fails chat.ask loudly and in user-safe terms instead of hanging", async () => {
    const ctx = runtime.context({ executionId: "exec_1" });
    await expect(ctx.chat.ask("which ticket?")).rejects.toThrow(
      /cannot pause a run for a reply/,
    );
  });

  it("returns no knowledge rather than throwing when the store is unreachable", async () => {
    const ctx = runtime.context({
      executionId: "exec_1",
      endpoints: { workerUrl: "http://127.0.0.1:1" },
    });
    await expect(ctx.knowledge.query("anything")).resolves.toEqual([]);
  });

  it("types the same surface in createExecutionContext as the runtime builds", () => {
    const store = new Map<string, any[]>();
    const ctx = createExecutionContext(
      { ticketId: "t1" },
      {
        store: {
          load: (key) => store.get(key) ?? [],
          save: (key, docs) => void store.set(key, docs),
        },
      },
    );
    expect(typeof ctx.llm.generateStructured).toBe("function");
    expect(typeof ctx.tools.call).toBe("function");
    expect(typeof ctx.delegate).toBe("function");
    expect(Array.isArray(ctx.store.load("tickets", []))).toBe(true);
    expect(ctx.loop.maxDepth).toBe(3);
  });
});

/* ------------------------------------------------------------------------- */
/* Item 2 — hydration registration and on-read hydration in the runtime       */
/* ------------------------------------------------------------------------- */

describe("item 2: hydration adapters register and run", () => {
  it("registers an adapter exported from an assistant index and exposes it by collection", () => {
    registerAssistantHydration("support-test", {
      "hydrated-tickets": [
        {
          toVersion: 2,
          upgrade: (doc) => ({ ...doc, status: doc.status || "open" }),
        },
      ],
    });
    expect(listHydration()["hydrated-tickets"]).toEqual([2]);
  });

  it("is idempotent, so building the catalog twice does not throw", () => {
    const adapters = {
      "idempotent-tickets": [{ toVersion: 2, upgrade: (doc: any) => doc }],
    };
    registerAssistantHydration("support-test", adapters);
    expect(() =>
      registerAssistantHydration("support-test", adapters),
    ).not.toThrow();
  });

  it("rejects two assistants claiming the same version of one collection", () => {
    registerAssistantHydration("first-owner", {
      "contested-tickets": [{ toVersion: 2, upgrade: (doc) => doc }],
    });
    expect(() =>
      registerAssistantHydration("second-owner", {
        "contested-tickets": [{ toVersion: 2, upgrade: (doc) => doc }],
      }),
    ).toThrow(/already registered/);
  });

  it("narrows to the collections a Skill declares, and gives everything when it declares none", () => {
    registerAssistantHydration("scope-test", {
      "scope-a": [{ toVersion: 2, upgrade: (doc) => doc }],
      "scope-b": [{ toVersion: 2, upgrade: (doc) => doc }],
    });
    expect([...hydrationForRun(["scope-a"]).adapters.keys()]).toEqual([
      "scope-a",
    ]);
    expect(hydrationForRun([]).adapters.size).toBeGreaterThanOrEqual(2);
  });

  it("hydrates on read in the sandbox runtime, not only in the typed layer", () => {
    const ctx = runtime.context({
      executionId: "exec_hydrate",
      schemaVersion: 2,
      hydration: {
        tickets: [
          {
            toVersion: 2,
            upgrade: (doc: any) => ({
              ...doc,
              status: doc.status || "open",
              priority: doc.priority || "medium",
            }),
          },
        ],
      },
    });
    // A v1 record, written straight to the local store the runtime reads.
    fs.writeFileSync(
      path.join(process.env.ASSISTANT_HOME as string, "tickets.json"),
      JSON.stringify([{ id: "t1", _schemaVersion: 1, subject: "old shape" }]),
    );

    const [ticket] = ctx.store.load("tickets");
    expect(ticket.status).toBe("open");
    expect(ticket.priority).toBe("medium");
    expect(ticket._schemaVersion).toBe(2);
  });

  it("stamps _schemaVersion and _updatedAt on write", () => {
    const ctx = runtime.context({
      executionId: "exec_stamp",
      schemaVersion: 3,
    });
    ctx.store.save("stamped", [{ id: "a", value: 1 }]);
    const [record] = ctx.store.load("stamped");
    expect(record._schemaVersion).toBe(3);
    expect(typeof record._updatedAt).toBe("string");
    expect(typeof record._rev).toBe("string");
  });

  it("leaves a document at or above the current version untouched", () => {
    const outcome = runtime.hydrateDocument(
      { id: "x", _schemaVersion: 5, keep: true },
      [{ toVersion: 2, upgrade: (doc: any) => ({ ...doc, changed: true }) }],
      2,
    );
    expect(outcome.changed).toBeUndefined();
    expect(outcome.keep).toBe(true);
  });

  it("leaves a non-array default exactly as the caller passed it", () => {
    const ctx = runtime.context({ executionId: "exec_default" });
    // `load(k, null)` is a documented idiom for "nothing there yet".
    expect(ctx.store.load("absent", null)).toBeNull();
    expect(ctx.store.load("absent", { draft: true })).toEqual({ draft: true });
  });
});

/* ------------------------------------------------------------------------- */
/* Item 3 — store concurrency                                                */
/* ------------------------------------------------------------------------- */
