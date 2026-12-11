import type { SchemaRecord, SkillTrigger, Tool, WorkflowState } from '../types';

export type AssistantContextData = Record<string, unknown>;
export type AssistantConfigurationValues = Record<string, unknown>;
export type AssistantTool = Tool;
export type MaybePromise<T> = T | Promise<T>;

/**
 * Side-effect classification (OD-35 D7): what a run does outside its own
 * sandbox. Unlisted runs are treated as `external-side-effect` — the safe
 * default — so a Skill the author never classified is never re-attempted.
 */
export type ToolSideEffectClass = 'read' | 'idempotent-write' | 'external-side-effect';

export const TOOL_SIDE_EFFECT_CLASSES: readonly ToolSideEffectClass[] = [
  'read',
  'idempotent-write',
  'external-side-effect',
];

export const DEFAULT_TOOL_SIDE_EFFECT_CLASS: ToolSideEffectClass = 'external-side-effect';

/** The effective side-effect class of a Tool: the declared one, or the safe default. */
export function sideEffectClassOf(tool: Pick<Tool, 'sideEffectClass'>): ToolSideEffectClass {
  return tool.sideEffectClass ?? DEFAULT_TOOL_SIDE_EFFECT_CLASS;
}

export interface AssistantIdentity {
  id: string;
  name: string;
  description: string;
  version?: string;
}

export interface AssistantConfiguration<TValues extends AssistantConfigurationValues = AssistantConfigurationValues> {
  defaults: Readonly<TValues>;
  requiredKeys: readonly string[];
  validate?: (value: Readonly<TValues>) => string | undefined;
}

export interface AssistantConfigurationInput<TValues extends AssistantConfigurationValues = AssistantConfigurationValues> {
  defaults?: Partial<TValues>;
  requiredKeys?: readonly string[];
  validate?: (value: Readonly<TValues>) => string | undefined;
}

export interface AssistantContext<TData extends AssistantContextData = AssistantContextData> {
  productObject: string;
  objectId?: string;
  data: TData;
  version: number;
}

export interface AssistantContextResolution<TData extends AssistantContextData = AssistantContextData> {
  productObject?: string;
  objectId?: string;
  data?: Partial<TData>;
}

export interface AssistantContextPolicy<TData extends AssistantContextData = AssistantContextData> {
  objectKeys: readonly string[];
  extract?: (input: Record<string, unknown>) => AssistantContextResolution<TData> | undefined;
  validate?: (
    context: AssistantContext<TData>,
    input: Record<string, unknown>,
    current?: AssistantContext<TData>,
  ) => boolean | string;
  allowCrossObjectHandoff: boolean;
}

export interface AssistantContextPolicyInput<TData extends AssistantContextData = AssistantContextData> {
  objectKeys?: readonly string[];
  extract?: (input: Record<string, unknown>) => AssistantContextResolution<TData> | undefined;
  validate?: (
    context: AssistantContext<TData>,
    input: Record<string, unknown>,
    current?: AssistantContext<TData>,
  ) => boolean | string;
  allowCrossObjectHandoff?: boolean;
}

export interface AssistantContextResult<TData extends AssistantContextData = AssistantContextData> {
  valid: boolean;
  context?: AssistantContext<TData>;
  error?: string;
}

export interface ApprovalRequest {
  assistantId: string;
  toolId: string;
  toolName?: string;
  action: string;
  object?: string;
  scope: Record<string, unknown>;
  input: Record<string, unknown>;
  workflowState?: WorkflowState;
  dryRun?: boolean;
  confirmBeforeSend?: boolean;
}

export interface ApprovalSummary {
  toolName: string;
  toolId: string;
  action: string;
  object?: string;
  scope: Record<string, unknown>;
  confirmBeforeSend: boolean;
  requiresConfirmation: boolean;
  dryRun: boolean;
}

export type ApprovalSummaryFactory = (request: ApprovalRequest) => ApprovalSummary;

export interface ApprovalPolicy {
  requiresConfirmation: boolean | ((request: ApprovalRequest) => boolean);
  dryRunByDefault: boolean;
  allowedStates: readonly WorkflowState[];
  summarize: ApprovalSummaryFactory;
}

export interface ApprovalPolicyInput {
  requiresConfirmation?: boolean | ((request: ApprovalRequest) => boolean);
  dryRunByDefault?: boolean;
  allowedStates?: readonly WorkflowState[];
  summarize?: ApprovalSummaryFactory;
}

export type ApprovalDecision = 'pending' | 'approved' | 'rejected';

export interface ApprovalRecord {
  id: string;
  requestId: string;
  assistantId: string;
  toolId: string;
  action: string;
  object?: string;
  scope: Record<string, unknown>;
  actor: string;
  decision: ApprovalDecision;
  createdAt: Date;
}

export interface CreateToolParameters {
  id: string;
  name: string;
  description: string;
  type: Tool['type'];
  manifest?: Record<string, unknown>;
  inputSchema?: SchemaRecord;
  outputSchema?: SchemaRecord;
  configSchema?: SchemaRecord;
  reasoningConfig?: Record<string, unknown>;
  externalConfig?: Record<string, unknown>;
  triggers?: SkillTrigger[];
  /** Version of the input/config/output schemas; drives write stamping and read hydration. */
  schemaVersion?: number;
  /** Whether the runtime halts for confirmation before this Skill runs. */
  confirmBeforeSend?: boolean;
  isSkill?: boolean;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface AssistantPersistencePort<TState> {
  load(id: string): MaybePromise<TState | undefined>;
  save(id: string, state: TState): MaybePromise<void>;
  delete?(id: string): MaybePromise<boolean>;
  list?(): MaybePromise<Array<{ id: string; state: TState }>>;
}

export interface AssistantPersistencePolicy<TState> {
  port: AssistantPersistencePort<TState>;
  namespace: string;
  revisionLimit: number;
}

export interface AssistantRuntimeState<TContext extends AssistantContextData = AssistantContextData, TConfiguration extends AssistantConfigurationValues = AssistantConfigurationValues> {
  assistantId: string;
  context: AssistantContext<TContext>;
  configuration: Readonly<TConfiguration>;
  workflowState: WorkflowState;
  approvals: readonly ApprovalRecord[];
  updatedAt: Date;
}

export interface AssistantDefinition<TContext extends AssistantContextData = AssistantContextData, TConfiguration extends AssistantConfigurationValues = AssistantConfigurationValues> {
  id: string;
  name: string;
  description: string;
  version?: string;
  productObjects: readonly string[];
  skills: readonly Tool[];
  tools: readonly Tool[];
  configuration: AssistantConfiguration<TConfiguration>;
  contextPolicy: AssistantContextPolicy<TContext>;
  approvalPolicy: ApprovalPolicy;
  persistence: AssistantPersistencePolicy<AssistantRuntimeState<TContext, TConfiguration>>;
  metadata?: Record<string, unknown>;
}

export interface AssistantDefinitionParameters<TContext extends AssistantContextData = AssistantContextData, TConfiguration extends AssistantConfigurationValues = AssistantConfigurationValues> {
  identity: AssistantIdentity;
  productObjects: readonly string[];
  skills: readonly Tool[];
  tools?: readonly Tool[];
  configuration?: AssistantConfigurationInput<TConfiguration>;
  contextPolicy?: AssistantContextPolicyInput<TContext>;
  approvalPolicy?: ApprovalPolicyInput;
  persistence?: Partial<Omit<AssistantPersistencePolicy<AssistantRuntimeState<TContext, TConfiguration>>, 'port'>> & {
    port?: AssistantPersistencePort<AssistantRuntimeState<TContext, TConfiguration>>;
  };
  metadata?: Record<string, unknown>;
}
