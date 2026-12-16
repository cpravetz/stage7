// @ts-nocheck

import { Tool, SchemaRecord } from '../../../types';
import { createDeclarativeCodeSkill } from '../../../adk/code-skill-factory';
import { executiveResultSchema } from '../executive-contract';
import { LEADERSHIP_INPUT, LEADERSHIP_CONFIG, withUxMetadata } from './executive-leadership-advisory/schemas';
import { LEADERSHIP_PREAMBLE } from './executive-leadership-advisory/preamble';

/**
 * Leadership advisory.
 *
 * Every branch structures supplied material and nothing more. Assessments return null
 * ratings instead of invented scores, the coaching plan leaves per-session focus and
 * outcomes unset for the executive to complete, and the decision framework is not scored
 * because scoring needs a human judgement the skill cannot make. The only numbers computed
 * here are word and sentence counts derived from text the caller actually supplied.
 */
const leadershipAdvisory = createDeclarativeCodeSkill({
  id: 'executive-leadership-advisory',
  name: 'Leadership Advisory',
  description: 'Coaching plans, decision frameworks, leadership/EQ/presence assessments, communication analysis and coaching. All outputs derived from supplied input. Use focusArea to select.',
  domainKnowledge: 'Executive coaching, leadership assessment, decision frameworks, communication strategy',
  persistenceEnvVar: 'ASSISTANT_HOME',
  manifest: {
    persistenceEnv: 'ASSISTANT_HOME',
    executiveHome: 'ASSISTANT_HOME',
    ui: { view: 'leadership-advisory' },
  },
  configSchema: LEADERSHIP_CONFIG,
  inputSchema: LEADERSHIP_INPUT,
  outputSchema: executiveResultSchema('Leadership advisory results derived from supplied context and inputs'),
  triggers: [{ kind: 'user', phrase_examples: ['Coach me on leadership', 'Help me decide', 'Assess my leadership', 'Analyze communication'] }],
  isSkill: true,
  preamble: LEADERSHIP_PREAMBLE,
  async handler(input, ctx) {
    return leadershipAdvisoryHandler(input, ctx);
  },
});

const LEADERSHIP_ADVISORY: Tool = leadershipAdvisory;

LEADERSHIP_ADVISORY.configSchema = LEADERSHIP_CONFIG;
withUxMetadata(LEADERSHIP_ADVISORY.inputSchema as SchemaRecord);
if (LEADERSHIP_ADVISORY.configSchema) withUxMetadata(LEADERSHIP_ADVISORY.configSchema);

export { LEADERSHIP_ADVISORY };
