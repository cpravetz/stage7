import type { SpendLimitRefusalPayload } from '../config/spendLimits';
import type { MCPTool } from './mcp';

// ---------------------------------------------------------------------------
// Harness² types (as specified for learning enhancements)
// ---------------------------------------------------------------------------

export interface SynthesizedSkillRef {
  skillId: string;
  name: string;
  description?: string;
  source?: 'synthesized' | 'acquired' | 'authored';
  path?: string;
  hash?: string;
  createdAt?: Date;
  validatedAt?: Date;
  language?: 'bash' | 'python' | 'typescript' | 'javascript';
  metadata?: Record<string, unknown>;
}

export interface HeuristicEntry {
  id: string;
  rule: string;
  rationale?: string;
  confidence?: number;
  source?: 'experience' | 'distillation' | 'manual';
  appliedCount?: number;
  lastAppliedAt?: Date;
  metadata?: Record<string, unknown>;
  evidence?: string[];
  active?: boolean;
  ts?: string | Date;
  context?: string;
}

export interface AssistantHarness {
  version?: string;
  harnessVersion?: number;
  systemPrompt?: string;
  tools?: MCPTool[];
  skills?: SynthesizedSkillRef[];
  synthesizedSkills?: SynthesizedSkillRef[];
  /** Not consumed at runtime; distillation persists to the knowledge store. */
  heuristics?: HeuristicEntry[];
  heuristicsLog?: HeuristicEntry[];
  memory?: {
    episodic?: unknown[];
    semantic?: unknown[];
    working?: Record<string, unknown>;
  };
  subAgents?: Array<{
    id: string;
    role: string;
    capabilities?: string[];
    config?: Record<string, unknown>;
  }>;
  routing?: {
    strategy?: string;
    rules?: Array<Record<string, unknown>>;
    preferences?: Record<string, unknown>;
  };
  routingRules?: Record<string, unknown>;
  guardrails?: {
    policies?: string[];
    constraints?: string[];
    approvalRules?: Record<string, unknown>;
  };
  sandboxPolicy?: { timeoutMs: number; network: 'off' | 'restricted'; fs: 'ephemeral' };
  metadata?: Record<string, unknown>;
  history?: Array<{ version: string | number; snapshot: AssistantHarness; timestamp: Date; reason?: string }>;
  updatedAt?: Date;
}

export interface AssistantKnowledgeEntry {
  id: string;
  title: string;
  content: string;
  source?: string;
  tags?: string[];
  domain?: string;
}

/**
 * Which assistants an entry is offered to.
 * - `assistant`: owned by one assistant, returned only to that assistant.
 * - `shared`: offered to every assistant and agent.
 */
export type AssistantKnowledgeScope = 'assistant' | 'shared';

/**
 * Where the content came from.
 * - `authored`: committed as a file under services/worker-pool/knowledge/assistants.
 * - `acquired`: derived at runtime and stored back to the knowledge store.
 */
export type AssistantKnowledgeOrigin = 'authored' | 'acquired';

/** Shape of a knowledge entry as persisted in the artifacts documents store. */
export interface StoredKnowledgeEntry extends AssistantKnowledgeEntry {
  /** Owning assistant, or null for shared entries. */
  assistantId: string | null;
  scope: AssistantKnowledgeScope;
  origin: AssistantKnowledgeOrigin;
  /**
   * Distillation's confidence in an acquired entry (0-1, LLM-generated). A
   * ranking prior only — high-confidence acquired entries rank like tag
   * matches and surface as lessons in prompts. Absent on authored entries.
   */
  confidence?: number;
}

/**
 * A declarative external surface (OD-46 Part 1): an optional block in an
 * assistant's `assistant.json` that mounts an external embed panel in the
 * EntityWorkspace. Absent = no surface, no tab, no crash. Mounting is
 * configuration only — no assistant ids appear in frontend or service code.
 */
export interface AssistantSurfaceDeepLink {
  /** Query parameter the embed URL carries the deep-link value in. */
  param: string;
  /**
   * Value template. `{connectionId}` resolves at panel render from the
   * deployment's connection binding (e.g. `eng-auto-ingress-{connectionId}`).
   */
  value: string;
}

export interface AssistantSurface {
  /** Only `external-embed` exists today; the field future-proofs the schema. */
  type: 'external-embed';
  /** Tab label shown in the EntityWorkspace. */
  title: string;
  /** Env var key (in /config.json) holding the browser-reachable base URL. */
  baseUrlEnv: string;
  /** Query parameters selecting the embed mode (e.g. `{ embed: '1' }`). */
  embed?: { params?: Record<string, string> };
  deepLink?: AssistantSurfaceDeepLink;
  /** Whether a pop-out link to the standalone URL is offered. */
  popout?: boolean;
  /** Gateway probe path for reachability (e.g. `/api/gateway/surfaces/review/health`). */
  probe?: { path?: string };
  /** Connection binding key resolved from the deployment's connections map. */
  connection?: string;
}

export interface AssistantDefinition {
  id: string;
  tenantId: string;
  /** Owning user, recorded at creation for per-user LLM spend attribution. */
  ownerId?: string;
  name: string;
  description: string;
  systemPrompt: string;
  knowledge?: AssistantKnowledgeEntry[];
  transactionGuidance?: string[];
  tools: MCPTool[];
  metadata: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
  /** Optional Harness² — the optimizable surface. Absent for backward compat. */
  harness?: AssistantHarness;
  /** Optional declarative external surfaces (OD-46). Absent = no surface. */
  surfaces?: Record<string, AssistantSurface>;
}

export interface AssistantTemplate {
  id: string;
  name: string;
  description: string;
  category: string;
  systemPrompt: string;
  knowledge?: Array<{ id: string; title: string; content: string; source?: string }>;
  transactionGuidance?: string[];
  tools: MCPTool[];
  metadata: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
  /** Optional Harness² template. Absent for backward compat. */
  harness?: AssistantHarness;
}

export interface AssistantInstance {
  id: string;
  tenantId: string;
  templateId?: string;
  name: string;
  description: string;
  systemPrompt: string;
  knowledge?: Array<{ id: string; title: string; content: string; source?: string }>;
  transactionGuidance?: string[];
  tools: MCPTool[];
  metadata: Record<string, unknown>;
  status: 'active' | 'inactive' | 'error';
  runtimeConfig?: AssistantRuntimeConfig;
  memoryContext?: Record<string, unknown>;
  missionHistory?: Array<{ missionId: string; status: string; timestamp: string }>;
  createdAt: Date;
  updatedAt: Date;
  /** Optional Harness² — the optimizable surface. Absent for backward compat. */
  harness?: AssistantHarness;
}

export interface AssistantRuntimeConfig {
  assistantId: string;
  workerId: string;
  taskQueue: string;
  maxConcurrency: number;
  timeoutMs: number;
}

export interface AssistantExecutionResult {
  assistantId: string;
  success: boolean;
  output?: unknown;
  error?: string;
  tokensUsed?: number;
  durationMs?: number;
  /**
   * Present when the run was refused by the Brain's per-user spend gate — the
   * exact HTTP 429 contract body, preserved so callers (and the frontend)
   * can surface the limit-reached notice instead of a generic failure.
   */
  spendRefusal?: SpendLimitRefusalPayload;
}
