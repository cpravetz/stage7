export type RuleId =
  | 'folder-isolation'
  | 'env-var-leak'
  | 'manifest-integrity'
  | 'knowledge-consolidated'
  | 'no-routing-enum'
  | 'explicit-isSkill'
  | 'overview-action'
  | 'collection-references'
  | 'secret-flagging'
  | 'schema-versioned'
  | 'native-triggers'
  | 'matchable-event-trigger'
  | 'unresolvable-event-id'
  | 'self-subscribing-event-trigger'
  | 'declared-emit-event-unreachable'
  | 'redundant-delegation-subscription'
  | 'unschedulable-cadence'
  | 'invalid-cron-expression'
  | 'emit-event-declared'
  | 'unreferenced-lower-order-tool'
  | 'assistant-list-drift'
  | 'invalid-side-effect-class';

export interface ValidationFinding {
  rule: RuleId;
  severity: 'error' | 'warning';
  assistantId: string;
  location: string;
  message: string;
}

export interface ValidationReport {
  assistantId: string;
  root: string;
  findings: ValidationFinding[];
  skillCount: number;
  canonicalCount: number;
  toolCount: number;
  ok: boolean;
}

export interface RoutingEnumContext {
  schema: unknown;
  path: string;
  skillId: string;
  assistantId: string;
  findings: ValidationFinding[];
}

export interface EnvVarFinding {
  name: string;
  file: string;
  line: number;
}

/** Internal adder shared by the per-rule validators; binds the assistant id. */
export type AddValidationFinding = (
  rule: RuleId,
  severity: 'error' | 'warning',
  location: string,
  message: string,
) => void;
