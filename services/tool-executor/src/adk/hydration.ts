/**
 * Hydration adapter registration (ADK_DEVELOPER_GUIDE.md §5.2).
 *
 * §5 described on-read hydration down to the chaining rule and stopped one step
 * short of the question an author actually has: *how does my adapter reach the
 * skill that reads the collection?* The answer this module implements is that it
 * does not reach it directly — there is no global registry to mutate, because an
 * Assistant folder is an immutable blueprint and a folder that registered into
 * shared mutable state would make one Assistant's adapters a runtime property of
 * another.
 *
 *   1. An Assistant's `index.ts` exports its adapters:
 *        export const supportHydration: HydrationAdapters = { tickets: [ADAPTER] }
 *   2. `bootstrap.ts` gathers every `<id>Hydration` export into a `HydrationRegistry`.
 *   3. The executor hands the chains to the sandbox runtime through
 *      `CodeExecutionOptions.runtime.hydration`, for the collections the Skill
 *      it is running can touch.
 *
 * The registry is keyed by collection name and the chains are sorted by
 * `toVersion`, so an adapter for v3 can be added beside the v2 one without
 * touching it, and two Assistants writing the same collection contribute to one
 * chain rather than overwriting each other.
 */

import {
  HydrationAdapter,
  HydrationRegistry,
  createHydrationRegistry,
  getAdapters,
  registerAdapters,
} from "./schema-version";

/** What an Assistant's `index.ts` exports under `<id>Hydration`. */
export type HydrationAdapters = Record<string, HydrationAdapter[]>;

const registry: HydrationRegistry = createHydrationRegistry();
/**
 * Adapter sets already merged. The registry is process state and `buildCatalog`
 * is not a once-per-process call — the tests and every caller that wants a fresh
 * catalog build one — so a second registration of the same chain is a no-op
 * rather than the duplicate-version error that would otherwise fail the second
 * `buildCatalog()` in a suite.
 */
const registered = new Set<string>();

/**
 * Register one Assistant's adapter set.
 *
 * Called by `bootstrap.ts` for every module it loads, so the wiring lives in one
 * place that already knows the Assistant set. Registration is additive: two
 * Assistants declaring adapters for the same collection both apply, and a
 * duplicate `toVersion` for one collection throws rather than silently winning.
 */
export function registerAssistantHydration(
  assistantId: string,
  adapters: HydrationAdapters | undefined,
): void {
  if (!adapters || typeof adapters !== "object") return;
  for (const [collectionName, chain] of Object.entries(adapters)) {
    if (!Array.isArray(chain) || chain.length === 0) continue;
    const sanitized = chain.filter(
      (adapter): adapter is HydrationAdapter =>
        !!adapter &&
        Number.isInteger(adapter.toVersion) &&
        typeof adapter.upgrade === "function",
    );
    if (sanitized.length === 0) continue;

    const key = `${assistantId}::${collectionName}::${sanitized
      .map((adapter) => adapter.toVersion)
      .join(",")}`;
    if (registered.has(key)) continue;

    // Already registered at the same version is a real collision; a repeat build
    // of this Assistant's own chain was handled by the key above.
    const existing = new Set(
      getAdapters(registry, collectionName).map((adapter) => adapter.toVersion),
    );
    const collision = sanitized.find((adapter) => existing.has(adapter.toVersion));
    if (collision) {
      throw new Error(
        `Assistant "${assistantId}" declares a hydration adapter for "${collectionName}" at version ${collision.toVersion}, ` +
          "which another Assistant already registered. One collection has one adapter chain; move the step into the folder that owns it.",
      );
    }
    registerAdapters(registry, collectionName, sanitized);
    registered.add(key);
  }
}

/** Every registered chain, for diagnostics (`GET /api/tool-executor/adk/hydration`). */
export function listHydration(): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  for (const [collectionName, adapters] of registry.adapters) {
    out[collectionName] = adapters.map((adapter) => adapter.toVersion);
  }
  return out;
}

/**
 * The chains a run needs.
 *
 * A Skill declares the collections it reads and writes with
 * `manifest.collections`. Narrowing to those matters beyond tidiness: the chains
 * are serialized into the sandbox on every run, and handing a tickets Skill the
 * clinical-record adapters would put another domain's code in its process for no
 * reason. A Skill that declares nothing gets every chain — hydration of an
 * unread collection is a no-op, and the alternative is a Skill whose reads skip
 * the upgrade because its author forgot a manifest field.
 */
export function hydrationForRun(declared?: unknown): HydrationRegistry {
  const scoped = createHydrationRegistry();
  const wanted = Array.isArray(declared)
    ? declared.filter(
        (entry): entry is string =>
          typeof entry === "string" && entry.trim() !== "",
      )
    : [];

  if (wanted.length === 0) {
    for (const [collectionName, adapters] of registry.adapters) {
      registerAdapters(scoped, collectionName, adapters);
    }
    return scoped;
  }

  for (const collectionName of wanted) {
    const adapters = registry.adapters.get(collectionName);
    if (adapters) registerAdapters(scoped, collectionName, adapters);
  }
  return scoped;
}
