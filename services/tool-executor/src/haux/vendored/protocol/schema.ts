/**
 * HAUX protocol — the single source of truth for the wire schema.
 *
 * Every message that crosses a process boundary carries the five Envelope
 * fields; every write is an HauxEvent; every projection is a fold of the log
 * (design decisions D1/D2). Zod schemas generate the TypeScript types so
 * runtime validation and compile-time types cannot drift apart.
 *
 * v0.7 (spec D9, blueprint art_vVgDUpZ6) is strictly additive: ActionProposals
 * gain riskTier/frictionType/independentEvidence, regions can carry evidence
 * references, and `needs-review` joins the verification states. Nothing was
 * removed or retyped — a v0.6-shaped message still parses (see
 * docs/PROTOCOL-v0.7-MIGRATION.md).
 *
 * v0.8 (spec D14–D19, art_ciFRCcF2) is again strictly additive, carried as
 * one coordinated bump (the D9 precedent: the version literal invalidates
 * producers and consumers at once, so it lands first):
 *
 * - `conflictReport` on `patch_marked_stale` / `patch_superseded` payloads
 *   (D15's conflict surface — the engine derives it purely from pre-state);
 * - `reviewerTelemetry` on `action_approved` payloads (D16.2's advisory,
 *   client-measured reviewer-behavior signal — never authority);
 * - `effectiveFrictionType` on ActionProposalSchema (D16: the fold's record
 *   of core's friction rule verdict — can only tighten the runtime's
 *   declared floor, never loosen it);
 * - `execution_receipt` joins the EvidenceRef `sourceType` enum and a
 *   `receipt` field rides `action_executed` (D18: the broker's signed
 *   execution receipt, captured back as evidence).
 *
 * Nothing was removed or retyped — a v0.6- or v0.7-shaped message still
 * parses (see docs/PROTOCOL-v0.8-MIGRATION.md).
 *
 * v0.10 (M0f, Platform §11) is strictly additive too: Engagement intent and
 * stance; Anchor kinds decision/action/watch/task/media with ULID-validated
 * new IDs; Task statuses queued/done with pending/completed aliases;
 * ConstraintControl and MediaIntakeRecord with their M7 events; Engagement-
 * or Anchor-scoped Grants; typed actor stamps human/agent/policy/observed;
 * and the CompanionSession, Policy and Receipt types M5/M6 consume. Nothing
 * from v0.9 was removed or retyped — a v0.9-shaped message still parses.
 * See docs/PROTOCOL-v0.10-MIGRATION.md for adoption, alias and negotiation
 * rules.
 *
 * Normative sources: blueprint art_V4TrY3xT (protocol types section,
 * decision records D1–D8), implementation spec art_M4bhjYUO (D1), the
 * v0.7 build spec art_vVgDUpZ6 (D9), and the v0.13 Charter §3 / Platform
 * §11 primitive disposition table.
 */
import { z } from 'zod';

// ---------------------------------------------------------------------------
// Version
// ---------------------------------------------------------------------------

/** The wire schema version producers stamp on every envelope they emit.
 * This is the default and is intentionally NOT flipped to 0.10: existing
 * producers keep emitting 0.9 on legacy paths. */
export const SCHEMA_VERSION = '0.9' as const;

/** The additive v0.10 contract. Producers emit it only after version
 * negotiation (negotiateWireVersion); consumers accept it via
 * SchemaVersionSchema alongside 0.9. Never the default. */
export const SCHEMA_VERSION_010 = '0.10' as const;

export type WireVersion = '0.9' | '0.10';
export const WIRE_VERSIONS: readonly WireVersion[] = [SCHEMA_VERSION, SCHEMA_VERSION_010];

/** An envelope accepts the current literal or the additive 0.10 literal —
 * shape tolerance plus version tolerance at the inbound boundary. Producers
 * still stamp SCHEMA_VERSION ('0.9') unless negotiation upgrades them. */
export const SchemaVersionSchema = z.enum([SCHEMA_VERSION, SCHEMA_VERSION_010] as const);

export type SchemaVersion = z.infer<typeof SchemaVersionSchema>;

/** True only for the two supported wire literals. */
export function isWireVersion(value: unknown): value is WireVersion {
  return typeof value === 'string' && (WIRE_VERSIONS as readonly string[]).includes(value);
}

export function isCurrentWireVersion(value: string): value is '0.9' {
  return value === SCHEMA_VERSION;
}

export function is010WireVersion(value: string): value is '0.10' {
  return value === SCHEMA_VERSION_010;
}

/**
 * Negotiate the highest wire version every side offered. `offered` is the
 * intersection of what sender and receiver each support (callers compute
 * that intersection before calling). Returns null when no version is shared
 * — no envelope can be exchanged safely.
 *
 * A 0.10 result permits v0.10-only fields on the envelope. A 0.9 result
 * means the caller must re-shape to 0.9-compatible payloads: 0.10-only
 * fields are never silently stripped into a 0.9 response, and a 0.10-only
 * feature is never downgraded to a 0.9 response — if the caller cannot
 * re-shape explicitly, it must refuse to send.
 */
export function negotiateWireVersion(
  offered: readonly string[],
  supported: readonly WireVersion[] = WIRE_VERSIONS,
): WireVersion | null {
  for (const version of [...supported].reverse()) {
    // highest first: 0.10 before 0.9
    if (offered.includes(version)) return version;
  }
  return null;
}

/** HTTP and browser stream transports share this spelling. Missing is the
 * legacy default; an explicit offer is never silently substituted. */
export const WIRE_VERSION_HEADER = 'x-haux-schema-version';

export function resolveWireVersion(
  offers: readonly (string | undefined)[],
): WireVersion | null {
  const explicit = offers.filter((offer): offer is string => offer !== undefined);
  if (explicit.length === 0) return SCHEMA_VERSION;
  const groups = explicit.map((offer) => offer.split(',').map((part) => part.trim()));
  const shared = groups[0]!.filter((version) => groups.every((group) => group.includes(version)));
  return negotiateWireVersion(shared);
}

export function envelopeWireVersion(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined;
  const record = body as Record<string, unknown>;
  if (typeof record['schemaVersion'] === 'string') return record['schemaVersion'];
  for (const key of ['patch', 'proposal']) {
    const nested = record[key];
    if (typeof nested === 'object' && nested !== null && !Array.isArray(nested)) {
      const version = (nested as Record<string, unknown>)['schemaVersion'];
      if (typeof version === 'string') return version;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

/** sha256 hex digest, lowercase — used for inputsHash and contentHash. */
export const HashSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, 'expected a lowercase sha256 hex digest');

/** RFC3339 timestamp; offsets are allowed alongside `Z`. */
export const Rfc3339Schema = z.iso.datetime({ offset: true });

/** Opaque structured payload (JSON-serializable by convention). */
export const JsonRecordSchema = z.record(z.string(), z.unknown());

// ---------------------------------------------------------------------------
// IDs — ULIDs for newly minted identities, legacy IDs preserved
// ---------------------------------------------------------------------------

/** Crockford base32 alphabet (no I, L, O, U) — the ULID alphabet. */
export const ULID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ' as const;

/**
 * A 26-character Crockford-base32 ULID with no prefix. New v0.10 identities
 * (sessions, policies, receipts, controls, intake records) are bare ULIDs.
 * web-server mints connection ids as `conn_` + 26 ULID characters — a
 * different convention over the same alphabet, left untouched.
 *
 * Legacy ids (free-form nonempty strings such as `anc-1`, `reg-1`,
 * `eng-1`) remain valid on every id field: nothing is renumbered, and
 * aliases are never remapped onto a different identity.
 */
export const UlidSchema = z
  .string()
  .regex(/^[0-9A-HJKMNPQRSTVWXYZ]{26}$/, 'expected a 26-character Crockford-base32 ULID');
export type Ulid = z.infer<typeof UlidSchema>;

export function isUlid(value: string): value is Ulid {
  return /^[0-9A-HJKMNPQRSTVWXYZ]{26}$/.test(value);
}

const ActorSchema = z.object({
  /** human | agent | system are the shipped kinds; policy and observed are
   * v0.10 provenance stamps for M2/M5/M6. A policy or observed actor is
   * provenance, never a human approval — gates keep that distinction. */
  kind: z.enum(['human', 'agent', 'system', 'policy', 'observed']),
  id: z.string().min(1),
});

export type Actor = z.infer<typeof ActorSchema>;
export type HumanActor = { kind: 'human'; id: string };
export type AgentActor = { kind: 'agent'; id: string };
export type SystemActor = { kind: 'system'; id: string };
export type PolicyActor = { kind: 'policy'; id: string };
export type ObservedActor = { kind: 'observed'; id: string };

export function humanActor(id: string): HumanActor {
  return { kind: 'human', id };
}
export function agentActor(id: string): AgentActor {
  return { kind: 'agent', id };
}
export function systemActor(id: string): SystemActor {
  return { kind: 'system', id };
}
export function policyActor(id: string): PolicyActor {
  return { kind: 'policy', id };
}
export function observedActor(id: string): ObservedActor {
  return { kind: 'observed', id };
}

export function isPolicyActor(actor: Actor): actor is PolicyActor {
  return actor.kind === 'policy';
}
export function isObservedActor(actor: Actor): actor is ObservedActor {
  return actor.kind === 'observed';
}

const EnvelopeSchema = z.object({
  schemaVersion: SchemaVersionSchema,
  /** Per-tenant, gapless append counter — assigned by the State Engine. */
  seq: z.number().int().nonnegative(),
  actor: ActorSchema,
  tenantId: z.string().min(1),
  /**
   * v0.9 (OD-41, charter §5.2): optional routing key — the engagement the
   * event belongs to. Auto-wrap gives every artifact a system engagement,
   * so the field is always meaningful when present. Tightened to required
   * in a later protocol round, once every producer is engaged (spec:
   * two roots coexist for a round).
   */
  engagementId: z.string().min(1).optional(),
  timestamp: Rfc3339Schema,
});

export type Envelope = z.infer<typeof EnvelopeSchema>;
export { ActorSchema, EnvelopeSchema }; // ---------------------------------------------------------------------------
// Patches (D2: region identity; D7: paragraph-granular text targets)
// ---------------------------------------------------------------------------

export const PATCH_OPS = [
  'replace_section',
  'insert_after',
  'delete_section',
  'upsert_row',
  'upsert_node',
  'annotate',
] as const;

export const PatchOpSchema = z.enum(PATCH_OPS);
export type PatchOp = (typeof PATCH_OPS)[number];

/**
 * Paragraph-granular anchor inside a text region; optional UTF-16 span.
 */
export const TextAnchorSchema = z.object({
  paragraphIndex: z.number().int().nonnegative(),
  anchorHash: z.string().min(1),
  span: z.object({ start: z.number().int().nonnegative(), end: z.number().int().nonnegative(), hash: z.string().min(1) }).strict().refine((span) => span.end > span.start, 'span must be nonempty').optional(),
});
export type TextAnchor = z.infer<typeof TextAnchorSchema>;

export const PATCH_STATUSES = ['proposed', 'accepted', 'rejected', 'superseded', 'stale'] as const;
export const PatchStatusSchema = z.enum(PATCH_STATUSES);
export type PatchStatus = (typeof PATCH_STATUSES)[number];

/**
 * Verification states (v0.10, M0 0b).
 *
 * `checked` means every independent evidence ref was verified and matches
 * the region content it verified — never "any ref". `pending` means at
 * least one ref is verified and at least one is not (mixed evidence, all
 * current). `stale` means a verified ref predates the region's current
 * content (its adapter-side regionContentHash no longer matches). A
 * mismatch escalates to `needs-review` before any of these. A person's
 * dispute is `disputed`.
 */
export const VERIFICATIONS = [
  'unsupported',
  'cited',
  'pending',
  'checked',
  'stale',
  'needs-review',
  'disputed',
] as const;
export const VerificationSchema = z.enum(VERIFICATIONS);
export type Verification = (typeof VERIFICATIONS)[number];

export const ArtifactPatchSchema = EnvelopeSchema.extend({
  patchId: z.string().min(1),
  artifactId: z.string().min(1),
  /** RegionId — patches never target positional indices (decision D2). */
  targetId: z.string().min(1),
  op: PatchOpSchema,
  anchor: TextAnchorSchema.optional(),
  proposedValue: z.unknown(),
  /** Artifact-level optimistic check: "did the world move?" */
  baseVersion: z.number().int().nonnegative(),
  /** Region-level check: "did THIS region move?" */
  expectedRegionHash: z.string().min(1).optional(),
  status: PatchStatusSchema,
  verification: VerificationSchema,
  confidence: z.number().min(0).max(1).optional(),
  evidenceIds: z.array(z.string().min(1)),
  rationale: z.string().optional(),
  /** The undo for this change — required by core at accept time (stored on
   * the accepted event), optional on the bare proposal. */
  inverseOp: JsonRecordSchema.optional(),
  coAuthors: z.array(ActorSchema).optional(),
});
export type ArtifactPatch = z.infer<typeof ArtifactPatchSchema>;

// ---------------------------------------------------------------------------
// Grants (decision D4: level × lock are independent axes; policy narrows)
// ---------------------------------------------------------------------------

export const GRANT_LEVELS = ['suggest', 'edit', 'act'] as const;
export const GrantLevelSchema = z.enum(GRANT_LEVELS);
export type GrantLevel = (typeof GRANT_LEVELS)[number];

export const GRANT_LOCKS = ['none', 'soft', 'hard'] as const;
export const GrantLockSchema = z.enum(GRANT_LOCKS);
export type GrantLock = (typeof GRANT_LOCKS)[number];

/**
 * v0.9 (OD-41): renamed from RegionGrant, per charter §5.3. `anchorId` is
 * optional — omitted, the grant scopes to the whole Engagement rather than
 * one anchor. The deserializer alias (charter §5.4) accepts the deprecated
 * `regionId` spelling, which stays in the parsed output so v0.8-shaped
 * consumers and the fold's grant keying keep working through the
 * transition round.
 */
export const GrantSchema = z.preprocess(
  (value: unknown) => {
    if (typeof value !== 'object' || value === null) return value;
    const v = value as Record<string, unknown>;
    if (v['anchorId'] === undefined && v['regionId'] !== undefined) {
      return { ...v, anchorId: v['regionId'] };
    }
    return value;
  },
  z
    .object({
      grantId: z.string().min(1),
      /** Engagement this grant belongs to (engagement-scoped grants carry
       * it; anchor-scoped grants may rely on the envelope's engagementId). */
      engagementId: z.string().min(1).optional(),
      /** Canonical anchor scope. Omitted — with no `regionId` either — the
       * grant scopes to the whole Engagement. */
      anchorId: z.string().min(1).optional(),
      /** Deprecated v0.8 spelling of anchorId — still parsed, echoed in the
       * output for the transition round; new producers send anchorId. */
      regionId: z.string().min(1).optional(),
      /** Region authority: what the agent may commit. */
      level: GrantLevelSchema,
      /** Human claim axis: independent of level (prototype's merged enum split). */
      lock: GrantLockSchema,
      grantedBy: ActorSchema,
      /** Expired grants fall back to suggest/none — never widen, never approve. */
      expiresAt: Rfc3339Schema.optional(),
      /** Reference into tenant policy; may narrow the grant, never widen it. */
      policyRef: z.string().min(1).optional(),
    })
    .refine(
      (g) => Boolean(g.anchorId ?? g.regionId ?? g.engagementId),
      'a grant must be scoped to an anchor (anchorId/regionId) or an engagement (engagementId)',
    ),
);
export type Grant = z.infer<typeof GrantSchema>;
/** Deprecated v0.8 name — alias kept so consumers compile through the round. */
export const RegionGrantSchema = GrantSchema;
export type RegionGrant = Grant;

/**
 * v0.10 scope reconciliation (Platform §11): a grant scopes to an Anchor when
 * anchorId (or its regionId alias) is present, otherwise to the whole
 * Engagement. Scope never alters a grant cell's verdict — evaluateGrant is
 * level × lock only.
 */
export function grantScope(grant: Grant): 'anchor' | 'engagement' {
  return grant.anchorId ? 'anchor' : 'engagement';
}

// ---------------------------------------------------------------------------
// Grant truth table — level × lock → agent patch effect (design D8)
// ---------------------------------------------------------------------------

export const GRANT_PATCH_EFFECTS = ['auto_apply', 'proposed', 'refused'] as const;
export type GrantPatchEffect = (typeof GRANT_PATCH_EFFECTS)[number];

export interface GrantCell {
  patchEffect: GrantPatchEffect;
  /** Set when a soft claim — never a refusal — suspended auto-apply. */
  suspendedByHumanClaim?: boolean;
  /** Why the cell is what it is, in design language. */
  note: string;
}

/**
 * The nine grant cells, straight from the design's truth table. Row = level,
 * column = lock. Pure data: the evaluator below only reads it.
 */
export const GRANT_TRUTH_TABLE: Readonly<
  Record<GrantLevel, Readonly<Record<GrantLock, GrantCell>>>
> = {
  suggest: {
    none: { patchEffect: 'proposed', note: 'margin tick, popover review' },
    soft: {
      patchEffect: 'proposed',
      note: 'claims never block proposals, only auto-apply',
    },
    hard: { patchEffect: 'refused', note: 'hard-locked: comment only' },
  },
  edit: {
    none: {
      patchEffect: 'auto_apply',
      note: 'subject to verification state and policy tiers',
    },
    soft: {
      patchEffect: 'proposed',
      suspendedByHumanClaim: true,
      note: 'soft claim suspends auto-apply',
    },
    hard: { patchEffect: 'refused', note: 'hard-locked: refused' },
  },
  act: {
    none: {
      patchEffect: 'auto_apply',
      note: 'committed in place, still logged and reversible',
    },
    soft: {
      patchEffect: 'proposed',
      suspendedByHumanClaim: true,
      note: 'soft claim suspends auto-apply',
    },
    hard: { patchEffect: 'refused', note: 'hard-locked: refused' },
  },
};

/**
 * Pure, table-driven lookup of the agent's patch effect for a region.
 * Region-level authority only: external-action authority is an
 * ActionProposal gate, never a RegionGrant (design D5).
 */
export function evaluateGrant(level: GrantLevel, lock: GrantLock): GrantCell {
  return GRANT_TRUTH_TABLE[level][lock];
}

// ---------------------------------------------------------------------------
// Risk, friction, and evidence references (v0.7, spec D9 — additive)
// ---------------------------------------------------------------------------

/** Deterministic risk classification an ActionProposal carries (OD-37 D9).
 * The escalation threshold itself is tenant policy (D10/D11) — the wire
 * carries the tier, never the verdict. */
export const RISK_TIERS = ['low', 'medium', 'high', 'critical'] as const;
export const RiskTierSchema = z.enum(RISK_TIERS);
export type RiskTier = (typeof RISK_TIERS)[number];

/** Server-declared friction the human must pass through before approval.
 * v0.12 (D-4): `two_factor` is removed from the vocabulary until a real
 * second factor exists — an attestation check that always succeeds is a
 * false safety claim. Diff-confirmation and parameter re-entry are the
 * shipped, enforced controls (broker walls.ts). */
export const FRICTION_TYPES = ['none', 'diff_confirmation', 'parameter_reentry'] as const;
export const FrictionTypeSchema = z.enum(FRICTION_TYPES);
export type FrictionType = (typeof FRICTION_TYPES)[number];

/**
 * The friction pass-through a human's approval carries (v0.7 D11/D12): the
 * broker's wall shape exactly — what the human completed at the Action
 * Gate, verified against the proposal's inputsHash at the execution
 * moment. Every enum member has real enforcement (D-4), so every friction
 * kind has an attestation form.
 */
export const FrictionAttestationSchema = z.object({
  kind: z.enum(['diff_confirmation', 'parameter_reentry']),
  /** For diff_confirmation: the hash of the preview the human confirmed. */
  confirmedInputsHash: HashSchema.optional(),
  /** For parameter_reentry: the parameters the human re-entered. */
  reenteredInputs: z.unknown().optional(),
});
export type FrictionAttestation = z.infer<typeof FrictionAttestationSchema>;

/**
 * A reference to evidence the runtime observed independently of the agent
 * run that produced the claim (v0.7 D9). The client renders it; it never
 * computes the verdict — `independentVerificationStatus` is a runtime
 * attestation, carried verbatim.
 */
export const EvidenceRefSchema = z.object({
  evidenceId: z.string().min(1),
  sourceType: z.enum([
    'tool_log',
    'api_response',
    'document_hash',
    'web_source',
    'execution_receipt',
  ]),
  title: z.string().min(1),
  /** Where the source was read from (URL, tool call id, document path). */
  locator: z.string().min(1),
  /** sha256 over the referenced content, lowercase hex. */
  contentHash: HashSchema,
  retrievedAt: Rfc3339Schema,
  /** Evidence is tenant-scoped like everything else on the wire. */
  tenantId: z.string().min(1),
  /** Runtime attestation: did an independent read confirm the claim? */
  independentVerificationStatus: z.enum(['verified', 'unverified', 'mismatch']),
  excerpt: z.string().optional(),
  /** URI or handle of attached media (screenshot, raw response). */
  mediaRef: z.string().optional(),
  /** v0.8 (D15): the adapter-side region-content hash convention — when an
   * adapter attaches this, it declares "this verified read is of exactly the
   * region content this hash covers". It is the ONLY machine-comparable link
   * for drift detection: the source `contentHash` above hashes the referenced
   * source and is NEVER compared against region content (the category error
   * D15 names as the feature's trap). Optional — a ref without it can never
   * contradict region content. */
  regionContentHash: HashSchema.optional(),
});
export type EvidenceRef = z.infer<typeof EvidenceRefSchema>;

// ---------------------------------------------------------------------------
// Conflict reports and reviewer telemetry (v0.8, spec D15/D16 — additive)
// ---------------------------------------------------------------------------

/**
 * What a stale/supersede verdict found, computed purely from the pre-state
 * (v0.8 D15): the region content the patch was based on, what actually
 * landed, and each side's evidence with its runtime verification
 * attestation. Decoration on the verdict — the staleness battery itself is
 * untouched, and no resolution path bypasses it (a conflict report never
 * turns `stale` into `accepted` without passing the battery again).
 */
export const ConflictReportSchema = z.object({
  /** The region's content at the base the patch proposed against. */
  baseRegionContent: z.unknown(),
  /** The patch's proposed value — what would have landed absent the race. */
  proposedValue: z.unknown(),
  /** What actually landed: the winning content and its actor kind. */
  landed: z.object({
    actor: ActorSchema,
    content: z.unknown(),
    /** The winner's content hash when the winning write carried one
     * (`region_edited` does; a winning patch accept has none). */
    contentHash: HashSchema.optional(),
  }),
  /** The patch side's evidence refs (the patch's `independentEvidence`). */
  patchEvidence: z.array(EvidenceRefSchema).default([]),
  /** The region side's evidence refs (the winning edit's evidence). */
  regionEvidence: z.array(EvidenceRefSchema).default([]),
});
export type ConflictReport = z.infer<typeof ConflictReportSchema>;

/**
 * Advisory, client-measured reviewer-behavior signal on a human approval
 * (v0.8 D16.2). Never authority: the adaptation counters that drive
 * friction tightening are computed in the fold from the log; this field is
 * the raw (optional, aggregated) measurement those counters may consume.
 * It never gates approval on its own.
 */
export const ReviewerTelemetrySchema = z.object({
  /** Wall-clock time the human spent at the decision surface. */
  latencyMs: z.number().nonnegative().optional(),
  /** Times the human overrode a prior decision direction this session. */
  overrideCount: z.number().int().nonnegative().optional(),
});
export type ReviewerTelemetry = z.infer<typeof ReviewerTelemetrySchema>;

/**
 * D16.2's friction-adaptation valve — the tenant's override surface over
 * the adaptive layer. Carried on `policy_updated` events so the fold's
 * adaptive verdicts replay exactly (policy in the log, applied in seq
 * order, latest event wins). Every field here is product tuning, never
 * security: the tighten-only clamp holds for every value — adaptation may
 * raise the effective friction freely but never below the runtime-declared
 * baseline — and no value here touches the escalation tier (the
 * never-widens clamp in core's risk.ts stands verbatim).
 */
export const FrictionPolicySchema = z.object({
  /** Master valve: `false` disables adaptive tightening entirely. The
   * deterministic D16.1 floors still apply. Default: enabled. */
  adaptive: z.boolean().optional(),
  /** An approval latency under this many milliseconds reads as a
   * rubber-stamp (behavioral decay). Deliberately distinct from the H7
   * <2s measurement floor — that stays measurement-only, never an
   * enforcement trigger on the human path. */
  latencyCollapseMs: z.number().nonnegative().optional(),
  /** Collapsed-latency approvals of one actionType in a row that fire
   * tightening. */
  collapseRun: z.number().int().positive().optional(),
  /** Rubber-stamp rate on above-tier items: this many collapsed approvals
   * among the last `rubberStampWindow` above-tier approvals fire
   * tightening. */
  rubberStampRun: z.number().int().positive().optional(),
  rubberStampWindow: z.number().int().positive().optional(),
  /** Accumulated decision-direction overrides of one actionType that fire
   * tightening. */
  overrideThreshold: z.number().int().positive().optional(),
});
export type FrictionPolicy = z.infer<typeof FrictionPolicySchema>;

// ---------------------------------------------------------------------------
// Action proposals (decision D5: broker-only credentials, explicit gates)
// ---------------------------------------------------------------------------

/** v0.9 (OD-41, charter §8 DoD): honest enforcement modes. */
export const ENFORCEMENT_MODES = ['gated', 'observed'] as const;
export const EnforcementModeSchema = z.enum(ENFORCEMENT_MODES);
export type EnforcementMode = (typeof ENFORCEMENT_MODES)[number];

export const ACTION_PROPOSAL_STATUSES = [
  'proposed',
  'approved',
  'executing',
  'executed',
  'failed',
  'rejected',
  'expired',
  'stale',
  'reversed',
] as const;
export const ActionProposalStatusSchema = z.enum(ACTION_PROPOSAL_STATUSES);
export type ActionProposalStatus = (typeof ACTION_PROPOSAL_STATUSES)[number];

export const ActionProposalSchema = EnvelopeSchema.extend({
  proposalId: z.string().min(1),
  /** Opaque to core; the broker interprets it. */
  actionType: z.string().min(1),
  preview: z.object({
    summary: z.string(),
    payload: z.unknown(),
  }),
  /** Recomputed at approve time — mismatch means stale, refuse to act. */
  inputsHash: HashSchema,
  reversible: z.union([z.boolean(), z.literal('partial')]),
  inverseOp: JsonRecordSchema.optional(),
  /** Timers reach only `expired`; they can never approve. */
  expiresAt: Rfc3339Schema,
  /** External side effects dedupe on this key (the reference runtime's
   * executionId convention). */
  idempotencyKey: z.string().min(1),
  /** v0.7 (D9): defaults are deliberately conservative — `high` keeps a
   * legacy (v0.6-shaped) proposal above the D10 auto-approve threshold and
   * `none` declares no extra friction, matching v0.6 behavior exactly. */
  riskTier: RiskTierSchema.default('high'),
  frictionType: FrictionTypeSchema.default('none'),
  /** Independent evidence backing this proposal; empty when the runtime
   * attached none (every v0.6 message shape). */
  independentEvidence: z.array(EvidenceRefSchema).default([]),
  /** D10: set by the fold when the approval event carried
   * `auto_approved` provenance — the policy-owned path. Absent on human
   * approvals and on unapproved proposals; never supplied by producers. */
  approvedProvenance: z.literal('auto_approved').optional(),
  /** v0.8 (D18): set by the fold from the `action_executed` event — the
   * broker's signed execution receipt captured back as evidence (the
   * one-capture contract: produced by the broker at execute time, attached
   * by the fold, never re-derived). Absent on unexecuted proposals and on
   * executions that ran before receipt keys existed; never supplied by
   * producers. Its `independentVerificationStatus` is `verified` because
   * the broker is the independent party by construction. */
  receipt: EvidenceRefSchema.optional(),
  /** v0.7 (D11/D12): set by the fold from the approval event — the
   * friction pass-through the relay forwards to the broker's wall at
   * execute time. Absent on unapproved proposals and skipped controls;
   * never supplied by producers. */
  approvedFrictionAttestation: FrictionAttestationSchema.optional(),
  /** v0.8 (D16): the fold's record of core's friction-rule verdict — the
   * EFFECTIVE requirement the Gate renders and the broker's wall enforces.
   * Set by the fold from core's `frictionFor`; by construction it can only
   * tighten the runtime-declared `frictionType`, never loosen it (the
   * tighten-only clamp). Absent on v0.7-shaped messages — then the
   * declared `frictionType` governs. Never supplied by producers. */
  effectiveFrictionType: FrictionTypeSchema.optional(),
  /** v0.9 (OD-41, charter §5.3): the external party this action acts
   * toward (employer, platform, service), when one exists. */
  counterparty: ActorSchema.optional(),
  /** v0.9: the party the agent acts on behalf of, when not the tenant
   * themself. */
  onBehalfOf: ActorSchema.optional(),
  /** v0.9 (charter §8 DoD): honest enforcement. `gated` — execution only
   * through the broker's approval flow (the v0.8 implicit default, kept as
   * the schema default); `observed` — the action already executed outside
   * the broker and is recorded as observed, never gated. Producers declare;
   * the fold and web client render the distinction. */
  enforcement: z.enum(ENFORCEMENT_MODES).default('gated'),
  status: ActionProposalStatusSchema,
  outcomeRef: z.string().min(1).optional(),
});
export type ActionProposal = z.infer<typeof ActionProposalSchema>;

// ---------------------------------------------------------------------------
// Decision checkpoints
// ---------------------------------------------------------------------------

export const CHECKPOINT_SEVERITIES = ['info', 'warning', 'blocking'] as const;
export const CheckpointSeveritySchema = z.enum(CHECKPOINT_SEVERITIES);
export type CheckpointSeverity = (typeof CHECKPOINT_SEVERITIES)[number];

export const CHECKPOINT_STATUSES = ['waiting', 'answered', 'expired', 'cancelled'] as const;
export const CheckpointStatusSchema = z.enum(CHECKPOINT_STATUSES);
export type CheckpointStatus = (typeof CHECKPOINT_STATUSES)[number];

export const CheckpointOptionSchema = z.object({
  label: z.string().min(1),
  payloadPatch: JsonRecordSchema.optional(),
});
export type CheckpointOption = z.infer<typeof CheckpointOptionSchema>;

/**
 * Generalizes the reference runtime's single-question checkpoint to
 * multi-option with payload patches. Answering resumes by re-dispatch,
 * never continuation.
 */
export const DecisionCheckpointSchema = z.object({
  checkpointId: z.string().min(1),
  title: z.string().min(1),
  question: z.string().min(1),
  severity: CheckpointSeveritySchema,
  options: z.array(CheckpointOptionSchema),
  allowCustomInput: z.boolean(),
  status: CheckpointStatusSchema,
  resolution: JsonRecordSchema.optional(),
});
export type DecisionCheckpoint = z.infer<typeof DecisionCheckpointSchema>;

// ---------------------------------------------------------------------------
// Question threads (the Question move — not a chat transcript)
// ---------------------------------------------------------------------------

export const QUESTION_STATUSES = ['open', 'answered', 'stale'] as const;
export const QuestionStatusSchema = z.enum(QUESTION_STATUSES);
export type QuestionStatus = (typeof QUESTION_STATUSES)[number];

/**
 * The answer must cite linked evidence or state `unsupported` — the charter's
 * rule, carried as the runtime's obligation in core (D2), enforced at the UI
 * surface (D4).
 */
/**
 * A single exchange in a question thread. Threads are multi-turn: the
 * human may follow up or clarify, and each runtime turn must stand on its
 * own evidence (cite evidenceIds or mark `unsupported`). The thread stays
 * anchor-scoped — turns are never a global transcript.
 *
 * v0.9 (OD-41): renamed from QuestionTurn (charter §5.3). Entries gain an
 * optional `kind` — question|answer|dispute — with dispute entries bound to
 * the cite-or-mark-unsupported rule in-schema (the same rule runtime turns
 * are held to by core). Legacy turns without `kind` keep parsing.
 */
export const ThreadEntrySchema = z
  .discriminatedUnion('author', [
    z.object({
      turnId: z.string().min(1),
      author: z.literal('human'),
      body: z.string().min(1),
      kind: z.enum(['question', 'answer', 'dispute', 'comment']).optional(),
      mentions: z.array(z.string().min(1)).optional(),
      /** A dispute cites evidence or marks itself unsupported regardless of
       * author — the lint below applies the rule to every dispute entry. */
      evidenceIds: z.array(z.string().min(1)).optional(),
      unsupported: z.boolean().optional(),
      createdAt: Rfc3339Schema,
    }),
    z.object({
      turnId: z.string().min(1),
      author: z.literal('runtime'),
      body: z.string().min(1),
      kind: z.enum(['question', 'answer', 'dispute', 'comment']).optional(),
      mentions: z.array(z.string().min(1)).optional(),
      /** Runtime turns cite evidence or mark themselves unsupported — the
       * charter's rule, enforced by core (D2) and surfaced in the UI (D4). */
      evidenceIds: z.array(z.string().min(1)).optional(),
      unsupported: z.boolean().optional(),
      createdAt: Rfc3339Schema,
    }),
  ])
  .superRefine((entry, ctx) => {
    if (entry.kind !== 'dispute') return;
    const cited = (entry.evidenceIds?.length ?? 0) > 0 || entry.unsupported === true;
    if (!cited) {
      ctx.addIssue({
        code: 'custom',
        message:
          'a dispute entry must cite evidence or mark itself unsupported (cite-or-mark-unsupported, charter §8)',
        input: entry,
      });
    }
  });
export type ThreadEntry = z.infer<typeof ThreadEntrySchema>;
/** Deprecated v0.8 name — alias kept so consumers compile through the round. */
export const QuestionTurnSchema = ThreadEntrySchema;
export type QuestionTurn = ThreadEntry;

export const ThreadSchema = z.preprocess(
  // v0.9 deserializer aliases (charter §5.4): `anchorId` for targetId and
  // `entries` for turns. Canonical names parse; v0.8 names still parse, and
  // the parsed output keeps the v0.8 spellings until D2 re-roots the fold.
  (value: unknown) => {
    if (typeof value !== 'object' || value === null) return value;
    const v = value as Record<string, unknown>;
    const out = { ...v };
    if (out['targetId'] === undefined && out['anchorId'] !== undefined) {
      out['targetId'] = out['anchorId'];
    }
    if (out['turns'] === undefined && out['entries'] !== undefined) {
      out['turns'] = out['entries'];
    }
    return out;
  },
  z.object({
    threadId: z.string().min(1),
    /** Deprecated v0.8 spelling of anchorId — still parsed; new producers
     * send anchorId, which the deserializer alias accepts. */
    targetId: z.string().min(1),
    /** The opening question; the full exchange lives in `turns`. */
    question: z.string().min(1),
    evidenceIds: z.array(z.string().min(1)),
    /** Full human/runtime exchange, in order — follow-ups included. The
     * canonical wire name is `entries` (alias accepted). */
    turns: z.array(ThreadEntrySchema),
    status: QuestionStatusSchema,
    engagementId: z.string().min(1).optional(),
    assignee: z.string().min(1).optional(),
  }),
);
export type Thread = z.infer<typeof ThreadSchema>;
/** Deprecated v0.8 name — alias kept so consumers compile through the round. */
export const QuestionThreadSchema = ThreadSchema;
export type QuestionThread = Thread;

// ---------------------------------------------------------------------------
// Goals (the Aim move)
// ---------------------------------------------------------------------------

export const GOAL_STATUSES = ['draft', 'active', 'met', 'superseded'] as const;
export const GoalStatusSchema = z.enum(GOAL_STATUSES);
export type GoalStatus = (typeof GOAL_STATUSES)[number];

export const GoalSchema = z.object({
  goalId: z.string().min(1),
  statement: z.string().min(1),
  /** Structured so the "done?" answer can cite evidence. */
  doneCriteria: z.array(z.string().min(1)),
  status: GoalStatusSchema,
  artifactRef: z.string().min(1).optional(),
});
export type Goal = z.infer<typeof GoalSchema>;

// ---------------------------------------------------------------------------
// Run ingestion (adapter → core; capability level L0+)
// ---------------------------------------------------------------------------

export const REGION_KINDS = ['section', 'block', 'row', 'node'] as const;
export const RegionKindSchema = z.enum(REGION_KINDS);
export type RegionKind = (typeof REGION_KINDS)[number];

export const RunRegionSchema = z.object({
  /** The adapter's stable handle (data row id, block id + path). Identity is
   * (artifactId, runtimeKey) — present-block ids are never trusted for it. */
  runtimeKey: z.string().min(1),
  kind: RegionKindSchema,
  content: z.unknown(),
  evidenceIds: z.array(z.string().min(1)).optional(),
  /** v0.7 (D9): evidence the runtime observed independently. When present,
   * core derives region verification from these refs (see
   * core's `deriveRegionVerification`) instead of id-presence alone. */
  independentEvidence: z.array(EvidenceRefSchema).optional(),
});
export type RunRegion = z.infer<typeof RunRegionSchema>;

export const RunActionRequestSchema = z.object({
  actionType: z.string().min(1),
  inputs: z.unknown(),
  /** Gated requests become ActionProposals; ungated ones never touch the broker. */
  gated: z.boolean(),
});
export type RunActionRequest = z.infer<typeof RunActionRequestSchema>;

export const RunCheckpointRequestSchema = z.object({
  question: z.string().min(1),
  inputField: z.string().min(1),
});
export type RunCheckpointRequest = z.infer<typeof RunCheckpointRequestSchema>;

export const RunEventRecordSchema = z.object({
  /** The adapter's stable handle for this event (e.g. the runtime's event
   * id). Identity is (engagementId, runtimeKey) via the anchor keyed-upsert —
   * a re-dispatch that re-reports the key updates in place, never duplicates. */
  runtimeKey: z.string().min(1),
  /** The anchor kind the record projects to: `step` — task progress;
   * `claim` — the runtime's assertion about an outcome (a failure, an
   * abort). Never `region` — tabular content rides `regions[]`. */
  kind: z.enum(['step', 'claim']),
  content: z.unknown(),
  /** When the runtime emitted the event, when it carries one. */
  occurredAt: Rfc3339Schema.optional(),
  evidenceIds: z.array(z.string().min(1)).optional(),
  /** Evidence the runtime observed independently — drives the projected
   * anchor's verification exactly as it does for run regions. */
  independentEvidence: z.array(EvidenceRefSchema).optional(),
});

export type RunEventRecord = z.infer<typeof RunEventRecordSchema>;

// ---------------------------------------------------------------------------
// Constraint control (M7 7a — shared foundation, behavior lands in M7)
// ---------------------------------------------------------------------------

export const CONSTRAINT_KINDS = ['cost', 'rate', 'rule'] as const;
export const ConstraintKindSchema = z.enum(CONSTRAINT_KINDS);
export type ConstraintKind = (typeof CONSTRAINT_KINDS)[number];

export const ConstraintControlSchema = z
  .object({
    constraintId: UlidSchema,
    engagementId: z.string().min(1),
    kind: ConstraintKindSchema,
    /** The rule or predicate as authored. Cost and rate kinds carry numeric
     * guardrails below; rule carries free-form text evaluated by M7. */
    expression: z.string().min(1),
    recomputeMode: z.enum(['on_change', 'on_schedule', 'manual']),
    costCap: z.number().nonnegative().optional(),
    rateCap: z.number().int().nonnegative().optional(),
    /** Window, in ms, to which rateCap applies. Required with rateCap. */
    perWindowMs: z.number().int().positive().optional(),
    active: z.boolean().default(true),
    updatedAt: Rfc3339Schema,
  })
  .refine(
    (control) => control.rateCap === undefined || control.perWindowMs !== undefined,
    'rateCap requires a perWindowMs window',
  );
export type ConstraintControl = z.infer<typeof ConstraintControlSchema>;

// ---------------------------------------------------------------------------
// Media intake record (M7 7c — shared foundation, behavior lands in M7)
// ---------------------------------------------------------------------------

export const MEDIA_INTAKE_KINDS = ['voice', 'screenshot', 'photo', 'recording'] as const;
export const MediaIntakeKindSchema = z.enum(MEDIA_INTAKE_KINDS);
export type MediaIntakeKind = (typeof MEDIA_INTAKE_KINDS)[number];

/**
 * Short-lived record of sampled untrusted media (voice dictation,
 * screenshots, photos, short recordings). Redaction happens before any
 * persistence; records expire per tenant retention policy. The sanitizer
 * (M7 7c) owns the content rules — this is the typed contract only.
 */
export const MediaIntakeRecordSchema = z.object({
  intakeId: UlidSchema,
  engagementId: z.string().min(1),
  kind: MediaIntakeKindSchema,
  /** URI or handle of the sampled media (screenshot, raw response). */
  locator: z.string().min(1),
  mimeType: z.string().optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  contentHash: HashSchema.optional(),
  /** The sanitizer ran over this record. */
  sanitized: z.boolean().default(false),
  /** Secrets or personal data were redacted before persistence. */
  redacted: z.boolean().default(false),
  /** Intake records are ephemeral by design. */
  expiresAt: Rfc3339Schema,
  tenantId: z.string().min(1),
});
export type MediaIntakeRecord = z.infer<typeof MediaIntakeRecordSchema>;

// ---------------------------------------------------------------------------
// Companion session (M5 — type contract only; behavior and surfaces land in M5)
// ---------------------------------------------------------------------------

export const COMPANION_MODES = ['audio', 'video', 'screen'] as const;
export const CompanionModeSchema = z.enum(COMPANION_MODES);
export type CompanionMode = (typeof COMPANION_MODES)[number];

export const CompanionSessionSchema = z.object({
  sessionId: UlidSchema,
  engagementId: z.string().min(1),
  tenantId: z.string().min(1),
  /** Humans identified by session; agents as voice personas; observers. */
  participants: z.array(ActorSchema),
  modes: z.array(CompanionModeSchema).nonempty(),
  /** All-party consent for recording and transcription. */
  consent: z.boolean(),
  recording: z.boolean().default(false),
  transcriptPolicy: z.enum(['off', 'ephemeral', 'retained']).default('off'),
  createdAt: Rfc3339Schema,
  expiresAt: Rfc3339Schema.optional(),
});
export type CompanionSession = z.infer<typeof CompanionSessionSchema>;

// ---------------------------------------------------------------------------
// Tenant-authored policy (M6 — type contract only; execution lands in M6)
// ---------------------------------------------------------------------------

export const PolicySchema = z.object({
  policyId: UlidSchema,
  tenantId: z.string().min(1),
  version: z.number().int().positive(),
  scope: z.enum(['engagement', 'tenant']),
  actionTypes: z.array(z.string().min(1)).nonempty(),
  /** Shadow-mode default: evaluated and logged, never enforced until
   * agreement and audit thresholds are met (Platform §8). */
  riskTierCap: RiskTierSchema.default('medium'),
  reversibleOnly: z.boolean().default(true),
  ttlSeconds: z.number().int().positive().optional(),
  rateCap: z.number().int().nonnegative().optional(),
  requiredEvidence: z.array(z.string().min(1)).default([]),
  auditSamplingRate: z.number().min(0).max(1).default(0),
  killSwitch: z.boolean().default(false),
  shadowMode: z.boolean().default(true),
  createdBy: ActorSchema,
  createdAt: Rfc3339Schema,
});
export type Policy = z.infer<typeof PolicySchema>;

// ---------------------------------------------------------------------------
// Execution receipt (M6 — type contract only; broker issuance lands in M6)
// ---------------------------------------------------------------------------

export const ReceiptSchema = z.object({
  receiptId: UlidSchema,
  proposalId: z.string().min(1),
  /** Short-lived execution lease the receipt is bound to. */
  executionLeaseId: z.string().min(1).optional(),
  /** The approved inputsHash the lease was bound to. */
  inputsHash: HashSchema,
  outcomeRef: z.string().min(1),
  executedAt: Rfc3339Schema,
  executedBy: ActorSchema,
  tenantId: z.string().min(1),
  /** Hash of the signed receipt payload — links receipts into a chain of
   * custody with previousReceiptHash. */
  contentHash: HashSchema,
  previousReceiptHash: HashSchema.optional(),
  /** Broker signature over the receipt payload. */
  signature: z.string().min(1),
});
export type Receipt = z.infer<typeof ReceiptSchema>;

export const RunCompletedPayloadSchema = z.object({
  runId: z.string().min(1),
  /** Idempotency across adapter retries; ingestion dedupes on messageId. */
  attempt: z.number().int().min(1),
  regions: z.array(RunRegionSchema),
  /** Display hints, never identity — opaque to core by design. */
  present: z.array(JsonRecordSchema).optional(),
  actionRequests: z.array(RunActionRequestSchema).optional(),
  checkpointRequests: z.array(RunCheckpointRequestSchema).optional(),
  /** v0.9 (OD-41 D4, charter §5.4): the event stream — status updates and
   * errand steps projected as step/claim anchors. Optional and additive;
   * a run may carry events with an empty `regions` (no tabular artifact
   * required when the engagement is task or informational kind). */
  events: z.array(RunEventRecordSchema).optional(),
});
export type RunCompletedPayload = z.infer<typeof RunCompletedPayloadSchema>;

// ---------------------------------------------------------------------------
// Ingress mapping (declarative host config — OD-44 D3)
//
// A connection's ingress mapping declares how a host's hook pushes become
// wire events. Everything in this section is connection CONFIGURATION — none
// of it rides an event envelope, so the protocol version is untouched
// (no wire migration). The mappable list is an allow-list of L0/L1 event
// types (the Runtime Adapter Contract: L0 structured ingestion, L1 patches
// and checkpoints); the deny-list names the privileged families explicitly
// so the prohibition is legible and testable on its own — the broker is the
// sole writer of execution outcomes, and grant changes are the human's
// scoped-authority moves. A host can observe them, never produce them.
// ---------------------------------------------------------------------------

/** L0/L1 event types a host mapping may target. */
export const INGRESS_MAPPABLE_EVENT_TYPES = [
  'run_completed',
  'disclosure_created',
  'task_set',
  'task_status_changed',
  'patch_proposed',
  'checkpoint_created',
] as const;
export type IngressMappableEventType = (typeof INGRESS_MAPPABLE_EVENT_TYPES)[number];

/** Broker-executed and Grant event types — never mappable ingress targets. */
export const INGRESS_DENIED_EVENT_TYPES = [
  'action_executed',
  'action_failed',
  'grant_set',
] as const;
export type IngressDeniedEventType = (typeof INGRESS_DENIED_EVENT_TYPES)[number];

/**
 * Ingress fallback policies — a POLICY marker, never a wire event type.
 * `disclosure_observed` (the default): a hook push no rule mapped lands as
 * an observed L0 Disclosure — it never implies gating and never proposes an
 * action. `reject`: the push is refused. `disclosure_observed` must never
 * appear in EventSchemas — the core test suite pins that (P0-4).
 */
export const INGRESS_FALLBACK_POLICIES = ['disclosure_observed', 'reject'] as const;
export const IngressFallbackPolicySchema = z.enum(INGRESS_FALLBACK_POLICIES);
export type IngressFallbackPolicy = (typeof INGRESS_FALLBACK_POLICIES)[number];

/**
 * JSONPath-lite: a `$` root followed by dotted property segments and array
 * indices — nothing else. No filters, no scripts, no wildcards, no
 * recursion: the schema refuses a hostile selector before any evaluator
 * (D7) parses it.
 */
export const JsonPathLiteSchema = z
  .string()
  .max(256)
  .regex(/^\$(?:\.[A-Za-z_][A-Za-z0-9_]*|\[\d+\])*$/);
export type JsonPathLite = z.infer<typeof JsonPathLiteSchema>;

export const IngressRuleSchema = z.object({
  /** Where the rule looks in the pushed payload (for example `$.event_type`). */
  matchField: JsonPathLiteSchema,
  matchValue: z.union([z.string(), z.number(), z.boolean()]),
  /** The wire event a matching push becomes — L0/L1 only. */
  targetEventType: z.enum(INGRESS_MAPPABLE_EVENT_TYPES),
  /** Target payload key → source selector in the pushed payload. */
  fieldMap: z.record(z.string().min(1), JsonPathLiteSchema).optional(),
  /** Optional source selector for the anchor key — enables collision
   * detection (D8) for mapped activity. */
  targetAnchorKeyPath: JsonPathLiteSchema.optional(),
});
export type IngressRule = z.infer<typeof IngressRuleSchema>;

export const IngressMappingSchema = z.object({
  version: z.literal('1'),
  defaultFallback: IngressFallbackPolicySchema.default('disclosure_observed'),
  rules: z.array(IngressRuleSchema).max(32),
  /** Version-pinned ecosystem profile; agent-hooks omits it (unchanged). */
  preset: z.string().max(128).optional(),
});
export type IngressMapping = z.infer<typeof IngressMappingSchema>;

// ---------------------------------------------------------------------------
// Engagement root, anchors, disclosures, tasks (v0.9 — OD-41, charter §5.3)
// ---------------------------------------------------------------------------

export const ENGAGEMENT_LIFECYCLES = ['open', 'paused', 'settled', 'closed'] as const;
export const EngagementLifecycleSchema = z.enum(ENGAGEMENT_LIFECYCLES);
export type EngagementLifecycle = (typeof ENGAGEMENT_LIFECYCLES)[number];

export const CONTENT_KINDS = ['artifact', 'task', 'informational', 'hybrid'] as const;
export const ContentKindSchema = z.enum(CONTENT_KINDS);
export type ContentKind = (typeof CONTENT_KINDS)[number];

/** Charter §3: every Engagement carries an intent and a stance. Twelve cases,
 * four intents × three stances, met by the same primitives — not twelve
 * screens. Both fields are optional and additive: legacy Engagements have
 * neither, and nothing about existing Engagements changes. */
export const ENGAGEMENT_INTENTS = ['asking', 'showing', 'listening', 'collaborating'] as const;
export const EngagementIntentSchema = z.enum(ENGAGEMENT_INTENTS);
export type EngagementIntent = (typeof ENGAGEMENT_INTENTS)[number];

export const ENGAGEMENT_STANCES = ['serves', 'assists', 'represents'] as const;
export const EngagementStanceSchema = z.enum(ENGAGEMENT_STANCES);
export type EngagementStance = (typeof ENGAGEMENT_STANCES)[number];

/**
 * v0.9's root object. Every interaction between the human and the agent is
 * an Engagement; existing artifacts auto-wrap under a system engagement
 * with contentKind 'artifact' (the charter's wrap migration, expressed
 * additively). The lifecycle machine is enforced by core's validateEvent
 * (D2) — the schema carries the states.
 */
export const EngagementSchema = z.object({
  engagementId: z.string().min(1),
  tenantId: z.string().min(1),
  title: z.string().min(1),
  lifecycle: EngagementLifecycleSchema,
  contentKind: ContentKindSchema,
  /** v0.10 (charter §3): why the Engagement exists; absent on legacy ones. */
  intent: EngagementIntentSchema.optional(),
  /** v0.10 (charter §3): the agent's posture in it; absent on legacy ones. */
  stance: EngagementStanceSchema.optional(),
  participants: z.array(ActorSchema),
  headVersion: z.number().int().nonnegative(),
});
export type Engagement = z.infer<typeof EngagementSchema>;

export const ANCHOR_KINDS = [
  'region',
  'step',
  'claim',
  'disclosure',
  'custom',
  // v0.10 (charter §4.1 invariant 2): first-class addressable work units
  // beyond artifact-run regions.
  'decision',
  'action',
  'watch',
  'task',
  'media',
] as const;
export const AnchorKindSchema = z.enum(ANCHOR_KINDS);
export type AnchorKind = (typeof ANCHOR_KINDS)[number];

/**
 * Region generalized (charter §5.3): the epistemic taxonomy of addressable
 * work units, alongside the presentation taxonomy artifact-run regions
 * keep. `anchorId` is canonical and immutable; the deserializer alias
 * (charter §5.4) accepts `regionId`, and the parsed output carries only
 * the canonical spelling.
 */
export const AnchorSchema = z.preprocess(
  (value: unknown) => {
    if (typeof value !== 'object' || value === null) return value;
    const v = value as Record<string, unknown>;
    if (v['anchorId'] === undefined && v['regionId'] !== undefined) {
      return { ...v, anchorId: v['regionId'] };
    }
    return value;
  },
  z
    .object({
      anchorId: z.string().min(1),
      engagementId: z.string().min(1),
      /** The adapter's stable handle, when the anchor ingested from a run.
       * Identity is (engagementId, runtimeKey) — present-block ids are
       * never trusted for it. */
      runtimeKey: z.string().min(1).optional(),
      kind: AnchorKindSchema,
      /** Artifact-run regions keep the presentation discriminator
       * (section|block|row|node) so existing rendering and the
       * region-level staleness verdict are unchanged (OD-41 Gap 2). */
      regionKind: RegionKindSchema.optional(),
      content: z.unknown(),
      contentHash: HashSchema.optional(),
      /** The event that last touched this anchor. */
      lastModifiedEvent: z.string().min(1).optional(),
      verification: VerificationSchema,
      /** Never delete — dependents and history survive re-runs. */
      tombstone: z.boolean().default(false),
    })
    .superRefine((anchor, ctx) => {
      if (anchor.kind === 'region' && anchor.regionKind === undefined) {
        ctx.addIssue({
          code: 'custom',
          message:
            'an anchor of kind region must carry a regionKind discriminator (section|block|row|node)',
          input: anchor,
        });
      }
      if (anchor.regionKind !== undefined && anchor.kind !== 'region') {
        ctx.addIssue({
          code: 'custom',
          message: 'regionKind is only valid on an anchor of kind region',
          input: anchor,
        });
      }
    }),
);
export type Anchor = z.infer<typeof AnchorSchema>;

export const WatchRuleSchema = z.object({
  watchId: z.string().min(1).max(128), engagementId: z.string().min(1), label: z.string().min(1).max(128),
  eventTypes: z.array(z.string().min(1)).min(1).max(32), enabled: z.boolean().default(true),
  targetId: z.string().min(1).optional(), actorId: z.string().min(1).optional(),
  actorKind: z.enum(['human', 'agent', 'system', 'policy', 'observed']).optional(),
}).strict();
export type WatchRule = z.infer<typeof WatchRuleSchema>;
export const WatchMatchSchema = z.object({
  matchId: z.string().min(1), watchId: z.string().min(1), engagementId: z.string().min(1),
  eventType: z.string().min(1), targetId: z.string().optional(), eventSeq: z.number().int().nonnegative(),
  label: z.string().min(1), dismissed: z.boolean(),
}).strict();
export type WatchMatch = z.infer<typeof WatchMatchSchema>;

export const MediaTargetSchema = z.object({
  startMs: z.number().int().nonnegative().optional(), endMs: z.number().int().nonnegative().optional(),
  box: z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1), width: z.number().positive().max(1), height: z.number().positive().max(1) }).strict().refine((box) => box.x + box.width <= 1 && box.y + box.height <= 1, 'box must remain inside media').optional(),
}).strict().refine((target) => target.startMs !== undefined || target.box !== undefined, 'a timecode or box is required').refine((target) => target.endMs === undefined || target.startMs !== undefined && target.endMs > target.startMs, 'endMs must follow startMs');
export type MediaTarget = z.infer<typeof MediaTargetSchema>;

/** M7 7d: whole-media anchor content. The handle stays opaque; raw bytes and
 * transcripts never enter an Anchor/event. The staged blob may expire. */
export const MediaAnchorContentSchema = z.object({
  tenantId: z.string().min(1),
  intakeId: UlidSchema,
  kind: MediaIntakeKindSchema,
  locator: z.string().min(1),
  mimeType: z.string().optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  contentHash: HashSchema.optional(),
  expiresAt: Rfc3339Schema,
  title: z.string().max(256).optional(),
  description: z.string().max(4096).optional(),
  evidenceIds: z.array(z.string().min(1)).optional(),
  independentEvidence: z.array(EvidenceRefSchema).optional(),
  target: MediaTargetSchema.optional(),
  regionText: z.string().max(4096).optional(),
}).strict();
export type MediaAnchorContent = z.infer<typeof MediaAnchorContentSchema>;

export const MediaAnchorChangesSchema = z.object({
  title: z.string().max(256).nullable().optional(),
  description: z.string().max(4096).nullable().optional(),
  verification: VerificationSchema.optional(),
  evidenceIds: z.array(z.string().min(1)).nullable().optional(),
  independentEvidence: z.array(EvidenceRefSchema).nullable().optional(),
  target: MediaTargetSchema.nullable().optional(),
  regionText: z.string().max(4096).nullable().optional(),
}).strict().refine((value) => Object.keys(value).length > 0, 'at least one media anchor change is required');
export type MediaAnchorChanges = z.infer<typeof MediaAnchorChangesSchema>;

const MediaAnchorSchema = AnchorSchema.refine(
  (anchor) => anchor.kind === 'media' && MediaAnchorContentSchema.safeParse(anchor.content).success,
  'a media anchor requires kind media and valid media content',
);

export const DISCLOSURE_TYPES = ['answer', 'report', 'recommendation', 'ask', 'notice'] as const;
export const DisclosureTypeSchema = z.enum(DISCLOSURE_TYPES);
export type DisclosureType = (typeof DISCLOSURE_TYPES)[number];

/**
 * The charter §8 commitment lint: no state-changing or committing statement
 * can exist only as a Disclosure. A Disclosure whose content carries a
 * structured reference to a patch, grant, or action proposal is an attempt
 * to commit through the disclosure channel — refused at the schema. The
 * legitimate route is promotion to an Anchor, which re-lands the content
 * through the anchored-write path. Pure and deterministic so core (D2) can
 * reuse it.
 */
const COMMITMENT_REFERENCE_KEYS = new Set(['patchId', 'grantId', 'proposalId', 'actionProposalId']);

export function findCommitmentReference(value: unknown): string | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findCommitmentReference(item);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof value === 'object' && value !== null) {
    for (const [key, child] of Object.entries(value)) {
      if (COMMITMENT_REFERENCE_KEYS.has(key)) return key;
      const hit = findCommitmentReference(child);
      if (hit) return hit;
    }
  }
  return null;
}

/**
 * Typed, expiring agent-to-human communication (charter §3.6). The anti-
 * transcript stance made structural: what the agent SAYS is a Disclosure —
 * it cannot commit, change, or act. Expiry/acknowledge/promotion are
 * events, never mutations; `acknowledged`, `promotedToAnchorId` and
 * `verification` are fold-attached and never supplied by producers.
 */
export const DisclosureSchema = z
  .object({
    disclosureId: z.string().min(1),
    engagementId: z.string().min(1),
    /** The anchor the disclosure is attached to, when one exists. */
    anchorId: z.string().min(1).optional(),
    disclosureType: DisclosureTypeSchema,
    content: z.unknown(),
    evidenceIds: z.array(z.string().min(1)),
    /**
     * v0.10 (M0 0b): the disclosure's verification, fold-attached like
     * `acknowledged`. A Disclosure carries evidence IDs but no independent
     * refs, so the fold can only ever assign `cited` (IDs present) or
     * `unsupported` (none) — never `checked`. Producers may omit it; the
     * fold fills it in `disclosure_created` and on promotion.
     */
    verification: VerificationSchema.optional(),
    /** Disclosures are expiring by design — the anti-transcript stance. */
    expiresAt: Rfc3339Schema,
    /** Fold-attached (never supplied by producers). */
    acknowledged: z.boolean().default(false),
    /** Fold-attached: set by disclosure_promoted — the anchor the content
     * re-landed on. Never supplied by producers. */
    promotedToAnchorId: z.string().min(1).optional(),
  })
  .superRefine((disclosure, ctx) => {
    const hit = findCommitmentReference(disclosure.content);
    if (hit) {
      ctx.addIssue({
        code: 'custom',
        message: `a Disclosure cannot carry a commitment — content references ${hit} (charter §8 commitment lint); promote it to an Anchor instead`,
        input: disclosure,
      });
    }
  });
export type Disclosure = z.infer<typeof DisclosureSchema>;

export const TASK_STATUSES = ['queued', 'running', 'blocked', 'done', 'failed'] as const;
export const TaskStatusSchema = z.preprocess(
  // v0.10 (Platform §11): `queued` and `done` are canonical; legacy
  // `pending` and `completed` are aliases that normalize on parse. The
  // legacy spellings never appear in parsed output — nothing is silently
  // renumbered, and running/blocked/failed are unchanged.
  (value: unknown) => {
    if (typeof value !== 'string') return value;
    if (value === 'pending') return 'queued';
    if (value === 'completed') return 'done';
    return value;
  },
  z.enum(TASK_STATUSES),
);
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** What a blocked task waits on: a DecisionCheckpoint or an ActionProposal. */
export const BlockerRefSchema = z.object({
  kind: z.enum(['checkpoint', 'action_proposal']),
  id: z.string().min(1),
});
export type BlockerRef = z.infer<typeof BlockerRefSchema>;

/**
 * Task-shaped work as a peer primitive (charter OQ2, decided in OD-41):
 * status is a fold over task lifecycle events exactly as ActionProposal
 * status is — never a field someone sets. Steps are step-anchors keyed by
 * runtimeKey under the task's engagement.
 */
export const TaskSchema = z
  .object({
    taskId: z.string().min(1),
    engagementId: z.string().min(1),
    status: TaskStatusSchema,
    steps: z.array(AnchorSchema),
    /** Present when status is blocked — what the task waits on. */
    blockerRef: BlockerRefSchema.optional(),
  })
  .superRefine((task, ctx) => {
    if (task.steps.some((step) => step.kind !== 'step')) {
      ctx.addIssue({
        code: 'custom',
        message: 'task steps must be anchors of kind step',
        input: task,
      });
    }
  });
export type Task = z.infer<typeof TaskSchema>;

// ---------------------------------------------------------------------------
// The append-only event union (decision D1: the log is the only write path)
// ---------------------------------------------------------------------------

const CausalitySchema = z.object({
  runId: z.string().min(1).optional(),
  causationEventId: z.string().min(1).optional(),
});

function eventSchema<const T extends string, S extends z.ZodTypeAny>(type: T, payload: S) {
  return EnvelopeSchema.extend({
    type: z.literal<T>(type),
    payload,
    causality: CausalitySchema.optional(),
  });
}

export const EventSchemas = {
  run_completed: eventSchema(
    'run_completed',
    z.object({
      artifactId: z.string().min(1),
      run: RunCompletedPayloadSchema,
    }),
  ),
  patch_proposed: eventSchema(
    'patch_proposed',
    z.object({
      patch: ArtifactPatchSchema,
    }),
  ),
  patch_accepted: eventSchema(
    'patch_accepted',
    z.object({
      patchId: z.string().min(1),
      versionAfter: z.number().int().positive(),
      inverseOp: JsonRecordSchema,
    }),
  ),
  patch_rejected: eventSchema(
    'patch_rejected',
    z.object({
      patchId: z.string().min(1),
      reason: z.string().optional(),
    }),
  ),
  patch_marked_stale: eventSchema(
    'patch_marked_stale',
    z.object({
      patchId: z.string().min(1),
      baseVersion: z.number().int().nonnegative(),
      currentVersion: z.number().int().nonnegative(),
      /** v0.8 (D15): the conflict the verdict found, derived purely from
       * the pre-state. Resolution flows re-run the normal check battery —
       * a conflict report never turns `stale` into `accepted` without
       * passing it again. Absent on v0.7-shaped messages. */
      conflictReport: ConflictReportSchema.optional(),
    }),
  ),
  patch_superseded: eventSchema(
    'patch_superseded',
    z.object({
      patchId: z.string().min(1),
      supersededBy: z.string().min(1),
      /** v0.8 (D15): see patch_marked_stale. */
      conflictReport: ConflictReportSchema.optional(),
    }),
  ),
  region_edited: eventSchema(
    'region_edited',
    z.object({
      artifactId: z.string().min(1),
      regionId: z.string().min(1),
      content: z.unknown(),
      contentHash: HashSchema,
    }),
  ),
  change_reversed: eventSchema(
    'change_reversed',
    z.object({
      patchId: z.string().min(1),
      cascade: z.boolean(),
      reason: z.string().optional(),
    }),
  ),
  grant_set: eventSchema(
    'grant_set',
    z.object({
      grant: RegionGrantSchema,
    }),
  ),
  action_proposed: eventSchema(
    'action_proposed',
    z.object({
      proposal: ActionProposalSchema,
    }),
  ),
  action_approved: eventSchema(
    'action_approved',
    z.object({
      proposalId: z.string().min(1),
      /** D10: present only on the engine's policy-owned auto-approvals —
       * absence is a human approval. The log, not memory, records that no
       * human decided. */
      provenance: z.literal('auto_approved').optional(),
      /** v0.7 (D11/D12): the friction pass-through the human completed at
       * the Action Gate, relayed verbatim to the broker's wall at execute
       * time. Present only when the proposal declared an enforced friction
       * type and the human completed the control. */
      frictionAttestation: FrictionAttestationSchema.optional(),
      /** v0.8 (D16.2): advisory, client-measured reviewer telemetry —
       * never authority, see ReviewerTelemetrySchema. */
      reviewerTelemetry: ReviewerTelemetrySchema.optional(),
    }),
  ),
  action_rejected: eventSchema(
    'action_rejected',
    z.object({
      proposalId: z.string().min(1),
      reason: z.string().optional(),
    }),
  ),
  action_expired: eventSchema(
    'action_expired',
    z.object({
      proposalId: z.string().min(1),
    }),
  ),
  action_executed: eventSchema(
    'action_executed',
    z.object({
      proposalId: z.string().min(1),
      outcomeRef: z.string().min(1),
      /** v0.8 (D18): the broker's HMAC-signed execution receipt, captured
       * back as evidence. Produced in exactly one place (the broker at
       * execute time) and attached by the fold — the one-capture contract.
       * Its `independentVerificationStatus` is `verified` because the
       * broker is the independent party by construction. */
      receipt: EvidenceRefSchema.optional(),
    }),
  ),
  action_failed: eventSchema(
    'action_failed',
    z.object({
      proposalId: z.string().min(1),
      error: z.string().optional(),
    }),
  ),
  action_reversed: eventSchema(
    'action_reversed',
    z.object({
      proposalId: z.string().min(1),
    }),
  ),
  checkpoint_created: eventSchema(
    'checkpoint_created',
    z.object({
      checkpoint: DecisionCheckpointSchema,
    }),
  ),
  checkpoint_answered: eventSchema(
    'checkpoint_answered',
    z.object({
      checkpointId: z.string().min(1),
      optionLabel: z.string().min(1).optional(),
      customInput: z.string().optional(),
      payloadPatch: JsonRecordSchema.optional(),
    }),
  ),
  checkpoint_expired: eventSchema(
    'checkpoint_expired',
    z.object({
      checkpointId: z.string().min(1),
    }),
  ),
  checkpoint_cancelled: eventSchema(
    'checkpoint_cancelled',
    z.object({
      checkpointId: z.string().min(1),
    }),
  ),
  question_opened: eventSchema(
    'question_opened',
    z.object({
      thread: QuestionThreadSchema,
    }),
  ),
  question_answered: eventSchema(
    'question_answered',
    z.object({
      threadId: z.string().min(1),
      turn: QuestionTurnSchema,
    }),
  ),
  /** Human follow-up or clarification appended to an open thread. */
  question_followup: eventSchema(
    'question_followup',
    z.object({
      threadId: z.string().min(1),
      turn: QuestionTurnSchema,
    }),
  ),
  question_marked_stale: eventSchema(
    'question_marked_stale',
    z.object({
      threadId: z.string().min(1),
    }),
  ),
  goal_set: eventSchema(
    'goal_set',
    z.object({
      goal: GoalSchema,
    }),
  ),
  /** D16.2: the tenant's frictionPolicy override valve, recorded in the
   * log so the fold's adaptive friction verdicts replay exactly. The
   * fold applies events in seq order — the latest event wins. A tenant
   * disabling adaptation appends `{ adaptive: false }`. */
  policy_updated: eventSchema(
    'policy_updated',
    z.object({
      frictionPolicy: FrictionPolicySchema,
    }),
  ),
  // --- v0.9 (OD-41): the engagement, disclosure, and task families -------
  engagement_opened: eventSchema(
    'engagement_opened',
    z.object({
      engagement: EngagementSchema,
    }),
  ),
  engagement_lifecycle_changed: eventSchema(
    'engagement_lifecycle_changed',
    z.object({
      engagementId: z.string().min(1),
      lifecycle: EngagementLifecycleSchema,
    }),
  ),
  disclosure_created: eventSchema(
    'disclosure_created',
    z.object({
      disclosure: DisclosureSchema,
    }),
  ),
  disclosure_acknowledged: eventSchema(
    'disclosure_acknowledged',
    z.object({
      disclosureId: z.string().min(1),
    }),
  ),
  disclosure_expired: eventSchema(
    'disclosure_expired',
    z.object({
      disclosureId: z.string().min(1),
    }),
  ),
  disclosure_promoted: eventSchema(
    'disclosure_promoted',
    z.object({
      disclosureId: z.string().min(1),
      /** The anchor the content re-landed on (the fold attaches
       * promotedToAnchorId from this). */
      anchorId: z.string().min(1),
    }),
  ),
  task_set: eventSchema(
    'task_set',
    z.object({
      task: TaskSchema,
    }),
  ),
  task_status_changed: eventSchema(
    'task_status_changed',
    z.object({
      taskId: z.string().min(1),
      status: TaskStatusSchema,
      /** BlockerRef resolution: present when the change blocks or re-points
       * the task; absent when the change clears the blocker. */
      blockerRef: BlockerRefSchema.optional(),
    }),
  ),
  // --- v0.10 (M0f): M7 early shared foundations -----------------------------
  constraint_control_set: eventSchema(
    'constraint_control_set',
    z.object({
      control: ConstraintControlSchema,
    }),
  ),
  watch_rule_set: eventSchema('watch_rule_set', z.object({ rule: WatchRuleSchema })),
  watch_match_dismissed: eventSchema('watch_match_dismissed', z.object({ watchId: z.string().min(1), matchId: z.string().min(1) })),
  media_intake_recorded: eventSchema(
    'media_intake_recorded',
    z.object({
      intake: MediaIntakeRecordSchema,
    }),
  ),
  media_anchor_promoted: eventSchema('media_anchor_promoted', z.object({ anchor: MediaAnchorSchema })),
  media_anchor_updated: eventSchema('media_anchor_updated', z.object({
    anchorId: z.string().min(1), operationId: z.string().min(1),
    changes: MediaAnchorChangesSchema, inverse: MediaAnchorChangesSchema,
  })),
  media_anchor_reversed: eventSchema('media_anchor_reversed', z.object({
    anchorId: z.string().min(1), operationId: z.string().min(1),
  })),
} as const;

export const HAUX_EVENT_TYPES = Object.keys(EventSchemas) as HauxEventType[];
export type HauxEventType = keyof typeof EventSchemas;

export const HauxEventSchema = z.discriminatedUnion('type', [
  EventSchemas.run_completed,
  EventSchemas.patch_proposed,
  EventSchemas.patch_accepted,
  EventSchemas.patch_rejected,
  EventSchemas.patch_marked_stale,
  EventSchemas.patch_superseded,
  EventSchemas.region_edited,
  EventSchemas.change_reversed,
  EventSchemas.grant_set,
  EventSchemas.action_proposed,
  EventSchemas.action_approved,
  EventSchemas.action_rejected,
  EventSchemas.action_expired,
  EventSchemas.action_executed,
  EventSchemas.action_failed,
  EventSchemas.action_reversed,
  EventSchemas.checkpoint_created,
  EventSchemas.checkpoint_answered,
  EventSchemas.checkpoint_expired,
  EventSchemas.checkpoint_cancelled,
  EventSchemas.question_opened,
  EventSchemas.question_answered,
  EventSchemas.question_followup,
  EventSchemas.question_marked_stale,
  EventSchemas.goal_set,
  EventSchemas.policy_updated,
  EventSchemas.engagement_opened,
  EventSchemas.engagement_lifecycle_changed,
  EventSchemas.disclosure_created,
  EventSchemas.disclosure_acknowledged,
  EventSchemas.disclosure_expired,
  EventSchemas.disclosure_promoted,
  EventSchemas.task_set,
  EventSchemas.task_status_changed,
  EventSchemas.constraint_control_set,
  EventSchemas.watch_rule_set,
  EventSchemas.watch_match_dismissed,
  EventSchemas.media_intake_recorded,
  EventSchemas.media_anchor_promoted,
  EventSchemas.media_anchor_updated,
  EventSchemas.media_anchor_reversed,
]);
export type HauxEvent = z.infer<typeof HauxEventSchema>;

/** Validate-and-parse an event from the wire. The State Engine's entry point. */
export function parseEvent(data: unknown): HauxEvent {
  return HauxEventSchema.parse(data);
}
