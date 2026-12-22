/**
 * The Risk Classifier — a pure function over (proposal fields, tenant policy).
 *
 * Design D10: deterministic risk classification for ActionProposals. No
 * clock, no runtime state — event-sourced replay re-derives every decision,
 * so a classifier that read the wall clock or a live projection would make
 * replay disagree with history. The escalation threshold is tenant policy
 * (locked decision 1); the wire carries the tier, never the verdict.
 *
 * The existing patch-level auto-apply path (policy.ts / engine.ts) is
 * grant-edit-driven patch application, not action auto-approval — the two
 * stay mechanically distinct by design.
 */
import type { ActionProposal, RiskTier } from '../protocol/index';
import { RISK_TIERS } from '../protocol/index';
import type { TenantPolicy } from './policy';

/** The shipped default escalation tier: `high` keeps v0.6 behavior —
 * nothing auto-approves until a tenant opts into the D10 path. */
export const DEFAULT_ESCALATION_TIER: RiskTier = 'high';

/**
 * Rank tiers by consequence. A proposal is "below the tier" — eligible for
 * auto-approval — only when its tier ranks strictly under the tenant's
 * escalation tier; at or above escalates to a human.
 */
const TIER_RANK: Record<RiskTier, number> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
};

/** The classifier's verdict: the full decision, not just the tier. */
export type RiskClassification =
  | { verdict: 'auto_approve'; riskTier: RiskTier }
  | { verdict: 'escalate'; riskTier: RiskTier; reason: 'escalation_tier' | 'not_reversible' };

/** The policy's EFFECTIVE escalation tier: the tenant's value when it
 * tightens (ranks at or below the shipped default), the default when a
 * policy attempts to loosen. Exported because the gate-bypass suite's
 * oracle must share the production definition of "the tenant's escalation
 * tier" — a parallel re-derivation is exactly what the restatement forbids. */
export function effectiveEscalationTier(policy: TenantPolicy | null): RiskTier {
  const requested = policy?.escalationTier ?? DEFAULT_ESCALATION_TIER;
  return TIER_RANK[requested] > TIER_RANK[DEFAULT_ESCALATION_TIER]
    ? DEFAULT_ESCALATION_TIER
    : requested;
}

/**
 * Classify one action proposal.
 *
 * Pure over the proposal's own fields (the runtime's riskTier attestation,
 * the reversibility classification) and the tenant's policy. A proposal
 * auto-approves only when ALL of these hold:
 *
 * - its classified risk ranks strictly BELOW the tenant's escalationTier
 *   (at or above the tier escalates — the narrowed v0.6 invariant);
 * - it is fully `reversible` (the charter's "low-consequence, fully
 *   reversible operations"; `partial` and `false` escalate);
 * - it is not expired. Expiry is a status the fold and the broker's timer
 *   sweep own — a proposal that has lapsed is never eligible here, and
 *   the classifier's purity is why expiry is checked by the CALLER against
 *   the proposal's own `expiresAt` field, not by a clock in this function.
 *
 * The tier never widens: a lower tier escalates MORE, so a tenant may
 * tighten auto-approval below the shipped default, but a policy value that
 * would LOOSEN it (rank above `high`) is clamped back to the default —
 * the same narrowing discipline applyPolicyToGrant applies to grants.
 */
export function classifyRisk(
  proposal: Pick<ActionProposal, 'riskTier' | 'reversible' | 'expiresAt'>,
  policy: TenantPolicy | null,
): RiskClassification {
  const threshold = TIER_RANK[effectiveEscalationTier(policy)];
  const tier = TIER_RANK[proposal.riskTier];

  if (tier >= threshold) {
    return { verdict: 'escalate', riskTier: proposal.riskTier, reason: 'escalation_tier' };
  }
  if (proposal.reversible !== true) {
    // `partial` and `false` are not "fully reversible" — the charter's
    // auto-approve bound is consequence-bounded, not majority-reversible.
    return { verdict: 'escalate', riskTier: proposal.riskTier, reason: 'not_reversible' };
  }
  return { verdict: 'auto_approve', riskTier: proposal.riskTier };
}

/** Whether `tier` ranks at or above `escalationTier` — the escalation test
 * the gate-bypass suite restates, exported so tests and callers share one
 * definition of "at or above the tenant's escalation tier". */
export function isAtOrAboveTier(tier: RiskTier, escalationTier: RiskTier): boolean {
  return TIER_RANK[tier] >= TIER_RANK[escalationTier];
}

/** Compile-time exhaustiveness guard: every wire tier is ranked. */
export const RANKED_TIERS: readonly RiskTier[] = RISK_TIERS;
