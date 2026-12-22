/**
 * Shadow-mode policy recording — M6 6a.
 *
 * While a tenant's policy is in shadow mode it is evaluated but never
 * enforced. The recorder logs what the policy would have decided alongside
 * what the human actually did, and derives the agreement rate the H22 gate
 * reads before pre-authorization is ever enabled:
 *
 *   eligibleDecisions >= 500 && agreementRate >= 98% && ci95.lower >= 98%
 *
 * The 95% Wilson interval is required by the Charter — a point estimate
 * alone is not enough to open the gate.
 *
 * Pure over its inputs (caller-supplied `now`), replay-exact. The in-memory
 * implementation is the default; production wires a durable store behind the
 * same interface.
 */
import type { ActionPolicyVerdict } from './policyEvaluator';

export type HumanVerdict = 'approve' | 'reject' | 'auto_approved';

export interface ShadowDecision {
  decisionId: string;
  tenantId: string;
  proposalId: string;
  actionType: string;
  /** What the tenant policy would have decided (advisory in shadow). */
  policyVerdict: ActionPolicyVerdict['verdict'];
  /** What the human actually did — null until the human decides. */
  humanVerdict: HumanVerdict | null;
  /** The policy's per-check reasons, recorded verbatim. */
  reasons: string[];
  killSwitch: boolean;
  shadowMode: boolean;
  /** Selected for audit sampling (auditSamplingRate). */
  sampled: boolean;
  recordedAt: string;
}

export interface AgreementMetrics {
  /** Shadow-recorded decisions whose human verdict is known. */
  eligibleDecisions: number;
  /** Policy and human concurred (both preauthorize/approve, or both gate/deny/reject). */
  agreements: number;
  agreementRate: number;
  /** 95% Wilson score interval — the Charter requires the lower bound to
   * clear the threshold, not just the point estimate. */
  ci95: { lower: number; upper: number };
  /** The H22 gate: 500+ eligible decisions, >=98% agreement, and the
   * lower 95% bound >= 98%. */
  meetsH22Gate: boolean;
}

/** The H22 gate thresholds. */
export const H22_GATE = {
  minEligibleDecisions: 500,
  minAgreementRate: 0.98,
  minCiLower: 0.98,
} as const;

/** 95% Wilson score interval lower/upper bounds for a binomial proportion. */
export function wilsonCI95(agreements: number, n: number): { lower: number; upper: number } {
  if (n === 0) return { lower: 0, upper: 0 };
  const p = agreements / n;
  const z = 1.959963984540054; // 95% two-sided
  const zn2 = z * z / n;
  const center = (p + z * z / (2 * n)) / (1 + zn2);
  const halfWidth =
    (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / (1 + zn2);
  return { lower: Math.max(0, center - halfWidth), upper: Math.min(1, center + halfWidth) };
}

/** Whether one shadow decision counts as agreement between policy and human. */
function concurs(policyVerdict: ActionPolicyVerdict['verdict'], humanVerdict: HumanVerdict): boolean {
  const policyProceeds = policyVerdict === 'preauthorized';
  const humanProceeds = humanVerdict === 'approve' || humanVerdict === 'auto_approved';
  return policyProceeds === humanProceeds;
}

export interface RecordShadowDecisionInput {
  tenantId: string;
  proposalId: string;
  actionType: string;
  /** The pure evaluator's verdict (sampling not yet attached). */
  verdict: Omit<ActionPolicyVerdict, 'sampled'>;
  /** Whether this decision was selected for audit sampling. */
  sampled: boolean;
  humanVerdict: HumanVerdict | null;
  now: () => string;
}

export interface PolicyShadowRecorder {
  /** Log one shadow decision — what the policy would say and what the
   * human did. Never enforces; recording only. */
  recordShadowDecision(input: RecordShadowDecisionInput): Promise<ShadowDecision>;
  /** Update the human verdict on an already-recorded decision (the human
   * decides after the policy was shadow-evaluated). Idempotent. */
  setHumanVerdict(
    tenantId: string,
    decisionId: string,
    humanVerdict: HumanVerdict,
  ): Promise<void>;
  /** Agreement metrics for the H22 gate, tenant-scoped. */
  agreementMetrics(tenantId: string): Promise<AgreementMetrics>;
  /** The raw shadow decisions for a tenant, newest first (audit trail). */
  listDecisions(tenantId: string): Promise<ShadowDecision[]>;
}

export class InMemoryPolicyShadowRecorder implements PolicyShadowRecorder {
  private readonly decisions = new Map<string, ShadowDecision>();
  private readonly tenantDecisions = new Map<string, string[]>(); // tenantId -> decisionId[]

  async recordShadowDecision(input: RecordShadowDecisionInput): Promise<ShadowDecision> {
    const decisionId = `shadow-${String(Date.now())}-${Math.random().toString(36).slice(2, 9)}`;
    const decision: ShadowDecision = {
      decisionId,
      tenantId: input.tenantId,
      proposalId: input.proposalId,
      actionType: input.actionType,
      policyVerdict: input.verdict.verdict,
      humanVerdict: input.humanVerdict,
      reasons: [...input.verdict.reasons],
      killSwitch: input.verdict.killSwitch,
      shadowMode: input.verdict.shadowMode,
      sampled: input.sampled,
      recordedAt: input.now(),
    };
    this.decisions.set(decisionId, decision);
    const ids = this.tenantDecisions.get(input.tenantId) ?? [];
    ids.push(decisionId);
    this.tenantDecisions.set(input.tenantId, ids);
    return decision;
  }

  async setHumanVerdict(
    tenantId: string,
    decisionId: string,
    humanVerdict: HumanVerdict,
  ): Promise<void> {
    const decision = this.decisions.get(decisionId);
    if (!decision) {
      throw new Error(`unknown shadow decision ${decisionId}`);
    }
    if (decision.tenantId !== tenantId) {
      throw new Error(`decision ${decisionId} does not belong to tenant ${tenantId}`);
    }
    decision.humanVerdict = humanVerdict;
  }

  async agreementMetrics(tenantId: string): Promise<AgreementMetrics> {
    const ids = this.tenantDecisions.get(tenantId) ?? [];
    const decisions = ids.map((id) => this.decisions.get(id)).filter(
      (d): d is ShadowDecision => d !== undefined,
    );
    const eligible = decisions.filter((d) => d.humanVerdict !== null);
    const agreements = eligible.filter((d) =>
      concurs(d.policyVerdict, d.humanVerdict!),
    ).length;
    const rate = eligible.length === 0 ? 0 : agreements / eligible.length;
    const ci = wilsonCI95(agreements, eligible.length);
    return {
      eligibleDecisions: eligible.length,
      agreements,
      agreementRate: rate,
      ci95: ci,
      meetsH22Gate:
        eligible.length >= H22_GATE.minEligibleDecisions &&
        rate >= H22_GATE.minAgreementRate &&
        ci.lower >= H22_GATE.minCiLower,
    };
  }

  async listDecisions(tenantId: string): Promise<ShadowDecision[]> {
    const ids = this.tenantDecisions.get(tenantId) ?? [];
    return ids
      .map((id) => this.decisions.get(id))
      .filter((d): d is ShadowDecision => d !== undefined)
      .sort((a, b) => (b.recordedAt ?? '').localeCompare(a.recordedAt ?? ''));
  }
}
