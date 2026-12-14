import { SchemaRecord } from '../../../../types';
import { SchemaProps, createSchemaRecord } from '../../../../adk/code-skill-factory';

export function withUxMetadata(schema: SchemaRecord): SchemaRecord {
  const properties = schema.properties as Record<string, Record<string, unknown>> | undefined;
  if (!properties) return schema;
  Object.entries(properties).forEach(([key, property], index) => {
    if (!property || typeof property !== 'object') return;
    property.title = property.title || key.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase());
    property.order = typeof property.order === 'number' ? property.order : index + 1;
    property.hint = property.hint || property.description || 'See the tool documentation for details.';
  });
  return schema;
}

export const LEADERSHIP_INPUT = createSchemaRecord({
  // Labelled options: the stored values stay stable identifiers while the select
  // shows wording the user can act on. "Eq assessment" told the user nothing.
  focusArea: SchemaProps.select([
    { value: 'coaching', label: 'Coaching conversation' },
    { value: 'decision-framework', label: 'Work through a decision' },
    { value: 'leadership-assessment', label: 'Assess my leadership' },
    { value: 'eq-assessment', label: 'Assess my emotional intelligence' },
    { value: 'presence-analyzer', label: 'How I come across' },
    { value: 'communication-analyzer', label: 'Analyse something I wrote or said' },
    { value: 'communication-coach', label: 'Improve a draft message' },
  ], { description: 'What you want help with', required: true }),
  role: SchemaProps.text({ description: 'Current role' }),
  level: SchemaProps.text({ description: 'Seniority level' }),
  context: SchemaProps.text({ description: 'Additional context' }),
  strengths: SchemaProps.stringArray({ description: 'Known strengths' }),
  gaps: SchemaProps.stringArray({ description: 'Known development gaps' }),
  goals: SchemaProps.stringArray({ description: 'Goals' }),
  decision: SchemaProps.text({ description: 'Decision to analyze' }),
  options: SchemaProps.objectArray(SchemaProps.object({
    label: SchemaProps.text({}),
    description: SchemaProps.text({}),
  }), { description: 'Options to evaluate' }),
  criteria: SchemaProps.stringArray({ description: 'Decision criteria' }),
  competencies: SchemaProps.stringArray({ description: 'Competencies to assess' }),
  dimensions: SchemaProps.stringArray({ description: 'Dimensions to evaluate' }),
  text: SchemaProps.text({ description: 'Text to analyze', multiline: true }),
  transcript: SchemaProps.text({ description: 'Transcript', multiline: true }),
  message: SchemaProps.text({ description: 'Message to coach', multiline: true }),
  draft: SchemaProps.text({ description: 'Draft message', multiline: true }),
  channel: SchemaProps.text({ description: 'Communication channel' }),
  audience: SchemaProps.text({ description: 'Target audience' }),
  sessions: SchemaProps.objectArray(SchemaProps.object({
    topic: SchemaProps.text({}),
    description: SchemaProps.text({}),
  }), { description: 'Session data' }),
  topics: SchemaProps.stringArray({ description: 'Coaching topics' }),
  sessionCount: SchemaProps.integer({ description: 'Number of coaching sessions' }),
}, { required: ['focusArea'] });

export const LEADERSHIP_CONFIG = createSchemaRecord({
  executiveHome: SchemaProps.text({ description: 'Executive workspace path; defaults to ASSISTANT_HOME' }),
});
