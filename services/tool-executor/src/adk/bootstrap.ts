/**
 * Catalog bootstrap.
 *
 * This is the one place that knows how each Assistant's `index.ts` is wired.
 * Every other module — the validator CLI, the catalog, anything that needs the
 * full capability set — goes through `buildCatalog`, so there is a single
 * definition of what ships.
 *
 * `<id>Skills` is the Assistant's canonical capability set: the Skills that
 * mount an Overview panel. An Assistant that keeps its lower-order Tools in a
 * separate `<id>LowerOrderTools` export (rather than splicing them into
 * `<id>Skills`) has both arrays combined here, so the catalog always sees the
 * complete capability set. Which capability is canonical is declared per
 * capability by `isSkill` on the Tool itself, never by which array it happens
 * to sit in.
 */

import * as path from 'path';
import type { Tool } from '../types';
import {
  ASSISTANT_IDS,
  createCatalog,
  registerAssistant,
  type AssistantCatalog,
  type AssistantId,
} from './catalog';
import type { AssistantWorkflow } from './workflow-common';

import * as analytics from '../assistants/analytics';
import * as career from '../assistants/career';
import * as content from '../assistants/content';
import * as cto from '../assistants/cto';
import * as education from '../assistants/education';
import * as event from '../assistants/event';
import * as executive from '../assistants/executive';
import * as finance from '../assistants/finance';
import * as healthcare from '../assistants/healthcare';
import * as hotel from '../assistants/hotel';
import * as hr from '../assistants/hr';
import * as investment from '../assistants/investment';
import * as legal from '../assistants/legal';
import * as marketing from '../assistants/marketing';
import * as product from '../assistants/product';
import * as restaurant from '../assistants/restaurant';
import * as sales from '../assistants/sales';
import * as scriptwriting from '../assistants/scriptwriting';
import * as songwriting from '../assistants/songwriting';
import * as sports from '../assistants/sports';
import * as support from '../assistants/support';
import { registerAssistantHydration } from './hydration';

/**
 * Assistant id -> its module and workflow.
 *
 * Typed as a record over `AssistantId` rather than an array so that adding an
 * id to `ASSISTANT_IDS` without wiring its module here is a compile error, not a
 * silently missing Assistant at runtime.
 */
const REGISTRY: Record<AssistantId, { module: { [k: string]: unknown }; workflow: AssistantWorkflow }> = {
  analytics: { module: analytics, workflow: analytics.analyticsWorkflow },
  career: { module: career, workflow: career.careerWorkflow },
  content: { module: content, workflow: content.contentWorkflow },
  cto: { module: cto, workflow: cto.ctoWorkflow },
  education: { module: education, workflow: education.educationWorkflow },
  event: { module: event, workflow: event.eventWorkflow },
  executive: { module: executive, workflow: executive.executiveWorkflow },
  finance: { module: finance, workflow: finance.financeWorkflow },
  healthcare: { module: healthcare, workflow: healthcare.healthcareWorkflow },
  hotel: { module: hotel, workflow: hotel.hotelWorkflow },
  hr: { module: hr, workflow: hr.hrWorkflow },
  investment: { module: investment, workflow: investment.investmentWorkflow },
  legal: { module: legal, workflow: legal.legalWorkflow },
  marketing: { module: marketing, workflow: marketing.marketingWorkflow },
  product: { module: product, workflow: product.productWorkflow },
  restaurant: { module: restaurant, workflow: restaurant.restaurantWorkflow },
  sales: { module: sales, workflow: sales.salesWorkflow },
  scriptwriting: { module: scriptwriting, workflow: scriptwriting.scriptwritingWorkflow },
  songwriting: { module: songwriting, workflow: songwriting.songwritingWorkflow },
  sports: { module: sports, workflow: sports.sportsWorkflow },
  support: { module: support, workflow: support.supportWorkflow },
};

function skillsFor(id: AssistantId): Tool[] {
  const skills = REGISTRY[id].module[`${id}Skills`];
  if (!Array.isArray(skills)) {
    throw new Error(
      `Assistant "${id}" does not export a "${id}Skills" array. ` +
        'Every Assistant index must export its canonical capability set under that name.',
    );
  }
  const lowerOrder = REGISTRY[id].module[`${id}LowerOrderTools`];
  const combined = Array.isArray(lowerOrder) ? [...(skills as Tool[]), ...(lowerOrder as Tool[])] : (skills as Tool[]);
  // An Assistant that already splices its lower-order Tools into `<id>Skills`
  // and also exports them separately would otherwise register each twice.
  const seen = new Set<string>();
  return combined.filter((tool) => {
    if (seen.has(tool.id)) return false;
    seen.add(tool.id);
    return true;
  });
}

/**
 * Hydration adapters an Assistant exported, if it has any.
 *
 * The export name follows the same convention as `<id>Skills`: the folder owns
 * its adapters, `bootstrap.ts` only knows where to look. An Assistant that has
 * never changed a record shape exports nothing and gets an empty set, which is
 * correct rather than an error — most folders have nothing to hydrate.
 */
function hydrationFor(id: AssistantId): unknown {
  return REGISTRY[id].module[`${id}Hydration`];
}

/**
 * Register every Assistant's hydration adapters.
 *
 * Called once from `buildCatalog`. Registration is idempotent for a given folder
 * only in the sense that a duplicate version throws: the registry is process
 * state, so a second call with the same adapters would collide, which is the
 * signal that something is rebuilding the catalog unexpectedly.
 */
function registerHydration(): void {
  for (const id of ASSISTANT_IDS) {
    registerAssistantHydration(id, hydrationFor(id) as Parameters<typeof registerAssistantHydration>[1]);
  }
}

/**
 * Builds the catalog over every Assistant that ships.
 *
 * A folder that fails to load throws here rather than being skipped, so
 * `adk:validate` and the service agree on the same set.
 */
export function buildCatalog(): AssistantCatalog {
  const catalog = createCatalog();
  registerHydration();

  for (const id of ASSISTANT_IDS) {
    const { workflow } = REGISTRY[id];
    registerAssistant(catalog, {
      id,
      skills: skillsFor(id),
      productObject: workflow.productObject,
      flow: workflow.flow,
    });
  }

  return catalog;
}

/** Root of the Assistants folder, for tools that need to read it directly. */
export function assistantsRoot(): string {
  return path.join(__dirname, '..', 'assistants');
}
