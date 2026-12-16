// @ts-nocheck

import { createDeclarativeCodeSkill, SchemaProps } from '../../../adk/code-skill-factory';
import { NARRATIVE_ARC_PACING_PREAMBLE } from './narrative-arc-pacing-evaluator/preamble';

const NARRATIVE_ARC_PACING_INPUT = {
  type: 'object',
  properties: {
    script: SchemaProps.textarea({ title: 'Script', description: 'Script text to evaluate for narrative structure and pacing', order: 1, hint: 'Paste the full script; scene headings, character cues and dialogue are parsed' }),
    format: SchemaProps.select(['script', 'film', 'video', 'podcast', 'presentation'], { title: 'Format', description: 'Script format', order: 2, default: 'script', hint: 'The deliverable format being evaluated' }),
    genre: SchemaProps.text({ title: 'Genre', description: 'Genre (e.g. drama, comedy, thriller, documentary)', order: 3, hint: 'Used in the header and stored with the evaluation' }),
    audience: SchemaProps.text({ title: 'Audience', description: 'Intended audience', order: 4, hint: 'Recorded on the report for review' }),
    targetDuration: SchemaProps.number({ title: 'Target Runtime', description: 'Target runtime in minutes', order: 5, minimum: 1, hint: 'Converts to a page target at 8 minutes per page' }),
    pageTarget: SchemaProps.number({ title: 'Page Target', description: 'Target page count used when no runtime is given', order: 6, minimum: 1, default: 110, hint: 'Standard feature screenplay length' }),
    scriptId: SchemaProps.text({ title: 'Script ID', description: 'Identifier of the script this evaluation belongs to', order: 7, hint: 'Loads the shared characters/<scriptId> cast the Scene Copilot persists, so the report can flag roster members the script never speaks' }),
  },
  required: ['script'],
};

const NARRATIVE_ARC_PACING_OUTPUT = {
  type: 'object',
  properties: {
    success: { type: 'boolean', description: 'Whether the evaluation completed successfully' },
    data: { type: 'object', description: 'Pacing metrics, parsed scene map, structural beat positions, flags, recommendations, and a formatted report' },
      present: {
      type: 'array',
      description: 'Pre-formatted, user-facing text blocks. This is how a skill controls its own layout without the renderer needing any knowledge of the skill.',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Stable identifier for the block' },
          title: { type: 'string', description: 'Optional heading shown above the block' },
          kind: { type: 'string', description: "How to interpret the body. Defaults to 'text'." },
          body: { type: 'string', description: 'Pre-formatted plain text, rendered verbatim with line breaks preserved' },
        },
        required: ['id', 'body'],
      },
    },
    error: { type: 'string', description: 'Validation or execution error message' },
  },
  required: ['success', 'present'],
};

export const NARRATIVE_ARC_PACING_EVALUATOR = createDeclarativeCodeSkill({
  id: 'scriptwriting-narrative-arc-pacing-evaluator',
  name: 'Narrative Arc & Pacing Evaluator',
  description: 'Parses a script into scenes with page positions, character presence, and dialogue ratios, places the five structural beats (opening, inciting incident, midpoint, climax, resolution) with a stated detection basis, flags pacing and formatting problems, and returns a formatted report with scored recommendations.',
  persistenceEnvVar: 'ASSISTANT_HOME',
  inputSchema: NARRATIVE_ARC_PACING_INPUT,
  outputSchema: NARRATIVE_ARC_PACING_OUTPUT,
  triggers: [
    { kind: 'user', phrase_examples: ['Evaluate the pacing of this script', 'Is this act two too slow', 'Recommend structural rewrites'] },
  ],
  domainKnowledge: 'Narrative structure, pacing analysis, story theory, genre conventions',
  isSkill: true,
  manifest: {},
  preamble: NARRATIVE_ARC_PACING_PREAMBLE,
  // The handler (serialized into the sandbox preamble) reads the shared
  // characters/<scriptId> cast via loadSharedCast; 'characters/' is the store key.
  handler: async function handler(input, ctx) {
    return mainHandler(input, ctx);
  },
});
