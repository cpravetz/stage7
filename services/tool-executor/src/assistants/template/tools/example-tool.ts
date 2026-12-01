// @ts-nocheck
import { createDeclarativeCodeSkill, SchemaProps } from '../../../adk/code-skill-factory';

export const TEMPLATE_EXAMPLE_TOOL = createDeclarativeCodeSkill({
  id: 'template-example-tool',
  name: 'Example Tool',
  description: 'Replace with a description of what this lower-order tool does.',
  tier: 'advise',
  schemaVersion: 1,
  isSkill: false,
  inputSchema: {
    type: 'object',
    properties: {
      value: SchemaProps.text({ description: 'Value to transform' }),
    },
    required: ['value'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      data: { type: 'object' },
    },
    required: ['success'],
  },
  triggers: [],
  handler: async function handler(input, ctx) {
    return { success: true, data: { transformed: input.value } };
  },
});
