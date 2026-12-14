/**
 * Blueprint validation — the `npm run adk:validate` rules.
 *
 * Each rule below maps to a numbered item of the ADK implementation checklist,
 * so a failure names the rule it broke rather than just saying a folder looks
 * wrong. The validator is deliberately structural: it reads the built blueprint
 * and the source text, never executing a handler, so it can run in CI against a
 * folder nobody has deployed. It does exactly that: the `adk:validate` script
 * (`ts-node src/adk/cli.ts`) runs in CI on every push/PR that touches the
 * tool-executor or its assistants and fails the build on any error-level
 * finding; warnings are reported and do not block.
 *
 * Implementation lives in `./validate/`; this facade re-exports the original
 * surface so existing imports are unchanged.
 */

export type {
  RuleId,
  ValidationFinding,
  ValidationReport,
  RoutingEnumContext,
  EnvVarFinding,
} from './validate/types';

export { scanForEnvVars } from './validate/env-vars';
export { producibleEventIds, producibleEventIndex } from './validate/events-index';
export { validateBlueprint } from './validate/blueprint-validator';
export {
  declaresEmitEvent,
  referencedByCanonicalSkill,
} from './validate/skill-source';
export { secretFlaggingFindings } from './validate/secret-flagging';
export { formatReport } from './validate/format';
export {
  TEMPLATE_ASSISTANT_DIRNAME,
  ADK_OPTOUT_FILENAME,
  assistantDiscoveryFindings,
  formatAssistantDiscoveryFindings,
} from './validate/discovery';
