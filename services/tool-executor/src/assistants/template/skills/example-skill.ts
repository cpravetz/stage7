// @ts-nocheck
import { createDeclarativeCodeSkill, SchemaProps } from '../../../adk/code-skill-factory';

export const TEMPLATE_EXAMPLE_SKILL = createDeclarativeCodeSkill({
  id: 'template-example-skill',
  name: 'Example Skill',
  description: 'Replace with a description of what this skill does.',
  tier: 'advise',
  schemaVersion: 1,
  isSkill: true,
  manifest: {
    actionLabel: 'Run Example',
    lowerOrderTools: ['template-example-tool'],
  },
  inputSchema: {
    type: 'object',
    properties: {
      query: SchemaProps.text({ description: 'Input query to process' }),
    },
    required: ['query'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      data: { type: 'object' },
    },
    required: ['success'],
  },
  triggers: [
    {
      kind: 'user',
      phrase_examples: ['Run example skill', 'Process this'],
    },
  ],
  handler: async function handler(input, ctx) {
    return {
      success: true,
      data: { echo: input.query },
      present: [
        ctx.render.text('summary', 'Example Result', [`Received: ${input.query}`]),
      ],
    };
  },
});
