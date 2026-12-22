# The Haux host contract in stage7

The career and songwriter assistants implement the generic host contract
[Haux](https://github.com/cpravetz/haux) v0.13 exposes: every stage7 Skill
run becomes one contract-valid `ActionProposal`, high-risk runs surface for
a human Gate decision and never execute without one, everything else is
labeled `observed`, and no assistant ever holds a credential.

## What implements the contract

| File | Role |
|---|---|
| `haux/host-contract.ts` | The contract itself: risk-tier attestation, M3 enforcement derivation, schema-validated proposal construction. Pure over its inputs. |
| `haux/run-seam.ts` | The only place the contract touches a live run: records one proposal per run, best-effort by contract. |
| `haux/proposal-store.ts` | The governance record store (in-memory + JSONL), keyed by executionId. Deliberately separate from the Skill EventLog, whose `recent()` surface is the business-event stream. |
| `haux/vendored/` | The pinned @haux/protocol + @haux/core policy slice, verbatim. |
| `../services/tool-executor-approvals.ts` | stage7's confirmation halt — the human Gate itself. Unchanged. |

Wiring: both run paths in `services/tool-executor-core.ts` record the
proposal immediately after the Gate halt — a gated run halts first, so a
proposal exists for a run that never executed.

## Vendored source provenance

- Source repo: `cpravetz/haux`, branch `v0.13`.
- **Pinned commit: `bef99ad1325ce1cca7327ace37e9f183249c2859`** ("F4 fix").
- License: Apache-2.0 — vendored verbatim as `haux/vendored/haux-LICENSE`.
- What is vendored:
  - `vendored/protocol/` — `@haux/protocol` `src/` in full (`index.ts`,
    `schema.ts`, `embed.ts`): the wire schema, `ActionProposalSchema`,
    `SCHEMA_VERSION '0.9'`, risk/friction vocabularies.
  - `vendored/core/` — the dependency-closed policy slice of
    `@haux/core` `src/`: `policy.ts`, `risk.ts`, `friction.ts`,
    `policyEvaluator.ts`, `policyShadow.ts`, `util.ts`, `errors.ts`,
    behind a selective local barrel (mirroring haux's own barrel style —
    both `risk.ts` and `policyEvaluator.ts` define `RANKED_TIERS`).
- The only edit: a mechanical import rewrite in the core slice —
  `@haux/protocol` → `../protocol/index` — because the vendored copy is not
  an npm package. Protocol sources and everything else are byte-for-byte
  upstream; nothing is a stub.
- To verify the pin: `git -C <haux clone> rev-parse bef99ad` and diff
  `packages/protocol/src` against `haux/vendored/protocol`.

Zod is not vendored: the protocol imports `zod`, already a tool-executor
dependency (`^4.6.6`).

## The contract mapping

| Haux concept | stage7 implementation |
|---|---|
| Risk tier attestation | The Skill author's `confirmBeforeSend` flag, sharpened by `sideEffectClass` (`read`/`idempotent-write` → low, otherwise medium, attested → high). Derived from the tool, never accepted from the caller — a proposal cannot self-declare observed. |
| The Gate | stage7's existing confirmation halt (`enforceConfirmation`): a gated run throws `ConfirmationRequiredError` before any handler runs. |
| `gated` enforcement | M3: a high-tier proposal is ALWAYS gated. It records `proposed`; it never executes without the human decision. |
| `observed` enforcement | Everything below the escalation tier: the run proceeds and the proposal records `executed` — recorded as already executed, never queued for approval. |
| Policy evaluation | M6 `evaluateActionPolicy` runs through the vendored evaluator when a tenant action policy is in force. Shadow mode evaluates and records, never enforces: the M3 label stands regardless of the shadow verdict. |
| Policy narrowing | `effectiveEscalationTier` (vendored `risk.ts`): a tenant may tighten the escalation tier below the shipped `high`; a loosening value is clamped back. The same clamp holds for the M6 risk-tier cap. |
| Reversal / inverses | Honored through the contract's stored inverses; stage7 does not add a reversal path here. |
| Credentials | Never enter a proposal: the preview is the manifest's action label with an empty payload; the run input appears only as a sha256 digest (`contentHash`). Credential resolution stays in stage7's vault path. |
| Actor identity | `stage7AgentActor(assistantId)` — `{ kind: 'agent', id: <assistant> }` (e.g. `career`, `songwriter`). |

Default tenant id when a deployment names none: `stage7-local`.

Policy sources are process-level (`setHauxPolicySources`): `null` ships the
defaults; a deployment narrows them before the first run. They are read at
call time, never cached.

## The assistants covered

- **Career Coach** (`career`, 20 Skills): two attest `confirmBeforeSend`
  (`career-application-execution`, `career-networking-outreach`) → gated;
  the rest flow through as observed. Every run records a proposal.
- **Songwriter** (`songwriting`, 1 Skill): nothing attests → observed.
  Every run records a proposal.

The seam is not assistant-specific: it sits in the executor's run paths, so
any tool any assistant runs gets the same contract treatment.

## Verification

```bash
# conformance (21 tests: gate refusal, approval, observed labels,
# credential non-leakage, shadow evaluation, narrowing, wire validity)
npx jest --testPathPatterns=haux-host-contract -w @stage7/tool-executor

# the full tool-executor suite — failure set must equal the pre-change
# baseline (bubblewrap plugin-isolation suites fail fast without bwrap)
npx jest -w @stage7/tool-executor

# build, lint, manifest validation
npm run build && npm run lint && npm run adk:validate -w @stage7/tool-executor
```

No running Haux server is required: the conformance suite uses a synthetic
caller, mirroring haux's own boundary-test discipline.
