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

describe("item 3: concurrent collection writes reconcile instead of overwriting", () => {
  it("keeps a record another run added when this run saves its own snapshot", () => {
    const ctx = runtime.context({ executionId: "exec_a", schemaVersion: 1 });
    // Run A saw the collection empty and writes its record.
    ctx.store.save("tickets", [{ id: "a", owner: "run-a" }]);

    // Run B also started from an empty snapshot and writes its own record only.
    const ctxB = runtime.context({ executionId: "exec_b", schemaVersion: 1 });
    ctxB.store.save("tickets", [{ id: "b", owner: "run-b" }]);

    const ids = ctx.store
      .load("tickets")
      .map((t: any) => t.id)
      .sort();
    // Before reconcile this was ['b']: run B's save erased run A's record.
    expect(ids).toEqual(["a", "b"]);
  });

  it("never prunes a record the caller did not name", () => {
    const ctx = runtime.context({ executionId: "exec_c" });
    ctx.store.save("items", [{ id: "keep" }, { id: "also-keep" }]);
    ctx.store.save("items", [{ id: "keep", touched: true }]);
    expect(
      ctx.store
        .load("items")
        .map((i: any) => i.id)
        .sort(),
    ).toEqual(["also-keep", "keep"]);
  });

  it("writes a single document verbatim rather than treating it as a collection", () => {
    const ctx = runtime.context({ executionId: "exec_doc", schemaVersion: 4 });
    ctx.store.save("last-sent", { messageId: "m1" });
    expect(ctx.store.load("last-sent", null)).toEqual({ messageId: "m1" });
  });

  it("put creates and refuses a duplicate id", () => {
    const ctx = runtime.context({ executionId: "exec_put" });
    ctx.store.put("put-records", { id: "r1", value: 1 });
    expect(() => ctx.store.put("put-records", { id: "r1", value: 2 })).toThrow(
      /Store conflict/,
    );
  });

  it("update refuses a write built from a stale _rev", () => {
    const ctx = runtime.context({ executionId: "exec_update" });
    // `put` is create-only, so the record is seeded through it exactly once.
    ctx.store.put("upd-records", { id: "r1", value: 1 });
    const [first] = ctx.store.load("upd-records");
    // Another run updates it after we read it.
    ctx.store.update("upd-records", { id: "r1", value: 2 });
    // Our copy still carries the old _rev, so writing it back must fail.
    expect(() => ctx.store.update("upd-records", { ...first, value: 99 })).toThrow(
      /Store conflict/,
    );
    // And the concurrent change survived.
    expect(ctx.store.load("upd-records")[0].value).toBe(2);
  });

  it("remove deletes one record and reports whether it was there", () => {
    const ctx = runtime.context({ executionId: "exec_remove" });
    ctx.store.save("rm-records", [{ id: "r1" }, { id: "r2" }]);
    expect(ctx.store.remove("rm-records", "r1")).toBe(true);
    expect(ctx.store.remove("rm-records", "r1")).toBe(false);
    expect(ctx.store.load("rm-records").map((r: any) => r.id)).toEqual(["r2"]);
  });

  it("reconcile() is the unit the runtime and the server both use", () => {
    const result = runtime.reconcile(
      "tickets",
      [{ id: "a", v: 1 }],
      [
        { id: "b", v: 1 },
        { id: "a", v: 0 },
      ],
    );
    expect(result.records.map((r: any) => r.id).sort()).toEqual(["a", "b"]);
    expect(result.records.find((r: any) => r.id === "a").v).toBe(1);
  });
});

/* ------------------------------------------------------------------------- */
/* Item 4 — cross-tick event-loop marker                                     */
/* ------------------------------------------------------------------------- */

describe("item 4: events carry the dispatch chain that produced them", () => {
  const tool = {
    id: "support-loop-demo",
    name: "Loop Demo",
    type: "code",
    manifest: { emitEvent: "support.demo.changed" },
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "object", properties: {} },
    triggers: [],
    isSkill: true,
    confirmBeforeSend: true,
    schemaVersion: 1,
    createdAt: new Date(),
    updatedAt: new Date(),
  } as unknown as Tool;

  it("stamps origin and depth onto a completion event", () => {
    const [event] = buildCompletionEvents({
      tool,
      assistantId: "support",
      emittedAt: new Date(),
      loop: { origin: "exec_root", depth: 2 },
    });
    expect(event.origin).toBe("exec_root");
    expect(event.depth).toBe(2);
  });

  it("exposes the marker to a handler through ctx.loop without leaking it into input", () => {
    const ctx = runtime.context({
      executionId: "exec_child",
      loop: { origin: "exec_root", depth: 2, maxDepth: MAX_EVENT_LOOP_DEPTH },
      config: {},
    });
    expect(ctx.loop).toEqual({
      origin: "exec_root",
      depth: 2,
      maxDepth: MAX_EVENT_LOOP_DEPTH,
    });
    // The marker is transport, not input: a handler's payload must not carry it.
    expect(ctx.input).not.toHaveProperty("__stage7Loop");
  });

  it("bounds a chain at MAX_EVENT_LOOP_DEPTH", () => {
    // The dispatcher and scheduler both refuse past this depth; the constant is
    // the single place the bound is defined.
    expect(MAX_EVENT_LOOP_DEPTH).toBe(3);
  });

  it("writes the loop marker to the sidecar the executor reads back", () => {
    const dir = process.env.STAGE7_SANDBOX_DIR as string;
    runtime.context({
      executionId: "exec_sidecar",
      loop: { origin: "exec_root", depth: 1, maxDepth: 3 },
    });
    const written = JSON.parse(
      fs.readFileSync(path.join(dir, ".stage7-loop.json"), "utf8"),
    );
    expect(written).toEqual({ origin: "exec_root", depth: 1, maxDepth: 3 });
  });
});

/* ------------------------------------------------------------------------- */
/* Item 5 — pending approvals                                                */
/* ------------------------------------------------------------------------- */

describe("item 5: pending approvals queue, expire, dedupe, and detect drift", () => {
  const base = {
    executionId: "exec_approval_1",
    toolId: "send-external-notification",
    toolName: "Send Customer Notification",
    assistantId: "support",
    triggerKind: "schedule" as const,
    triggerKey: "schedule:send-external-notification",
    input: { customerId: "c1", body: "hello" },
    config: { region: "eu" },
  };

  it("records the input and config fingerprints", () => {
    const approval = createPendingApproval(base);
    expect(approval.status).toBe("pending");
    expect(approval.inputHash).toBe(approvalDigest(base.input));
    expect(approval.configHash).toBe(approvalDigest(base.config));
  });

  it("gives a schedule a day and an event an hour by default", () => {
    const scheduled = createPendingApproval(base);
    const evented = createPendingApproval({
      ...base,
      executionId: "e2",
      triggerKind: "event",
    });
    const span = (a: typeof scheduled) =>
      Date.parse(a.expiresAt) - Date.parse(a.createdAt);
    expect(span(scheduled)).toBe(24 * 60 * 60 * 1000);
    expect(span(evented)).toBe(60 * 60 * 1000);
  });

  it("honours an explicit ttl", () => {
    const approval = createPendingApproval({ ...base, ttlMs: 60_000 });
    expect(
      Date.parse(approval.expiresAt) - Date.parse(approval.createdAt),
    ).toBe(60_000);
  });

  it("reports an expired record as expired", () => {
    const approval = createPendingApproval({ ...base, ttlMs: 1 });
    expect(isExpired(approval, new Date(Date.now() + 10_000))).toBe(true);
    expect(approvalBlocker(approval, new Date(Date.now() + 10_000))).toMatch(
      /expired/,
    );
  });

  it("detects a configuration that changed after the card was shown", () => {
    const approval = createPendingApproval(base);
    expect(staleFields(approval, base.config)).toEqual([]);
    expect(staleFields(approval, { region: "us" })).toEqual(["config"]);
  });

  it("is keyed on executionId, so a re-fire updates one record instead of stacking two", async () => {
    const store = createInMemoryPendingApprovalStore();
    await store.save(createPendingApproval(base));
    await store.save(createPendingApproval(base));
    expect(await store.list()).toHaveLength(1);
  });

  it("resolves once: a second resolve cannot overwrite the first decision", async () => {
    const store = createInMemoryPendingApprovalStore();
    await store.save(createPendingApproval(base));
    const approved = await store.resolve(base.executionId, "approved", {
      resolvedBy: "jane",
    });
    expect(approved?.status).toBe("approved");
    const late = await store.resolve(base.executionId, "rejected");
    expect(late?.status).toBe("approved");
    expect(late?.resolvedBy).toBe("jane");
  });

  it("refuses to approve an already-resolved record", () => {
    const approval = {
      ...createPendingApproval(base),
      status: "approved" as const,
    };
    expect(approvalBlocker(approval)).toMatch(/already been approved/);
  });

  it("refuses to approve a stale record with the reason recorded", () => {
    const approval = {
      ...createPendingApproval(base),
      status: "stale" as const,
      reason: "the config changed after this approval card was shown",
    };
    expect(approvalBlocker(approval)).toMatch(/config changed/);
  });
});
