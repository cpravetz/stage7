/**
 * The Friction Rule — core's deterministic riskTier→frictionType floor
 * (v0.8 D16.1).
 *
 * The Action Gate header and the broker's walls have always contracted that
 * "core owns the riskTier→frictionType rule" — v0.7 shipped the contract
 * without the rule: friction was whatever the runtime declared at propose
 * time, and the fold hardcoded `'none'` for run-ingested proposals. This
 * module is the rule.
 *
 * Purity contract (the same discipline as classifyRisk, risk.ts): no
 * clock, no runtime state, no I/O. The fold re-derives every friction
 * verdict on replay, so the rule may depend only on its arguments.
 *
 * The tighten-only clamp (the friction analogue of the never-widens
 * escalation clamp): the runtime-declared `frictionType` is the BASELINE
 * FLOOR. The rule may raise the effective requirement, never lower it —
 * no policy, no context signal, and no future rule extension can drop
 * friction below what the runtime declared. v0.12 (D-4): `two_factor` is
 * removed from the vocabulary until a real second factor exists — the
 * rule can never introduce what the schema no longer carries.
 */
import type { ActionProposal, FrictionType, RiskTier } from '../protocol/index';
import { FRICTION_TYPES } from '../protocol/index';
import { isAtOrAboveTier, effectiveEscalationTier } from './risk';
import type { TenantPolicy } from './policy';

/** Rank of a friction type in enforcement order. */
const FRICTION_RANK: Record<FrictionType, number> = Object.fromEntries(
  FRICTION_TYPES.map((f, i) => [f, i]),
) as Record<FrictionType, number>;

/** The stricter of two friction requirements — the rule's only combination
 * operator. Exported so the broker's wall shares one definition of
 * "stronger" instead of restating the rank (no-oracle-duplication). */
export function strongestFriction(a: FrictionType, b: FrictionType): FrictionType {
  return FRICTION_RANK[a] >= FRICTION_RANK[b] ? a : b;
}

/**
 * The shipped deterministic tier floor: the minimum friction the rule
 * demands for a proposal at each risk tier, before any tightening.
 *
 * Calibration is deliberately conservative — v0.7-behavior-preserving
 * below `critical` (where every runtime-declared value already ranks at
 * or above the floor, so the shipped rule changes nothing for existing
 * producers). Tightening this table is product tuning for D16.2's
 * adaptive layer, never a security relaxation (the clamp only ever
 * tightens, so the table can only move up).
 */
export const TIER_FRICTION_FLOOR: Readonly<Record<RiskTier, FrictionType>> = {
  low: 'none',
  medium: 'none',
  high: 'none',
  critical: 'diff_confirmation',
};

/**
 * The irreversibility floor (v0.12 P0-5, decision D-4): an IRREVERSIBLE
 * proposal (`reversible === false`) decided by a human requires the
 * highest shipped friction control — `parameter_reentry` — whatever its
 * tier or declared baseline. The Visual Language's friction rule (§4):
 * irreversible items always require the highest friction control for
 * their risk tier; with `two_factor` removed (D-4), that control is
 * parameter re-entry, and unlike the old deferred `two_factor` pass-
 * through it has real broker enforcement (walls.ts). A partially
 * reversible proposal is not irreversible — the tier floors and the
 * escalation coupling govern it, unchanged.
 */
export const IRREVERSIBLE_FRICTION_FLOOR: FrictionType = 'parameter_reentry';

/**
 * One human approval in the fold's reviewer-behavior counters (D16.2).
 * Raw log facts only — the adaptive rule interprets them against policy;
 * the fold never decides. An auto-approval produces no observation (no
 * human behavior happened). The measurement fields are advisory and may
 * be absent; a missing measurement never fires a signal.
 */
export interface ReviewerApprovalObservation {
  readonly proposalId: string;
  readonly actionType: string;
  readonly riskTier: RiskTier;
  /** Client-measured time the human spent at the decision surface. */
  readonly latencyMs?: number;
  /** Client-measured decision-direction overrides, as reported on the
   * approval event; the fold accumulates them across the window. */
  readonly overrideCount?: number;
}

/**
 * Context the rule reads — everything beyond the proposal's own fields.
 * The D16.1 rule reads only `humanApproval`; D16.2's adaptive layer reads
 * the fold-derived reviewer counters.
 */
export interface FrictionContext {
  /**
   * Whether a human is (or will be) the deciding approver. The friction
   * floors bind the HUMAN path only: an auto-approval (D10) has no human
   * at the Gate to pass a control, so raising its requirement would make
   * the policy-owned path fail-closed at the broker for no reason. The
   * fold sets this from the approval event's provenance. An auto-approval
   * (or an unknown provenance) carries exactly the runtime's baseline.
   */
  readonly humanApproval?: boolean;
  /**
   * Fold-derived reviewer-behavior counters (D16.2): the recent human
   * approvals, oldest first. Raw observations — the adaptive rule below
   * does the interpreting.
   */
  readonly counters?: {
    readonly recentApprovals?: readonly ReviewerApprovalObservation[];
  };
}

/**
 * D16.2 adaptive defaults — product tuning, not security. The clamp only
 * ever tightens, so no threshold here can weaken the wall; a tenant
 * changes these through the frictionPolicy valve (policy_updated).
 *
 * `latencyCollapseMs` is deliberately NOT the H7 <2s decay floor: that
 * corpus number is a measurement and stays measurement-only (never an
 * enforcement trigger on the human path). The default sits below it, and
 * the signal it feeds is a RUN of collapsed approvals — volume alone,
 * however fast, never fires anything.
 */
export const ADAPTIVE_FRICTION_DEFAULTS = {
  latencyCollapseMs: 1000,
  collapseRun: 3,
  rubberStampRun: 3,
  rubberStampWindow: 4,
  overrideThreshold: 3,
} as const;

/** Resolved valve thresholds for one verdict. */
interface ResolvedValve {
  readonly latencyCollapseMs: number;
  readonly collapseRun: number;
  readonly rubberStampRun: number;
  readonly rubberStampWindow: number;
  readonly overrideThreshold: number;
}

function resolveValve(policy: TenantPolicy | null): ResolvedValve {
  const valve = policy?.frictionPolicy;
  return {
    latencyCollapseMs: valve?.latencyCollapseMs ?? ADAPTIVE_FRICTION_DEFAULTS.latencyCollapseMs,
    collapseRun: valve?.collapseRun ?? ADAPTIVE_FRICTION_DEFAULTS.collapseRun,
    rubberStampRun: valve?.rubberStampRun ?? ADAPTIVE_FRICTION_DEFAULTS.rubberStampRun,
    rubberStampWindow: valve?.rubberStampWindow ?? ADAPTIVE_FRICTION_DEFAULTS.rubberStampWindow,
    overrideThreshold: valve?.overrideThreshold ?? ADAPTIVE_FRICTION_DEFAULTS.overrideThreshold,
  };
}

/**
 * The adaptive raise reviewer-behavior decay demands (D16.2), or null
 * when no signal fires. Pure over (proposal, counters, policy); the
 * tighten-only clamp is structural — every return value ranks at or
 * above `diff_confirmation`, so the caller's strongestFriction merge can
 * only tighten, never loosen.
 *
 * Three decay signals, each behavioral (never volume alone):
 *
 * 1. Latency collapse — the last `collapseRun` approvals of THIS
 *    actionType all sit under `latencyCollapseMs`. A reviewer clicking
 *    through one action kind without reading it.
 * 2. Rubber-stamp rate on above-tier items — `rubberStampRun` of the
 *    last `rubberStampWindow` above-tier approvals (any actionType —
 *    stamping is about the reviewer, not the op) collapsed.
 * 3. Repeated overrides of one actionType — accumulated
 *    `overrideCount` over the window reaches `overrideThreshold`; the
 *    human keeps reversing course on this op, so the next one re-enters
 *    parameters.
 *
 * An approval with no telemetry contributes facts (it happened, its
 * tier, its actionType) but never a collapse — a missing measurement
 * never fires a signal.
 */
export function adaptiveFrictionRaise(
  proposal: Pick<ActionProposal, 'actionType' | 'riskTier'>,
  counters: FrictionContext['counters'],
  policy: TenantPolicy | null,
): FrictionType | null {
  // The valve: `adaptive: false` disables the layer outright. The
  // deterministic D16.1 floors still apply — the valve tunes adaptation,
  // not the baseline.
  if (policy?.frictionPolicy?.adaptive === false) return null;
  const approvals = counters?.recentApprovals ?? [];
  if (approvals.length === 0) return null;
  const t = resolveValve(policy);

  const forActionType = approvals.filter((o) => o.actionType === proposal.actionType);

  // 1. Latency collapse on this actionType: a full trailing run under
  //    the threshold. Observations without latencyMs break the run.
  const tail = forActionType.slice(-t.collapseRun);
  const collapsed = (o: ReviewerApprovalObservation): boolean =>
    o.latencyMs !== undefined && o.latencyMs < t.latencyCollapseMs;
  const latencyCollapsed =
    tail.length >= t.collapseRun && tail.every((o) => collapsed(o));

  // 2. Rubber-stamp rate on above-tier items, across actionTypes.
  const escalationTier = effectiveEscalationTier(policy);
  const aboveTier = approvals.filter((o) => isAtOrAboveTier(o.riskTier, escalationTier));
  const stampWindow = aboveTier.slice(-t.rubberStampWindow);
  const rubberStampRate =
    stampWindow.length >= t.rubberStampWindow &&
    stampWindow.filter((o) => collapsed(o)).length >= t.rubberStampRun;

  // 3. Repeated overrides of this actionType, accumulated over the
  //    window.
  const overrides = forActionType.reduce((sum, o) => sum + (o.overrideCount ?? 0), 0);
  const overrideDecay = overrides >= t.overrideThreshold;

  if (overrideDecay) return 'parameter_reentry';
  if (latencyCollapsed || rubberStampRate) return 'diff_confirmation';
  return null;
}

/**
 * The effective friction requirement for one action proposal: the
 * runtime-declared baseline, raised where the rule demands more.
 *
 * Floors (applied only on the human path — see FrictionContext):
 *
 * 1. The tier floor — `TIER_FRICTION_FLOOR[proposal.riskTier]`, the
 *    deterministic riskTier→frictionType table.
 * 2. The irreversibility floor (v0.12 P0-5) — an irreversible proposal
 *    (`reversible === false`) requires `IRREVERSIBLE_FRICTION_FLOOR`, the
 *    highest shipped control, whatever the tier or declared baseline.
 * 3. The escalation coupling — a proposal the human decides AT or ABOVE
 *    the tenant's (clamped) escalation tier requires at least
 *    `diff_confirmation`: a decision made without confirming the diff is
 *    a rubber stamp, and the tier already says a human must look.
 * 4. The adaptive raise (D16.2) — reviewer-behavior decay signals from
 *    the fold-derived counters demand more friction for this actionType.
 *    It binds the same human path as the floors: a below-tier proposal
 *    is a D10 auto-approval candidate with no human at the Gate, so
 *    adaptation never raises it (raising would fail-closed the
 *    policy-owned path at the broker). The valve (`frictionPolicy`)
 *    tunes thresholds or disables the layer; it can never lower the
 *    verdict below the baseline or touch the escalation tier.
 *
 * Pure over its arguments: the same (proposal, context, policy) always
 * yields the same verdict, so a fold of the log re-derives it exactly.
 */
export function frictionFor(
  proposal: Pick<
    ActionProposal,
    'riskTier' | 'frictionType' | 'actionType' | 'reversible'
  >,
  context: FrictionContext | null,
  policy: TenantPolicy | null,
): FrictionType {
  const baseline = proposal.frictionType;
  if (context?.humanApproval !== true) {
    // Auto-approval path (or unknown provenance): the floors do not bind
    // — there is no human to pass the control. Baseline only. An
    // irreversible proposal never reaches this path: the classifier
    // escalates anything not fully reversible.
    return baseline;
  }
  let effective = strongestFriction(baseline, TIER_FRICTION_FLOOR[proposal.riskTier]);
  if (proposal.reversible === false) {
    effective = strongestFriction(effective, IRREVERSIBLE_FRICTION_FLOOR);
  }
  if (isAtOrAboveTier(proposal.riskTier, effectiveEscalationTier(policy))) {
    effective = strongestFriction(effective, 'diff_confirmation');
    const adaptive = adaptiveFrictionRaise(proposal, context.counters, policy);
    if (adaptive) effective = strongestFriction(effective, adaptive);
  }
  return effective;
}
