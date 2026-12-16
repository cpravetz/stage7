// @ts-nocheck

import { Tool } from '../../../types';
import { createDeclarativeCodeSkill, createSchemaRecord, SchemaProps } from '../../../adk/code-skill-factory';
import { serPreambleData, serializePreamble } from '../../../adk/code-skill-factory/preamble-serializer';
import { restaurantResultSchema, RESTAURANT_SAFETY_BOUNDARY, RESTAURANT_PRESENT_SCHEMA } from '../restaurant-contract';
import {
  SAFETY_BOUNDARY,
  NL,
  LOW_PERFORMER_THRESHOLD,
  buildFailResponse,
  buildSuccessResponse,
  analyzeItems,
  computeSummary,
  buildReport,
  buildResultData,
} from './menu-engineering-helpers';

const RESTAURANT_MENU_ENGINEERING_COST_STRATEGIST_CONFIG = createSchemaRecord({
  defaultTargetMargin: SchemaProps.number({ description: 'Default target margin for pricing', default: 0.7 }),
  lowMenuHighlightThreshold: SchemaProps.number({ description: 'Score threshold below which items are flagged', default: 30 }),
});

const RESTAURANT_MENU_ENGINEERING_COST_STRATEGIST_INPUT = createSchemaRecord({
  itemIds: SchemaProps.stringArray({ description: 'Menu item identifiers' }),
  popularity: SchemaProps.object({}, { description: 'Popularity scores by item id (0-100)' }),
  profitability: SchemaProps.object({}, { description: 'Profitability ratios by item id (0-1)' }),
  ingredientCosts: SchemaProps.object({}, { description: 'Ingredient costs by name' }),
  sellingPrice: SchemaProps.number({ description: 'Current selling price' }),
  targetFoodCostPct: SchemaProps.number({ description: 'Target food cost percentage', default: 30 }),
  targetMargin: SchemaProps.number({ description: 'Target profit margin (0-1)', default: 0.7 }),
  competitorPrices: SchemaProps.object({}, { description: 'Competitor prices by item id' }),
  items: SchemaProps.objectArray(SchemaProps.object({ id: SchemaProps.text({ description: 'Item identifier' }) }), { description: 'Menu items with id and revenue' }),
  categories: SchemaProps.object({}, { description: 'Category assignments by item id' }),
  quantities: SchemaProps.object({}, { description: 'Ingredient quantities by name' }),
});

export const RESTAURANT_MENU_ENGINEERING_COST_STRATEGIST = createDeclarativeCodeSkill({
  id: 'restaurant-menu-engineering-cost-strategist',
  name: 'Restaurant Menu Engineering & Cost Strategist',
  description: 'Perform menu engineering analysis (BCG-style quadrant classification), food cost calculation, pricing optimization, and category mix analysis with deterministic cost-based computations.',
  persistenceEnvVar: 'ASSISTANT_HOME',
  inputSchema: RESTAURANT_MENU_ENGINEERING_COST_STRATEGIST_INPUT,
  outputSchema: restaurantResultSchema('Menu items with quadrant classification, food cost, margin, score, and low-performing recommendations'),
  triggers: [
    {
      kind: 'user',
      phrase_examples: [
        'Analyze menu profitability',
        'Check food costs',
        'Optimize menu pricing',
        'Classify menu items',
      ],
    },
  ],
  isSkill: true,
  domainKnowledge: 'Restaurant menu engineering, food cost analysis, pricing optimization, and category mix analysis',
  manifest: {
    configSchema: RESTAURANT_MENU_ENGINEERING_COST_STRATEGIST_CONFIG
  },
  preamble: [
    serPreambleData('SAFETY_BOUNDARY', SAFETY_BOUNDARY),
    serPreambleData('NL', NL),
    serPreambleData('LOW_PERFORMER_THRESHOLD', LOW_PERFORMER_THRESHOLD),
    serializePreamble([buildFailResponse, buildSuccessResponse, analyzeItems, computeSummary, buildReport, buildResultData]),
  ].join('\n'),
  handler: async function handler(input, ctx) {
    const itemIds = Array.isArray(input.itemIds) ? input.itemIds : [];
    const popularity = input.popularity || {};
    const profitability = input.profitability || {};

    if (!itemIds.length && !input.items) {
      return buildFailResponse('not-connected', 'Not connected: no menu items were supplied. Provide itemIds and popularity/profitability mappings, or an items array.', 'Input required');
    }

    const items = Array.isArray(input.items) ? input.items : itemIds.map((id) => ({ id, revenue: Number(popularity[id]) || 0, cost: Number(profitability[id]) || 0 }));
    const analyzed = analyzeItems(items, popularity, profitability);
    const summary = computeSummary(analyzed);
    const lines = buildReport(analyzed, summary, summary.lowPerformers);
    const resultData = buildResultData(analyzed, summary, summary.lowPerformers);
    return buildSuccessResponse(resultData, [{ id: 'report', title: 'Menu Analysis Summary', kind: 'text', body: lines.join('\n') }]);
  }
});
RESTAURANT_MENU_ENGINEERING_COST_STRATEGIST.configSchema = RESTAURANT_MENU_ENGINEERING_COST_STRATEGIST_CONFIG;