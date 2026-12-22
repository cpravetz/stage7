/**
 * Vendored slice of @haux/core — NOT the whole package.
 *
 * Source: cpravetz/haux at commit bef99ad1325ce1cca7327ace37e9f183249c2859
 * (branch v0.13), packages/core/src, Apache-2.0 (see ../haux-LICENSE).
 * Copied verbatim except one mechanical rewrite: `@haux/protocol` imports
 * now resolve to the local protocol barrel (`../protocol/index`), itself
 * vendored at the same commit. No other edits; the vendored content is not
 * a stub.
 *
 * This barrel re-exports only the files stage7's host contract uses, in
 * haux's own selective style (its shipped barrel names its exports for the
 * same reason: risk.ts and policyEvaluator.ts both define RANKED_TIERS).
 * Everything else in @haux/core (event store, fold, ingress, …) belongs to
 * a running Haux deployment, which a stage7 host does not include.
 */

export { CoreError, isCoreError, type CoreErrorCode } from './errors';
export { contentHash, stableStringify } from './util';
export { applyPolicyToGrant, evaluatePatchPolicy, grantIsExpired, type PolicyVerdict, type TenantPolicy } from './policy';
export {
  classifyRisk,
  isAtOrAboveTier,
  effectiveEscalationTier,
  DEFAULT_ESCALATION_TIER,
  type RiskClassification,
} from './risk';
export {
  evaluateActionPolicy,
  effectiveRiskTierCap,
  reversibleOnly,
  DEFAULT_RISK_TIER_CAP,
  DEFAULT_RATE_WINDOW_MS,
  withSampled,
  type ActionPolicyVerdict,
} from './policyEvaluator';
export {
  InMemoryPolicyShadowRecorder,
  H22_GATE,
  wilsonCI95,
  type HumanVerdict,
  type ShadowDecision,
  type AgreementMetrics,
  type PolicyShadowRecorder,
} from './policyShadow';
