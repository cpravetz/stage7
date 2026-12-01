/**
 * Catalog ↔ runtime registration parity.
 *
 * `adk:validate` validates what `buildCatalog()` assembles; the service
 * registers what `buildDefaultTools()` composes. Those are two hand-maintained
 * lists, and when they drift the catalog advertises a Skill the runtime answers
 * "not registered" for (F1 in the Nov 2026 Skills validation sweep: hr's two
 * lower-order tools were validated but never registered, while the template
 * scaffold was in the catalog but deliberately absent from the runtime).
 *
 * This suite pins the invariant the other direction: every id the catalog
 * advertises must resolve to a runtime registration. The fix lives at the
 * source (register hr's lower-order tools; keep the template scaffold out of
 * the catalog), not in an allowlist here — an allowlist would just make the
 * drift official.
 */

import { buildCatalog } from '../src/adk/bootstrap';
import { allCatalogSkills } from '../src/adk/catalog';
import { buildDefaultTools } from '../src/defaultTools';

describe('catalog/runtime registration parity', () => {
  const catalogSkills = allCatalogSkills(buildCatalog());
  const runtimeIds = new Set(buildDefaultTools().map((t) => t.id));

  it('registers every catalog skill id at runtime', () => {
    const missing = catalogSkills
      .filter((t) => !runtimeIds.has(t.id))
      .map((t) => t.id)
      .sort();
    expect(missing).toEqual([]);
  });

  it('registers unique runtime ids (composition does not double-register)', () => {
    const runtimeIdList = buildDefaultTools().map((t) => t.id);
    expect(new Set(runtimeIdList).size).toBe(runtimeIdList.length);
  });

  it('registers the hr lower-order tools that hr wrappers delegate to', () => {
    // hr-screen-resume → hr-resume-screener, hr-assess-candidate →
    // hr-candidate-assessor, via __execute_tool: an unregistered target makes
    // the wrapper fail mid-delegation.
    expect(runtimeIds.has('hr-resume-screener')).toBe(true);
    expect(runtimeIds.has('hr-candidate-assessor')).toBe(true);
  });

  it('keeps the template scaffold out of the advertised catalog', () => {
    // src/assistants/template/ is the blueprint for scaffolding new Assistants
    // (placeholder content). It is not a live Assistant: the runtime has never
    // registered it, so the catalog must not advertise it either.
    const templateIds = catalogSkills
      .map((t) => t.id)
      .filter((id) => id.startsWith('template-'));
    expect(templateIds).toEqual([]);
  });
});
