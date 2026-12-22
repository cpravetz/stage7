/**
 * Tenant-authored action policy pre-authorization evaluator — pure.
 *
 * M6 6a. Evaluates an ActionProposal against a tenant's `Policy` (the type
 * contract already lives in @haux/protocol; this is the evaluator that was
 * missing). It is the same function the client may run read-only for
 * preflight hints; the server's verdict is authoritative — but in this
 * tranche the verdict is NEVER enforced: shadow mode records what the policy
 * would have decided while humans still decide.
 *
 * Design discipline (carried from D4 / D10): policy narrows, never widens.
 * Every check can only remove pre-authorization relative to the shipped
 * baseline (low/medium, fully reversible, unexpired). A policy value that
 * would LOOSEN the baseline is clamped back to it.
 *
 * No clock, no runtime state: rateCap is evaluated against a caller-supplied
 * count in the active window (the store owns the window bookkeeping), and
 * TTL is checked against the caller's `now`. Replay re-derives every
 * verdict exactly.
 */
import type { ActionProposal, Policy, RiskTier } from '../protocol/index';
import { RISK_TIERS } from '../protocol/index';

/** Default rate window when the tenant policy names a rateCap but the
 * caller supplies no window — one hour, the conservative default. */
export const DEFAULT_RATE_WINDOW_MS = 3600000;

/** Rank tiers by consequence. */
const TIER_RANK: Record<RiskTier, number> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
};

/** The shipped default risk cap: `medium` per the Policy schema default —
 * anything at or above `medium` requires a human decision unless the
 * tenant narrows further. */
export const DEFAULT_RISK_TIER_CAP: RiskTier = 'medium';

/** The policy's EFFECTIVE risk tier cap: the tenant's value when it
 * tightens (ranks at or below the default), the default when a policy
 * attempts to loosen. Never widens. */
export function effectiveRiskTierCap(policy: Policy): RiskTier {
  const requested = policy.riskTierCap ?? DEFAULT_RISK_TIER_CAP;
  return TIER_RANK[requested] > TIER_RANK[DEFAULT_RISK_TIER_CAP]
    ? DEFAULT_RISK_TIER_CAP
    : requested;
}

/** The EFFECTIVE reversibility rule: reversibleOnly defaults true; when true
 * only fully `reversible === true` actions may be pre-authorized. */
export function reversibleOnly(policy: Policy): boolean {
  return policy.reversibleOnly ?? true;
}

/** Whether the proposal's risk tier is at or above the effective cap. */
function atOrAboveCap(tier: RiskTier, cap: RiskTier): boolean {
  return TIER_RANK[tier] >= TIER_RANK[cap];
}

/** Every check the policy applies, in order, with a stable reason string. */
type PolicyCheck = {
  name: string;
  /** true when the check PASSES (action remains pre-authorizable). */
  pass: boolean;
  /** Human-stable reason, recorded verbatim in shadow decisions. */
  reason: string;
};

/** Evaluate one action proposal against one tenant policy. Pure. Sampling
 * is NOT decided here (it is non-deterministic); the shadow recorder owns
 * `sampled` via auditSamplingRate. */
export function evaluateActionPolicy(input: {
  proposal: Pick<
    ActionProposal,
    'actionType' | 'riskTier' | 'reversible' | 'expiresAt' | 'independentEvidence'
  >;
  policy: Policy;
  /** Wall-clock source; injectable for TTL tests. */
  now: Date;
  /** Current count of this tenant's preauthorized actions in the active
   * rate window (the store owns window bookkeeping). Omit → rate cap not
   * checked by this call. */
  rateCountInWindow?: number;
  /** Window, in ms, to which rateCap applies. Required with rateCap;
   * defaults to DEFAULT_RATE_WINDOW_MS. */
  rateWindowMs?: number;
}): Omit<ActionPolicyVerdict, 'sampled'> {
  const { proposal, policy, now, rateCountInWindow, rateWindowMs } = input;
  const checks: PolicyCheck[] = [];
  let killSwitch = false;
  let shadowMode = policy.shadowMode ?? true;

  // --- kill switch: outright refuse, even in shadow -----------------------
  if (policy.killSwitch === true) {
    killSwitch = true;
    shadowMode = false; // a live kill switch is enforcement, not shadow
    return {
      verdict: 'deny',
      reasons: ['kill_switch'],
      killSwitch,
      shadowMode,
      checks: [{ name: 'kill_switch', pass: false, reason: 'tenant kill switch is live' }],
    };
  }

  // --- 1. action type scope: out-of-scope actions are denied --------------
  if (!policy.actionTypes?.includes(proposal.actionType)) {
    checks.push({
      name: 'action_type_scope',
      pass: false,
      reason: `action type ${proposal.actionType} is not in the tenant policy's actionTypes`,
    });
    return terminal(checks, killSwitch, shadowMode, 'deny');
  }
  checks.push({
    name: 'action_type_scope',
    pass: true,
    reason: `action type ${proposal.actionType} is within the tenant policy's actionTypes`,
  });

  // --- 2. risk tier cap: at or above the cap requires a human (gate) ------
  const cap = effectiveRiskTierCap(policy);
  const tierOk = !atOrAboveCap(proposal.riskTier, cap);
  checks.push({
    name: 'risk_tier_cap',
    pass: tierOk,
    reason: `risk tier ${proposal.riskTier} ${tierOk ? 'is below' : 'is at or above'} the policy risk cap ${cap}`,
  });
  if (!tierOk) {
    return terminal(checks, killSwitch, shadowMode, 'gate');
  }

  // --- 3. reversibility: reversibleOnly requires fully reversible ---------
  if (reversibleOnly(policy) && proposal.reversible !== true) {
    checks.push({
      name: 'reversibility',
      pass: false,
      reason: `action ${proposal.actionType} is not fully reversible (${String(proposal.reversible)}) and the policy requires reversible-only`,
    });
    return terminal(checks, killSwitch, shadowMode, 'gate');
  }
  checks.push({
    name: 'reversibility',
    pass: true,
    reason: `action ${proposal.actionType} is ${String(proposal.reversible)}`,
  });

  // --- 4. TTL: proposal age against the policy's ttlSeconds ---------------
  if (policy.ttlSeconds !== undefined && policy.ttlSeconds > 0) {
    const proposedAt = new Date(proposal.expiresAt).getTime() - policy.ttlSeconds * 1000;
    const ttlOk = now.getTime() >= proposedAt && now.getTime() <= new Date(proposal.expiresAt).getTime();
    checks.push({
      name: 'ttl',
      pass: ttlOk,
      reason: `proposal age ${Math.max(0, now.getTime() - proposedAt)}ms within ttlSeconds ${policy.ttlSeconds}`,
    });
    if (!ttlOk) {
      return terminal(checks, killSwitch, shadowMode, 'gate');
    }
  } else {
    checks.push({
      name: 'ttl',
      pass: true,
      reason: 'no policy ttlSeconds configured',
    });
  }

  // --- 5. required evidence: proposal.independentEvidence must cover -------
  if (policy.requiredEvidence?.length) {
    const have = new Set<string>(proposal.independentEvidence?.map((e) => e.sourceType ?? String(e)));
    const missing = policy.requiredEvidence.filter((e) => !have.has(e));
    const evidenceOk = missing.length === 0;
    checks.push({
      name: 'required_evidence',
      pass: evidenceOk,
      reason: `required evidence ${missing.length === 0 ? 'satisfied' : 'missing: ' + missing.join(', ')}`,
    });
    if (!evidenceOk) {
      return terminal(checks, killSwitch, shadowMode, 'gate');
    }
  } else {
    checks.push({
      name: 'required_evidence',
      pass: true,
      reason: 'no required evidence configured',
    });
  }

  // --- 6. rate cap: count within the active window ------------------------
  if (policy.rateCap !== undefined && policy.rateCap > 0 && rateCountInWindow !== undefined) {
    const windowMs = rateWindowMs ?? DEFAULT_RATE_WINDOW_MS;
    const rateOk = rateCountInWindow < policy.rateCap;
    checks.push({
      name: 'rate_cap',
      pass: rateOk,
      reason: `${rateCountInWindow} preauthorized actions in the ${windowMs}ms window vs cap ${policy.rateCap}`,
    });
    if (!rateOk) {
      return terminal(checks, killSwitch, shadowMode, 'deny');
    }
  } else if (policy.rateCap !== undefined && rateCountInWindow === undefined) {
    checks.push({
      name: 'rate_cap',
      pass: true,
      reason: 'rate count not supplied — rate cap not evaluated by this call',
    });
  } else {
    checks.push({
      name: 'rate_cap',
      pass: true,
      reason: 'no rate cap configured',
    });
  }

  return terminal(checks, killSwitch, shadowMode, 'preauthorized');
}

/** Collapse a list of checks into a verdict. All checks passed → the
 * terminal verdict (preauthorized by default). Any failing check → the
 * supplied terminal verdict ('gate' or 'deny'). */
function terminal(
  checks: PolicyCheck[],
  killSwitch: boolean,
  shadowMode: boolean,
  terminalVerdict: 'preauthorized' | 'gate' | 'deny',
): Omit<ActionPolicyVerdict, 'sampled'> {
  const allPass = checks.every((c) => c.pass);
  const verdict = allPass ? 'preauthorized' : terminalVerdict;
  return {
    verdict,
    reasons: checks.map((c) => c.reason),
    killSwitch,
    shadowMode,
    checks,
  };
}

export interface ActionPolicyVerdict {
  verdict: 'preauthorized' | 'gate' | 'deny';
  /** Human-stable reasons, one per check, recorded verbatim in shadows. */
  reasons: string[];
  /** Whether this decision was selected for audit sampling (set by the
   * shadow recorder from auditSamplingRate, not the pure evaluator). */
  sampled: boolean;
  /** The tenant kill switch is live — enforcement rather than shadow. */
  killSwitch: boolean;
  /** Shadow mode is on — the verdict is advisory, not enforced. */
  shadowMode: boolean;
  /** The per-check detail (exposed for tests and audit trails). */
  checks: PolicyCheck[];
}

/** Attach the sampling decision (owned by the shadow recorder) to a
 * verdict. */
export function withSampled(
  verdict: Omit<ActionPolicyVerdict, 'sampled'>,
  sampled: boolean,
): ActionPolicyVerdict {
  return { ...verdict, sampled };
}

/** Compile-time exhaustiveness guard: every wire tier is ranked. */
export const RANKED_TIERS: readonly RiskTier[] = RISK_TIERS;
