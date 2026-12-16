import { createHash } from 'node:crypto';
import { logger } from '@stage7/shared';
import type {
  AssistantHarness,
  HeuristicEntry,
  MCPTool,
  SynthesizedSkillRef,
} from '@stage7/shared';
import { ProbeExecutor, type ProbeSpec } from '../probeExecutor';

export type HarnessEditKind =
  | 'heuristic'
  | 'prompt'
  | 'skill'
  | 'tool'
  | 'guardrail'
  | 'memory'
  | 'routing'
  | 'sub-agent';

export interface HarnessPatch {
  version?: string;
  systemPrompt?: string;
  tools?: Array<Partial<MCPTool> & Record<string, unknown>>;
  skills?: Array<Partial<SynthesizedSkillRef> & Record<string, unknown>>;
  heuristics?: Array<Partial<HeuristicEntry> & Record<string, unknown>>;
  memory?: { episodic?: unknown[]; semantic?: unknown[]; working?: Record<string, unknown> };
  subAgents?: Array<Record<string, unknown>>;
  routing?: { strategy?: string; rules?: Array<Record<string, unknown>>; preferences?: Record<string, unknown> };
  guardrails?: { policies?: string[]; constraints?: string[]; approvalRules?: Record<string, unknown> };
  metadata?: Record<string, unknown>;
}

export interface HarnessEditCandidate {
  id: string;
  kind: HarnessEditKind;
  /** Why this edit is worth making. Carried into the evidence log. */
  rationale: string;
  /** A complete proposed harness. Mutually exclusive with `patch`. */
  harness?: AssistantHarness;
  /** A patch merged onto the current harness. */
  patch?: HarnessPatch;
  /** Skill ids the edit is scoped to. Empty means it applies to every skill. */
  affectedSkillIds?: string[];
  /**
   * The probe that decides whether the edit is admissible.
   *
   * Either an inline spec or the id of a registered probe. An inline spec is
   * only honoured for an assistant that has opted into inline probes, because
   * an inline spec is arbitrary code.
   */
  probe?: ProbeSpec;
  /** The id of a registered probe. */
  probeId?: string;
  /** Operator-facing confidence, recorded but never used as a gate. */
  confidence?: number;
}

/** What is known about a skill the harness can act through. */
export interface HarnessSkillFacts {
  id: string;
  confirmBeforeSend?: boolean;
  manifest?: Record<string, unknown>;
}

export interface HarnessGatePolicy {
  /** The skills this assistant can act through. */
  skills: HarnessSkillFacts[];
}

export type HarnessGateReason =
  | 'advisory-only'
  | 'ungated'
  | 'confirmation-required'
  | 'global-scope'
  | 'unresolved-scope';

export interface HarnessGateDecision {
  gated: boolean;
  requiresConfirmation: boolean;
  reason: HarnessGateReason;
  /**
   * How wide the edit is.
   *
   * `advisory` edits cannot change what the assistant does on the user's
   * behalf. `skill` edits change one identified skill. `global` edits change
   * something every skill reads — the prompt, the guardrails, the routing — so
   * every gated skill is in scope.
   */
  scope: 'advisory' | 'skill' | 'global';
  affectedSkillIds: string[];
  /** The author-set approval flag, per affected skill. */
  confirmBeforeSend: Record<string, boolean>;
}

export interface HarnessEditSpec {
  candidateId: string;
  kind: HarnessEditKind;
  rationale: string;
  /** A line diff of the harness before and after the edit. */
  diff: string;
  /** The paths the edit touches. */
  changedPaths: string[];
  /** The harness the edit would produce. */
  merged: AssistantHarness;
  gate: HarnessGateDecision;
  /** `advisory` edits cannot change what the assistant does on the user's behalf. */
  risk: 'advisory' | 'behavioral';
  /** Stable fingerprint of the diff, used to tie evidence to an edit. */
  diffHash: string;
}

export interface HarnessProbeEvidence {
  candidateId: string;
  probeId: string;
  kind: HarnessEditKind;
  rationale: string;
  ok: boolean;
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
  networkIsolation: 'enforced' | 'best-effort';
  diffHash: string;
  changedPaths: string[];
  gate: HarnessGateDecision;
  error?: string;
  validationError?: string;
  warnings: string[];
  decidedAt: string;
}

export interface HarnessComposeRequest {
  /** The harness as it stands today. */
  current: AssistantHarness;
  candidates: HarnessEditCandidate[];
  policy: HarnessGatePolicy;
  /** The user's approval for edits the gate holds. */
  confirmation?: boolean;
  /** Directories the probes must not write to. */
  productionRoots?: string[];
  /** Extra files materialised into every probe workspace. */
  fixtures?: Record<string, string>;
}

export interface HarnessComposeResult {
  /** The composed harness. Unchanged when nothing was applied. */
  harness: AssistantHarness;
  applied: boolean;
  /** Candidates whose probes passed and which were merged. */
  accepted: string[];
  /** Candidates whose probes passed but whose gate needs the user's approval. */
  pendingApproval: string[];
  /** Candidates that were refused, with the reason. */
  rejected: Array<{ candidateId: string; reason: string }>;
  evidence: HarnessProbeEvidence[];
  specs: HarnessEditSpec[];
  approvalRequired: boolean;
  reason: string;
}

export interface HarnessLearningSource {
  tenantId?: string;
  metadata?: Record<string, unknown>;
  harness?: AssistantHarness;
}

export interface HarnessLearningPolicy {
  enabled: boolean;
  tenantAllowed: boolean;
  reason: string;
}

/** The metadata key an assistant sets to opt into the loop. */
export const HARNESS_LEARNING_METADATA_KEY = 'learning';

