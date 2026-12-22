/**
 * The Policy Evaluator — a pure function over (grant, policy, op).
 *
 * Design decision D4: policy narrows grants, never widens. The evaluator
 * holds no state, touches no I/O, and is the same function the client may
 * run read-only for preflight hints; the server's verdict is authoritative.
 */
import type { FrictionPolicy, GrantLevel, GrantLock, RegionGrant, RiskTier } from '../protocol/index';
import { evaluateGrant } from '../protocol/index';

/** A tenant's policy: only narrowing knobs, by construction. */
export interface TenantPolicy {
  /** Patch ops the policy forbids outright (e.g. `delete_section`).
   * Per-op exclusion: only the named ops are refused — every other op
   * proceeds under the region's own grant (decision D4's example:
   * "act × none — policy can exclude ops (e.g. no delete_section)"). */
  deniedOps?: string[];
  /** Ops that may never auto-apply — they always land as proposals. */
  reviewTierOps?: string[];
  /** D10: the action risk tier at or above which a proposal escalates to
   * a human. Policy NARROWS, never widens: a lower tier escalates MORE
   * (tier `medium` escalates `medium`/`high`/`critical`), so a tenant may
   * tighten auto-approval by naming a tier below the shipped default, but
   * the effective tier never ranks above the default — the classifier
   * clamps a loosening attempt back to it. See risk.ts. */
  escalationTier?: RiskTier;
  /** D16.2: the adaptive-friction override valve. Deployment default;
   * a `policy_updated` event in the log overrides it (the fold applies
   * events in seq order, latest wins — replay-safe). Thresholds are
   * product tuning; the tighten-only clamp holds for every value. */
  frictionPolicy?: FrictionPolicy;
}

export type PolicyVerdict =
  | { verdict: 'allow' }
  /** The grant stands but auto-apply is suspended — lands as a proposal. */
  | {
      verdict: 'gate';
      reason: 'review_tier' | 'human_claim' | 'suggest_level';
      grantExpired?: true;
    }
  | { verdict: 'deny'; source: 'grant' | 'policy'; reason: string; grantExpired?: true };

/**
 * Narrow a grant through policy. The output level/lock are always ≤ the
 * input's: level only steps down (act → edit → suggest), lock only
 * tightens (none → soft → hard). Expiry is checked here too: an expired
 * grant falls back to suggest/none — the least-authority default (D4).
 *
 * deniedOps deliberately does NOT touch level or lock: it is a per-op
 * exclusion enforced in evaluatePatchPolicy, not a lock tightening —
 * hardening the lock on every region would refuse all ops and make the
 * per-op check unreachable.
 */
export function applyPolicyToGrant(
  grant: RegionGrant,
  policy: TenantPolicy | null,
  now: Date,
): { level: GrantLevel; lock: GrantLock } {
  let { level } = grant;
  const { lock } = grant;

  // Expiry first: an expired grant is the least-authority default.
  if (grantIsExpired(grant, now)) {
    return { level: 'suggest', lock: 'none' };
  }

  if (policy) {
    // Narrow level only downward.
    if (policy.reviewTierOps?.length && level === 'act') {
      level = 'edit';
    }
  }
  return { level, lock };
}

/**
 * Whether the grant's expiry has passed. Expiry releases the grant to the
 * suggest/none fallback by design — including a lapsed hard lock — which
 * is why callers must surface it (the engine's refusals and the fold's
 * Record annotation carry it; design: expiry never lapses silently).
 */
export function grantIsExpired(grant: RegionGrant, now: Date): boolean {
  return Boolean(grant.expiresAt) && new Date(grant.expiresAt!).getTime() <= now.getTime();
}

/**
 * Decide how an agent's patch proceeds. The caller runs the version and
 * region-hash checks only after this returns non-deny — lock beats
 * staleness by construction (design Sequence A guard variant).
 */
export function evaluatePatchPolicy(input: {
  grant: RegionGrant | null;
  policy: TenantPolicy | null;
  op: string;
  now: Date;
}): PolicyVerdict {
  const { grant, policy, op, now } = input;

  if (!grant) {
    return { verdict: 'deny', source: 'grant', reason: 'no grant on region' };
  }

  const { level, lock } = applyPolicyToGrant(grant, policy, now);
  const cell = evaluateGrant(level, lock);
  // Expiry is surfaced on every verdict it shaped — a lapsed hard lock
  // falls back to suggest/none, and that lapse must never be silent.
  const expiry = grantIsExpired(grant, now) ? { grantExpired: true as const } : {};

  if (cell.patchEffect === 'refused') {
    return {
      verdict: 'deny',
      source: 'grant',
      reason: `grant ${level}/${lock} refuses patches`,
      ...expiry,
    };
  }

  if (policy?.deniedOps?.includes(op)) {
    return { verdict: 'deny', source: 'policy', reason: `policy denies op ${op}`, ...expiry };
  }

  if (policy?.reviewTierOps?.includes(op)) {
    return { verdict: 'gate', reason: 'review_tier', ...expiry };
  }

  if (cell.patchEffect === 'proposed') {
    return {
      verdict: 'gate',
      reason: cell.suspendedByHumanClaim ? 'human_claim' : 'suggest_level',
      ...expiry,
    };
  }

  return { verdict: 'allow' };
}
