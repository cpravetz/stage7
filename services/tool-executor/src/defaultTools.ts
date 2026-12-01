/**
 * The built-in tool set the runtime registers on boot.
 *
 * Extracted from the service entry point so the registration set has a single
 * named source of truth: `src/index.ts` registers whatever this returns, and
 * `__tests__/catalog-runtime-parity.test.ts` holds the catalog to the same set.
 * Keep it pure — no registry calls here, composition only.
 */

import { Tool } from './types';
import {
  careerSkills,
  productSkills,
  contentSkills,
  legalSkills,
  salesSkills,
  educationSkills,
  hrSkills,
  hrLowerOrderTools,
  executiveSkills,
  ctoSkills,
  hotelSkills,
  sportsSkills,
  eventSkills,
  marketingSkills,
  supportSkills,
  analyticsSkills,
  financeSkills,
  healthcareSkills,
  restaurantSkills,
  investmentSkills,
  songwritingSkills,
  songwritingLowerOrderTools,
  scriptwritingSkills,
} from './data/skills';
import {
  ctoCanonicalSkills,
  healthcareCanonicalSkills,
  restaurantCanonicalSkills,
  careerCanonicalSkills,
  hrCanonicalSkills,
} from './data/skills';
import {
  careerCanonicalExtendedSkills,
  careerCanonicalInternalTools,
} from './adk/career-canonical-extended';

export function buildDefaultTools(): Tool[] {
  const canonicalTools = [
    ...ctoCanonicalSkills,
    ...healthcareCanonicalSkills,
    ...restaurantCanonicalSkills,
    ...careerCanonicalSkills,
    ...careerCanonicalExtendedSkills,
    ...hrCanonicalSkills,
  ];

  const canonicalIds = new Set(canonicalTools.map((t) => t.id));

  const domainSkillArrays = [
    careerSkills,
    productSkills,
    contentSkills,
    legalSkills,
    salesSkills,
    educationSkills,
    hrSkills,
    // Lower-order reasoning tools that hr-screen-resume / hr-assess-candidate
    // delegate to via __execute_tool; unregistered targets fail mid-delegation.
    // Same pattern as songwritingLowerOrderTools below.
    hrLowerOrderTools,
    executiveSkills,
    ctoSkills,
    hotelSkills,
    sportsSkills,
    eventSkills,
    marketingSkills,
    supportSkills,
    analyticsSkills,
    financeSkills,
    healthcareSkills,
    restaurantSkills,
    investmentSkills,
    songwritingSkills,
    songwritingLowerOrderTools,
    scriptwritingSkills,
  ];

  const skillTools = domainSkillArrays.flatMap((arr) =>
    arr.filter((t) => !canonicalIds.has(t.id)),
  );

  // First-wins by id, mirroring the registration loop (`toolRegistry.get` skip):
  // a tool appearing in two arrays (career-interview-prep and career-advisory
  // ship in both a career domain array and the canonical set) registers once.
  const seen = new Set<string>();
  const allDefaults = [
    ...skillTools,
    ...canonicalTools,
    ...careerCanonicalInternalTools,
  ];
  return allDefaults.filter((tool) => {
    if (seen.has(tool.id)) return false;
    seen.add(tool.id);
    return true;
  });
}
