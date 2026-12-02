# Comprehensive Audit Report: Design Document vs Implementation — v8

**Compared against:** `assistants_design_0922_v9.md` (assistant section headings restructured to `CA-nn`, rows unchanged).
**Supersedes:** `Comprehensive Audit Report - Design Doc v7.md`, left untouched on disk so the earlier findings stay auditable. Where v7 is now wrong, this report says so explicitly rather than quietly dropping the claim.

**Test status (2026-12-02):** `npm test --workspace=@stage7/tool-executor -- --runInBand` → **95 suites / 3079 tests passing, 0 failures.** The red state recorded as *current* in v7 was generated against a stale `@stage7/shared/dist` (the workspace-local build predating the tenant-context middleware). After `npm run build` in `shared/`, the suite is green. Nothing in `services/tool-executor` was changed to get there.

**Verification method.** Every table below is generated from `buildCatalog()` — the live ADK catalog of blueprints — via `scripts/registry-audit-facts.ts`, not from grepping source. Input-schema observations were measured by walking each canonical skill's `inputSchema.properties` and counting opaque `type: object` leaves, nested properties, and array-of-object elements. The v9 design rows were parsed with a script, not re-typed. Where a statement could not be measured, it says "unverified".

---

## 0. What changed since v7 — read this first

### 0.1 Skill **tiers were removed by decision.** v7's tier and gate findings are withdrawn.

> **Resolved on the tierless branch (2026-12-02).** The residual tier code this section described has since been removed: `GovernanceTier` and `TIER_BEHAVIOUR` are deleted (zero occurrences remain) and `tier` is no longer a field on any skill. Gating is now `confirmBeforeSend` alone. Where a claim below asserts tier code still exists, it has been marked with a resolution note.

v7 judged skills against a `Tier = Advise | Aid | Represent` model (its §0.3/§0.9 framing), and its per-assistant sections repeatedly call an assistant "internally inconsistent" for being `aid` but carrying a gate, or not being `represent` when the design says so. **The tier model is no longer a design element.** The live catalog carries no tier vocabulary; ~~`GovernanceTier` survives in code (`src/adk/types.ts:120`) only as a required enum whose values are meaningless once the tiers are gone~~ *(resolved on the tierless branch: `GovernanceTier` has been deleted; no enum survives in the codebase)*.

Consequences, applied throughout this report:

| v7 statement | v8 position |
|---|---|
| "Represent in design, *aid* in code" (Sales, Event, Product, Hotel) | **Not a gap.** There is no Represent/Aid distinction to differ on. A difference is now only *what the gate actually does*. |
| "`aid` skill gating on confirmation is internally inconsistent" (Event, Hotel) | **Not a gap.** Gate state is a property of the skill, not of a tier. |
| "`marketing-seo` actions map to a tier" | Superseded. Read gate state directly (`confirmBeforeSend`; `TIER_BEHAVIOUR` no longer exists — resolved on the tierless branch), not the tier label. |
| "Skill ID mismatch should be resolved by publishing a tier map" | Withdrawn. |

What remains auditable is the **gate contract**, which is concrete and runtime-honoured:

- ~~`TIER_BEHAVIOUR` (`src/adk/gates.ts:30-49`) drives whether a skill is **halted before its handler runs**; its key is the tier, its *values* (`requiresConfirmation`, `dryRunAllowed`) are the only part that matters now~~ *(resolved on the tierless branch: `TIER_BEHAVIOUR` has been deleted from `gates.ts`; the gate itself — `effectiveGate`, keyed on the skill's `confirmBeforeSend` flag — now drives the halt)*.
- `confirmBeforeSend` on the Tool is the per-skill flag the executor reads.
- The behavioural predicate used by the test suite (`src/__tests__/confirmation-gate.ts`) — *the runtime gate marks it, OR it declares an external-action contract whose action is not read-only* — is now the authoritative definition of "this skill mutates".

**Residual code debt (new).** ~~`tier` is still a **required** field on every skill (`src/adk/types.ts:120`) and is still fed into `TIER_BEHAVIOUR`. With the concept removed, the field is a label nobody reads. Audit §A.1 records this; it is a one-line schema change plus a small sweep of skill files, not a redesign.~~ *(Resolved on the tierless branch: the `tier` field was removed from every skill; §A.1 below is closed.)*

### 0.2 Other architectural changes since v7

| Change | Effect on this report |
|---|---|
| **`creative` assistant removed.** No Creative assistant, no `creative-drafting` skill, no reference to `creative_drafting` anywhere in the codebase or in v9. | v7 §F.1, §F.2 (Pass V) and §5b ("Decide what `creative-drafting` is") are **CLOSED by removal.** |
| **Reference pickers shipped.** `SchemaFields.tsx` renders `x-referenceSource` fields as a picker (`SfReferencePicker`, lines 318-422) backed by `GET /tools/reference-data/:sourceId`. | **Partially closes review questions 4 and 5** — see §Q.4. |
| **Operational splits now cover scheduled counterparts.** Education, Legal, Support, Scriptwriter, Product and Sports each gained a `*-scheduled`, `*-user`, `*-notifier` or `-ad-hoc` sibling. | Triggers now MATCH design in most domains; the cost is a new class of defect (§4.4). |
| **`product-analytics-insight` split into `product-data-analysis-user` + `product-insights-scheduled`.** | v7's "ID mismatch remains / orphan file" item is **superseded** — see §P.16. |
| **`sports-ingame-predictive-modeling` split** into `sports-predictor-ad-hoc` (user) + `sports-ingame-predictive-modeling-scheduled` (schedule). | v7's "still EXTRA vs design" is **superseded** — neither ID is in design, but both are split children of a design row. |
| `@stage7/shared` `dist/` no longer matches `src/`. | Test status in v7 was measured against a stale build. |

### 0.3 Measured totals

| | Count |
|---|---|
| Assistants | **21** (v9 defines 21; the v7 "22-vs-21" note is closed) |
| Registered skills/tools | **168** |
| Canonical (user-facing) skills | **114** |
| Base tools (`isSkill === false`) | **54** |
| Trigger kinds across canonical skills | `user` 77, `schedule` 36, `event` 31 |
| Canonical skills with **more than one** trigger | **20** |
| Design rows with **no** canonical skill in code | **0** |
| Canonical skills with **no** design row | **13** (all split children or operational-offset siblings) |

---

## 1. Per-assistant audit

Format: `skill | trigger (impl) | required inputs | inputs shown in the panel`. Gate means `confirmBeforeSend` (the `TIER_BEHAVIOUR` tier map referenced here when this report was written was removed on the tierless branch — no tier map exists anymore). "Panel fields" counts leaves the `SchemaFields` component renders, including nested object properties.

### 1.1 Career — design 10 skills / 10 tools; **impl 10 canonical + 10 base**

| Skill | Design | Impl | Status |
|---|---|---|---|
| `career-job-market-positioning-evaluator` | Schedule | schedule | **MATCH** |
| `career-interview-compensation-battlecard-creator` | Event | user | trigger differs |
| `career-governed-application-outreach-manager` | User | user, gate | **MATCH** |
| `career-job-discovery-fit-ranking` | Schedule | user | trigger differs |
| `career-application-execution-orchestrator` | User | user, gate | **MATCH** |
| `career-upskill-role-targeted-learning-planner` | Event | user | trigger differs |
| `career-interview-practice-mock-interviewer` | User | user | **MATCH** |
| `career-pipeline-outcome-tracker` | Event | user | trigger differs |
| `career-resume-template-manager` | User | user | **MATCH** |
| `career-portal-recruiter-workflow` | Event | user, gate | trigger differs |

**Fixed:** the five `Event`/`Schedule`-vs-`User` divergences carried forward from v7 are still there and still need a ruling, but they are now the only trigger defect in Career — nothing is missing, nothing is over-declared. All three skills that act on an external system carry a gate. This assistant has the **best-developed input model in the codebase**: `career-job-discovery-fit-ranking` exposes `jobTitles`, `companies`, `locations`, `minSalary` (all plain, pickable inputs), and `career-application-execution-orchestrator` takes `targetRoles` rather than raw posting objects — the exact pattern the other assistants are missing.

**Remaining:** `career-job-discovery-fit-ranking` accepts a free-text `jobTitles` array with no picker, so Discover → Choose → Rank is still two manual retypes apart. See §A.3.

### 1.2 Executive — design 6 skills / 1 tool; **impl 6 canonical + 1 base**

| Skill | Design | Impl | Panel fields | Status |
|---|---|---|---|---|
| `executive-leadership-advisory` | User | user | **23** | **MATCH** on trigger; **input defect** |
| `executive-dev-career` | Schedule | user | 9 | trigger differs |
| `executive-feedback` | Event | user | 10 | trigger differs |
| `executive-risk-scenario` | User | user | 9 | **MATCH**; **input defect** |
| `executive-speech-communication-copilot` | — | user | **12** | no design row |
| `executive-time-strategic-focus-proxy` | — | event | 10 | no design row; **identifier inputs** |

**Correction to v7:** v7 recorded `executive-time-strategic-focus-proxy` as carrying *two* triggers and violating §0.14. It now declares **one** (`event`). That finding is withdrawn.

**Still open — questions 4 and 5.** All four design-listed skills require `focusArea`, and `executive-leadership-advisory` exposes **23** fields in the panel for a skill a user will mostly arrive at with the question already typed (`in=input` in v7's vocabulary). At *runtime* only `question` is read — the other 22 fields, including the nine that belong to the *other* three executive skills (`strengths`, `gaps`, `competencies`, `dimensions`, `transcript`, `sessions`, `topics`, `sessionCount`), are ignored. The design's one-line description — *"one senior operator's second opinion on a leadership question"* — and a 23-field form are not the same product.

**New:** `executive-time-strategic-focus-proxy` takes `timeRange`, `conflictId`, `meetingId` and `chiefOfStaffContact` — three identifiers a user cannot plausibly know and one raw contact string. This is the same class of defect `lead-deal-advisory` had (`companyDomain`, `meddpicc`). See §A.2.

### 1.3 Sales — design 3 skills / 3 tools; **impl 4 canonical + 3 base**

| Skill | Design | Impl | Panel fields | Status |
|---|---|---|---|---|
| `lead-deal-advisory` | Schedule | user | 4 — `weights` is raw JSON | trigger differs; **input defect** |
| `outreach-drafting` | User | user | 8 | **MATCH**; `customTemplate` free text |
| `pipeline-ops` | Event | user, gate | **17** — multiple modes in one schema | trigger differs; **input defect** |
| `sales-account-brief-generator` | — | user | 6 | no design row |

**Question 7 still open, and worse than read from the schema alone.** `lead-deal-advisory` demands the user supply `weights` (a JS object) and `threshold`/`hotThreshold` — a scoring configuration, before the skill can score anything. Its whole job is to decide those, and it asks the user to decide first. The JSON-shaped `weights` field renders as a free-text textarea; a user who types `0.4, 0.3, 0.3` gets silent `{}`.

**Correction:** v7 listed Sales as 3 skills. There is a **fourth** canonical skill, `sales-account-brief-generator`, created since v7 and with no design row.

### 1.4 Event — design 3 skills; **impl 6**

| Skill | Design | Impl | Status |
|---|---|---|---|
| `event-planning-budgeting` | User | user | **MATCH** |
| `event-vendor-contract-management` | Event | event, gate | **MATCH** |
| `event-day-of-operations` | Event | event, gate | **MATCH** |
| `event-checkin-guest` | — | event+user, gate | **NEW** — 2 triggers |
| `event-update-seating` | — | user+event, gate | **NEW** — 2 triggers |
| `event-log-incident` | — | user+event, gate | **NEW** — 2 triggers |

**Fixed:** all three design rows now match. Design §Event §3 describes ON-SITE as the day-of phase as a work surface; the three new skills are that surface split by **individual verb** rather than by trigger boundary, which is why all three had to declare two triggers. That is the split pattern §6 warns against: per-action granularity produces a skill whose trigger cannot be single.

**v7 "fixed":** v7 called them "operational children" of `event-day-of-operations` to explain why they were not trigger defects. The design never names them. They are undesigned skills with two triggers each.

### 1.5 Restaurant — design 5 skills; **impl 5**

| Skill | Design | Impl | Required | Panel | Status |
|---|---|---|---|---|---|
| `restaurant-menu-engineering-cost-strategist` | Schedule | user | — | **11**, six of them raw JSON | trigger differs; **question 3 still open, verbatim** |
| `restaurant-shift-prep-list-copilot` | Schedule | user+schedule | — | 9 | 2 triggers |
| `restaurant-reservations-guest-profile-manager` | Event | user+event, gate | **none** | 11 | 2 triggers |
| `restaurant-supply-chain-inventory-reorder-manager` | Event | user+event, gate | — | 12 | 2 triggers |
| `restaurant-financial-forecast-evaluator` | Schedule | schedule | — | **12**, plus 2 identifier fields | **MATCH** on trigger |

**Question 3 was not fixed, only reworded.** The six inputs v7 called out — `popularity`, `profitability`, `ingredientCosts`, `categories`, `quantities`, and now `competitorPrices` — are still `type: object` with no `properties`, so the panel renders each as a **free-text textarea expecting raw JSON**. There is still no entry control. The handler (`restaurant-menu-engineering-cost-strategist.ts:64-78`) reads `Number(popMap[id])` and falls back to `50` / `0.3` on any unparseable entry, so a malformed mapping produces a full quadrant report computed on invented popularities with no warning. That is worse than an empty form: it is a confident wrong answer.

**v7 was wrong here.** v7 §7 said the reservations skill "now has **no required inputs at all**, which fixes the 'no entry control' complaint". It did not fix it. `status`, `partySize`, `date`, `tableId` are all single-valued, so a user can set exactly one reservation; the handler switches on `input.status`, and the skill that acts on the user's behalf now has **no required input** — it will happily "manage" a reservation identified by nothing.

**Also open:** `restaurant-financial-forecast-evaluator` takes `date` *and* `dateRange`, and asks for single-period revenue *and* a period comparison, in one flat schema. Same mode-coupling as `pipeline-ops`.

### 1.6 Content — design 3 skills / 3 tools; **impl 3 canonical + 3 base**

| Skill | Design | Impl | Status |
|---|---|---|---|
| `content-strategy-seo-evaluator` | Schedule | schedule+user | 2 triggers |
| `editorial-calendar-article-copilot` | Event (strategy output) | event+user | 2 triggers |
| `governed-publishing-cms-dispatcher` | Event (draft approved) | event+user, gate | 2 triggers |

**Fixed:** per-skill `content-triggers.ts` is real; there is no shared three-trigger bundle any more. The strategy → draft → publish edge is named in the trigger text, but the actual `Consumes`/`Produces` wiring is still **unverified in code** (no test asserts the sequence; see §A.5).

**Remaining:** all three still carry two triggers. The "where a skill genuinely spans invocation modes, split it" rule (§A.5 of the design) has been applied in Education, Legal and Support but not here.

### 1.7 Songwriter — design 4 skills / 1 tool; **impl 4 canonical + 1 base**

| Skill | Design | Impl | Required | Status |
|---|---|---|---|---|
| `songwriter_genre_trend_evaluator` | Schedule | schedule | `genre` | **MATCH** — one implementation now |
| `songwriting_lyric_prosody_evaluator` | Event | user | `lyrics` | trigger differs |
| `songwriting_musical_lyric_cocreation` | User | user | `theme` | **MATCH** |
| `songwriting_lead_sheet_demo_dispatcher` | User | user, gate | `format` | **MATCH**; question 1 open |

**Fixed since v7:** (a) the duplicate `creative/songwriter-genre-trend-evaluator.ts` is gone — one implementation. (b) The mixed underscore/kebab ID convention **still exists** (`songwriting_*` vs `songwriter_genre_trend_evaluator`), but it is no longer a product defect: workflow stages now key on the real IDs. The tests pass. Kept as cosmetic debt only.

**Question 1 partly answered, partly still open.** The ID field a user was asked to fill (`draftId`) is **no longer required** — only `format` is. The jargon title is unchanged. What "Demo Asset Dispatcher" now means *in code* is: take a song and render it as a lead sheet or a demo file. Whether the user is meant to type `format` also remains open; it renders as a select, so at least it is not free text.

**Question 2 — reproduced, not fixed.** See §Q.2, which is a live finding against the current generator.

### 1.8 Scriptwriter — design 4 skills / 1 tool; **impl 5 canonical + 1 base**

| Skill | Design | Impl | Status |
|---|---|---|---|
| `scriptwriting-genre-market-evaluator` → `…-user` | Schedule | user | trigger differs |
| `scriptwriting-market-report-scheduled` | (none) | schedule | split child — no design row |
| `scriptwriting-scene-beat-dialogue-copilot` | User | user | **MATCH** |
| `scriptwriting-narrative-arc-pacing-evaluator` | Event | user | trigger differs |
| `scriptwriting-script-formatting-submission-manager` | Event | user, gate | trigger differs |

**The "cleanest assistant in the codebase" claim in v7 is withdrawn.** It was `MATCH` on all four rows only because v7 compared trigger *presence*, not kind, for this domain; on the design's Schedule/Event this assistant now has **four** trigger divergences. The cause is the same split pattern: the design's schedule row is implemented as `…-user`, and the design's event rows are user-initiated.

### 1.9 Sports — design 6 skills; **impl 8**

| Skill | Design | Impl | Status |
|---|---|---|---|
| `sports-tactical-roster-evaluator` | Event (pre-match) | event | **MATCH** |
| `sports-battlecard-creator` | Event (pre-match) | event | **MATCH** |
| `sports-scouting-alert-dispatcher` | Event (player state change) | event, gate | **MATCH** |
| `sports-matchup-odds-explainer` | Event (odds available) | event | **MATCH** |
| `sports-bankroll-co-pilot` | Schedule | schedule | **MATCH** |
| `sports-line-alert-dispatcher` | Event (line movement) | event, gate | **MATCH** |
| `sports-predictor-ad-hoc` | — | user | split child — 2 rows for 1 design row |
| `sports-ingame-predictive-modeling-scheduled` | Event (missing in design) | schedule | split child — **trigger now differs** |

**Fixed:** all six design rows match, including the in-game row v7 called *EXTRA*: the old `sports-ingame-predictive-modeling` is gone and is now two skills, one ad-hoc/user and one scheduled. The DEC-010 dual-group isolation is preserved.

**Corrected:** the split changed the design row from `Event` to `schedule` for the scheduled half — the design row for in-game says `Event` (pre-match/pre-game), and `sports-predictor-ad-hoc` is `user`. So the design's one row is now *two* skills, neither of which fires on the design's Event. That is the same "split by mode instead of by trigger" pattern.

**Withdrawn:** v7 said "All 7 sports skills have `isSkill=false`, inconsistent with other assistants". All 8 are `isSkill` canonical in the live catalog. That observation no longer reproduces.

### 1.10 Finance — design 4 skills; **impl 4**

| Skill | Design | Impl | Status |
|---|---|---|---|
| `finance-modeling-analysis` | Schedule | schedule | **MATCH** |
| `risk-regulatory-advisory` | Schedule | schedule | **MATCH** — but `entityId` required |
| `budget-tracking` | Schedule | schedule, gate | **MATCH** |
| `reporting-data-ops` | Schedule | schedule, gate | **MATCH** |

**Status: matches design on every row.** No remaining discrepancies on trigger, ID, gate or count.

Two input observations, neither a design violation: `finance-modeling-analysis` now declares **zero** input fields (it runs entirely from configuration), and `risk-regulatory-advisory` requires a raw `entityId`. Both are §A.2 idiom, not gaps against this design.

### 1.11 Wealth (Investment) — design 4 skills; **impl 4**

| Skill | Design | Impl | Status |
|---|---|---|---|
| `investment-market-data` | Schedule | schedule+user, gate | 2 triggers |
| `portfolio-risk-advisory` | Event | event+user | 2 triggers |
| `bill-pay-rebalancing` | Schedule | schedule+user, gate | 2 triggers |
| `research-planning` | User | user | **MATCH** |

**Fixed:** the `action` field v7 flagged is **gone** from all four. §0.9 is clean here now, so v7's "softer form of the §0.9 problem" is withdrawn.

**Remaining:** three of four still carry two triggers. `research-planning` is the same 15-action mega-schema recorded in Pass II §E.2 — 32 input fields, most of which are alternative modes.

### 1.12 Healthcare — design 5 skills / 5 tools; **impl 5 canonical + 6 base**

| Skill | Design | Impl | Status |
|---|---|---|---|
| `healthcare-clinical-practice-workflow-evaluator` | Schedule | user+schedule+event | **3 triggers** |
| `healthcare-clinical-decision-support-evaluator` | User | user+schedule+event | **3 triggers** |
| `healthcare-patient-care-plan-educational-briefing-copilot` | User | user+schedule+event | **3 triggers** |
| `healthcare-appointment-patient-intake-dispatcher` | Event | user+schedule+event, gate | **3 triggers** |
| `care-resource-referral-coordinator` | User | user, gate | **MATCH** |

**Fixed:** the illegal `data` trigger kind is gone from the registry — there are now zero `data` triggers (v7 measured 4). Byte-identical four-trigger bundles are gone; each skill's triggers are now its own.

**Still the worst trigger cluster.** Each skill still declares one of *each* kind rather than one kind. Per-kind invocation counts follow directly from the defect in §4.4: a skill that takes its input from a form and its schedule from a config edit has to be honest about which of those it is.

**Also open:** `healthcare-appointment-patient-intake-dispatcher` still asks for `pendingIntakeIds` and `queuePosition` — objects the system holds and a user cannot type. This is the "form-side queue" left over from when these were `operation` skills; v7 noted the `operation` field was removed but not what it took with it. See §Q.3 re: derived inputs.

### 1.13 Hotel — design 4 skills; **impl 7**

| Skill | Design | Impl | Required | Status |
|---|---|---|---|---|
| `hotel-revenue-performance-advisory` | Schedule | user | `propertyId` | trigger differs |
| `hotel-guest-experience` | Event | user, gate | `propertyId` | trigger differs |
| `hotel-reservations-guest-profile` | Event | user, gate | `propertyId` | trigger differs |
| `hotel-housekeeping-manager` | — | event+schedule+user, gate | `propertyId` | **NEW** — 3 triggers |
| `hotel-maintenance-dispatcher` | — | event+user, gate | `propertyId` | **NEW** — 2 triggers |
| `hotel-room-status-manager` | — | event+user, gate | `propertyId` | **NEW** — 2 triggers |
| `hotel-inventory-manager` | — | event+schedule+user, gate | `propertyId` | **NEW** — 3 triggers |

**Fixed:** the `operation` enum is gone from all seven; every skill now requires only `propertyId`, which renders as a plain text field (no reference source is declared, so no picker). v7 is correct that the split happened per §6.

**But the split produced the §0.9 problem again in a different shape.** Each of the four new skills exposes the **union of its sub-actions' parameters in one flat schema**: `hotel-housekeeping-manager` has 18 fields including `staffId` *and* `staffIds`, `taskId`, `roomId` *and* `roomIds`, `location`, `dueTime`. Selecting one of them is mechanically identical to selecting `operation: 'assign'` — the user picks a pair of identifiers that the handler interprets, and nothing validates the pairing. That is an `operation` enum that has been given a column instead of a name.

**v7 "fixed" claim to qualify:** v7 said the split was "correct in principle". It was correct against §0.9 as written (no enum) and wrong against its intent (the user still picks a mode). The design's Hotel section names one capability per skill, not a verb list per skill.

### 1.14 Education — design 4 skills / 2 tools; **impl 5 canonical + 2 base**

| Skill | Design | Impl | Required | Status |
|---|---|---|---|---|
| `education-learner-insight` | Schedule | schedule | `learner` | **MATCH** |
| `education-adaptive-personalization` | Event | user | `learner` | trigger differs |
| `education-lesson-assessment-drafting` → `…-user` + `…-scheduled` | Event | user / schedule | `task`,`subject`,`topic` / `runReason` | split; 1 of 2 rows trigger differs |
| `education-resource-library` | User | user, gate | — | **MATCH** |

**Fixed — the v7 `isSkill` inversion is closed.** v7's §7 called this a regression: `educationCanonicalSkills` set `isSkill=false` on three skills. Those three are now canonical and correct in the live catalog, and `education-resource-library` (which v7 said was wrongly `true`) is gated, which the Pass III predicate independently confirmed it should be.

**Why the scheduled half looks right and isn't.** `education-lesson-assessment-drafting-scheduled` reads its inputs **only from `configSchema`**. Its `inputSchema` has one field, `runReason`. That is a real, well-modelled scheduled skill. The identical pattern applied to `executive-dev-career`, `executive-feedback`, `restaurant-menu-engineering-cost-strategist` and `restaurant-financial-forecast-evaluator` — all of which the design says are `Schedule` — was *not* applied; they ask the user instead. The design rule is already demonstrated in this codebase; §4.4 is a fix that copies it.

### 1.15 HR — design 3 clusters → 7 skills; **impl 7 canonical + 2 base**

| Skill | Design cluster | Impl | Required | Status |
|---|---|---|---|---|
| `hr-screen-resume` | `candidate-screening` | user | 3 | **MATCH** |
| `hr-assess-candidate` | `candidate-screening` | user, gate | 3 | **MATCH** |
| `hr-draft-jd-interview-kit` | `recruiting-ops` | user | `data` | **MATCH** |
| `hr-interview-scheduling-user` | `recruiting-ops` | user | `data` | **MATCH** |
| `hr-interview-scheduling-automated` | `recruiting-ops` | event | — | **MATCH** |
| `hr-hiring-analytics` | `hiring-analytics-compliance` | schedule | — | **MATCH** |
| `hr-compliance-check` | `hiring-analytics-compliance` | schedule | — | **MATCH** |

**Status: no trigger discrepancies.** The 2026-10-01 removal of `hr-schedule-interview` still holds.

**New input defect:** three of the four split skills now require a single **`data`** object — one untyped bag, no properties — instead of the parameters their sub-actions need. `hr-draft-jd-interview-kit` requires `data`, so the JD title, responsibilities and seniority all go into one free-text JSON textarea. This is v7 §Q.3 in its purest form, and it was introduced *by* the split.

### 1.16 Product — design 3 skills / 5 fragments; **impl 5 canonical + 7 base**

| Skill | Design | Impl | Required | Status |
|---|---|---|---|---|
| `create-roadmap` | User | user | — | **MATCH** |
| `write-prd` | User | user | — | **MATCH**; **question 6 still open** |
| `product-analytics-insight` | Event | `product-data-analysis-user` (user) + `product-insights-scheduled` (schedule) | `metric` / — | **split** — ID and trigger both differ from design |
| `product-delivery-sync-orchestrator` | — | user, gate | `featureId`, `targetState` | no design row |
| *(fragments)* | 5 fragments | 7 base tools | — | 2 extra base tools (`product-prd-generator`, `product-roadmap-generator`) |

**Superseded:** v7's "`product-data-analysis` vs `product-analytics-insight`, orphan file exists" item is closed by the split. The live skills are `product-data-analysis-user` and `product-insights-scheduled`; `product-analytics-insight` appears nowhere. Design's single Event row is now a user skill and a schedule skill, neither of which matches on ID.

**Question 6 — handled.** `write-prd` shows **12** fields and requires **none**: `title`, `problem`, `scope`, `goals`, `successMetrics`, `nonGoals`, `openQuestions`, `targetUsers`, `userStories`, `constraints`, `assumptions`, `risks`. The design's own row for this skill reads *"an on-demand PRD from a brief"* — a brief is one or two sentences. The skill's value is that it produces the eleven downstream sections; as built, the user has to write a skeleton of the PRD before the skill will write the PRD. It is a document assembler with a form, which is the "low-intelligence high-mechanical" shape question 6 names.

### 1.17 Marketing — design 5 skills + 3 fragments; **impl 7 canonical + 5 base**

| Skill | Design | Impl | Status |
|---|---|---|---|
| `plan-campaign` | User | user | **MATCH** |
| `analyze-performance` | Schedule | schedule | **MATCH** |
| `marketing-campaign-execution-orchestrator` | — | user, gate | no design row (`data` required) |
| `marketing-reports-scheduled` | — | schedule | no design row |
| `marketing-seo` | *(fragment)* | schedule, **gate** | promoted to canonical |
| `marketing-market-research` | *(fragment)* | user | promoted to canonical |
| `marketing-audience-insights` | *(fragment)* | schedule | promoted to canonical |
| *(base)* `marketing-content-generation`, `marketing-social-media`, `marketing-email`, `marketing-document-management`, `marketing-campaign-planner` | fragments | `isSkill=false` | **MATCH** with design's "must not reach GA individually" |

**Withdrawn:** v7's `marketing-center` is gone. The "extra orchestrator not in design" now refers to `marketing-campaign-execution-orchestrator`.

**New finding — Promotion of three fragments to user-facing skills.** v7 recorded the same three as `isSkill=false` base tools. In the live catalog `marketing-seo`, `marketing-market-research` and `marketing-audience-insights` are canonical, user-facing, and **ungated except `marketing-seo`**. The design states the execution fragments must not reach general availability individually; `marketing-market-research` and `marketing-audience-insights` now do. The consolidation debt is not deferred, it is inverted: the fragments were promoted rather than merged.

### 1.18 Analytics — design 1 skill + 2 wrapper duplicates; **impl 2**

| Skill | Design | Impl | Status |
|---|---|---|---|
| `analytics-scheduled-trend-monitor` | Schedule | schedule | **MATCH** |
| `analytics-adhoc-query-evaluator` | User | user | **MATCH** |

**Status: no remaining discrepancies.** The two deprecated wrappers remain absent. Both schemas carry the same 17 fields, including the full warehouse-connection surface (`provider`, `database`, `warehouse`, `metricsPath`, `warehouseConfigPath`, `query`, `warehouseQuery`, `parameters`) — this is materially operator configuration exposed to a user. Not a design violation; §A.2.

### 1.19 Support — design 4 skills (1 split into 4) → 7; **impl 5 canonical + 4 base**

| Skill | Design | Impl | Status |
|---|---|---|---|
| `support-resolve-ticket` | Event | **user** | trigger differs |
| `support-sentiment-analysis` | Event | **base tool** (`isSkill=false`) | **demoted** |
| `support-issue-analysis` | Event | **base tool** | **demoted** |
| `support-search-kb` | Event | **base tool** | **demoted** |
| `response-drafting` → `…-user` + `…-notifier` | Event (classification output) | user / schedule | **split** |
| `ticket-ops` | Event | **schedule**, gate | trigger differs |
| `analytics-planning` | Schedule | schedule | **MATCH** |

**v7 is wrong about Support, and this is the single most consequential correction in this report.** v7 §17 and its "Status: fully remediated" line say all 7 Support skills are `isSkill=true` and that `supportLowerOrderTools` is empty with a comment recording that the design specifies no base tools for Support. In the live catalog:

- `support-sentiment-analysis`, `support-issue-analysis`, `support-search-kb` are **`isSkill: false`** — base tools. Design §19 lists all three as Event-triggered skills.
- `supportLowerOrderTools` now contains four tools (`support-response-drafter` in addition).
- `ticket-ops`, the one skill that *acts* on the ticket system, is triggered on **`schedule`**, not `event`.
- `response-drafting` was split into `response-drafting-user` and `response-drafting-notifier`, the latter on a schedule.

So the four-way `ticket-understanding` split is still in place, but three of its four members are no longer user-facing, and the two remaining canonical skills both have the wrong trigger kind. This is a regression relative to both the design and v7's recorded state.

### 1.20 CTO — design 6 skills; **impl 6 canonical + 5 base**

| Skill | Design | Impl | Required | Status |
|---|---|---|---|---|
| `cto-architecture-tech-debt-evaluator` | Schedule | **user** | `systems` | trigger differs |
| `cto-cloud-spend-infrastructure-optimizer` | Schedule | **user** | `billingRows` | trigger differs; raw rows |
| `cto-incident-war-room-synthesizer` | Event | **user** | `signals` | trigger differs; raw signals |
| `cto-engineering-action-iac-drift-remediation` | Event | event, gate | — | **MATCH** |
| `cto-team-delivery-health-evaluator` | Schedule | schedule | — | **MATCH** |
| `cto-disaster-recovery-planner` | Schedule | schedule | — | **MATCH** |

**Correction:** v7 recorded all six CTO triggers as `MATCH` after the fix. In the live catalog the three advisory skills have **reverted to `user`**, so only three of six match. The design's Schedule/Event intent for those three is also the only one that is workable: they have no `configSchema` declared (see §A.4), so nothing could ever invoke them on a schedule.

**Inputs:** `billingRows` and `signals` are required arrays-of-objects, and `signals` items have exactly one typed member (`provider`) — the actual incident data goes in untyped fields. The user is asked to hand-build the telemetry the skill was supposed to read.

### 1.21 Legal — design 4 skills / 4 tools; **impl 6 canonical + 4 base**

| Skill | Design | Impl | Required | Status |
|---|---|---|---|---|
| `contract-document-advisory` → `…-user` + `…-scheduled` | Event | user / schedule | `contractText` / — | **split**; scheduled half matches Event intent poorly |
| `legal-research` | User | user | `query` | **MATCH** |
| `matter-document-ops` | User | user, gate | — | **MATCH**, no `operation` |
| `compliance-tracking` → `…-user` + `…-scheduled` | Schedule | user / schedule | — | **split**; one half matches |

**Fixed:** `matter-document-ops` no longer exposes `operation`; its schema is `matterId`, `caseId`, `caseData`, `documentId`, `content`, `tags`, `taxonomy`, `custodians`, `searchTerms`, `dateRange` — the union again, but no enum. All four base tools (`legal-draft`, `legal-redline`, `legal-analyze-clauses`, `legal-finalize`) are `isSkill=false`, matching design.

**Remaining:** the design's single Event row is now a user skill *and* a schedule skill. Two of the four design rows therefore produce a canonical skill with a non-matching trigger; the design's `compliance-tracking` (Schedule) is the one place the split landed on the right kind.

---

## 2. The seven design-review questions, re-assessed

Each question is answered against the current code. "Fixed" means verified in code, not inferred from the remediation logs.

### Q.1 — "Represent Lead Sheet & Demo Asset Dispatcher": jargon, and why an ID field?

**Partly fixed, partly still open.**

- **ID field: fixed.** The user-fillable identifier is no longer required; `draftId` is optional and `format` is the only required field. The remaining user-input (`title`, `lyrics`, `chords`) is the song itself, which is appropriate.
- **Jargon: still open.** "Lead Sheet & Demo Asset Dispatcher" is unchanged as the skill name. What the skill now actually does is render a song as either a lead sheet (lyrics + chord chart) or a demo file; the dispatcher name is accurate but no more helpful to a user than the ID field was.

### Q.2 — Co-Creation Engine ignored the brief. **Reproduced, not fixed.**

This is a live defect against the current generator, not a historical one. `songwriting_musical_lyric_cocreation` runs the same deterministic engine that `creative-drafting` was described with in v7. The code path is:

1. `THEMES` is a six-key map — `love`, `loss`, `triumph`, `journey`, `rebellion`, `nostalgia` (see `THEMES` in `songwriter-skills.ts:301-390`). Any other theme falls back to `love`:

   ```js
   const bank = THEMES[theme.toLowerCase()] || THEMES.love;
   ```

2. `"sports fan"` is not a key, so the user's theme **selects nothing** — the `love` word bank is used, unchanged.
3. The surfaced draft shows your chord vocabulary, meter and beat-sheet structure *because those are generic across genres* — every `verse-chorus` pop song in the tool gets the same beat-sheet text (the `ROLE_PURPOSE` map at `:429-434`) and a progression drawn from the genre's fixed three-progression list.
4. What is **not** in the vocabulary — and therefore cannot appear — is anything about the supplied theme: no team, no sport, no *proud and hopeful* tone. The engine has no notion of theme-specific content beyond which of six banks is chosen.

The draft you pasted is consistent with this: the lyrics are `love`/`loss` imagery from the `love` bank ("front steps", "coming home", "out of reach"), the chords are the `pop` genre's three progressions (`vi IV I V`, `I V vi IV`, `I iii IV V`), and the beat sheet is the fixed `ROLE_PURPOSE` prose. **Nothing was paraphrased or misread; the engine substituted a different theme's bank.**

**This is a §A.5-class gap, not a style complaint.** The design says the trigger for co-creation is the user's brief; the handler reads only `input.theme` as a *lookup key*, not as content. `mood`, `genre` (for `sports`→nothing), `structure` and `sectionCount` are honoured; nothing else is.

**Remedy — product decision, not a one-line fix.** Either (a) generate through the brain, so `theme` is prompt content rather than a lookup key, and the description is honest; or (b) if the template engine is intended to stay, the input schema should not accept free-form themes it cannot honour — a six-option select is the honest surface. Any change should come with a test that asserts a non-bank theme does not silently return the `love` bank (currently there is none — this exact failure passed the suite).

### Q.3 — Menu Engineering asks for inputs with no entry control

**Not fixed. Worse than reported.** All six fields are still `type: object` with no `properties`. They render as free-text JSON textareas; the handler substitutes `50` and `0.3` on unparseable input and produces a full, confident BCG quadrant report from invented numbers. See §1.5.

**The general finding:** across the codebase **14 canonical skills expose an opaque `object` input** (no `properties`) and 9 expose arrays of untyped objects. Every one is an entry-control failure. Only two domains — Career and Education — have any reference-picker wiring at all.

### Q.4 — Leadership Advisory's executive ID; select controls for referenced records

**The executive ID question is now the wrong question.** `executive-leadership-advisory` **no longer has a required ID** — only `focusArea` is required. The field that replaced it is `focusArea`, a free-text text.

**Select controls: they now exist, but only in Career.** `SfReferencePicker` (`SchemaFields.tsx:318-422`) renders any field declaring `x-referenceSource` as a select (single) or checkbox set (multi), backed by `GET /tools/reference-data/:sourceId`. Only two sources are wired:

- `career-resume-template-manager` — reads `<ASSISTANT_HOME>/templates.json`.
- A fallback that resolves `*` from `<ASSISTANT_HOME>/listings/default.json` or `/tmp/<sourceId>/data.json`.

**And the endpoint is wrong for the rest of the platform.** `routes/tools.ts:451` derives `careerHome` from `process.env.ASSISTANT_HOME || '/tmp/career'`, and every skill writes through `persistenceEnvVar: 'ASSISTANT_HOME'` (see §1.5, `:30`). That means **every assistant's reference data would resolve to the Career store.** Add a picker to Hotel and it will offer the user's job listings. That is a data-leak-shaped bug in the feature that was built to answer this question — one deployment and a single wrong `x-referenceSource` away from showing one assistant another assistant's records.

**Why `focusArea` is still there:** the four design-listed Executive skills run a Q/R shape (`request`, `options`, `criteria`) whose actuator is `focusArea`. Their handler reads `input.question` at runtime, and `focusArea` is not in the read set. So it is required input that the skill ignores. This is not a select-control problem; the field should not exist.

**So the answer to "why so many inputs" is:** each Executive skill is a *union schema* across several sub-abilities (advisory, decision framing, competency assessment, a session plan), each rendering all its options. `executive-leadership-advisory` shows 23 of them. The design describes one skill with one purpose; the implementation has a form with four.

### Q.5 — "Same with the other Executive Skills — too many inputs"

**Confirmed, and now quantified.** Panel field counts: `leadership-advisory` 23, `speech-communication-copilot` 12, `feedback` 10, `time-strategic-focus-proxy` 10, `dev-career` 9, `risk-scenario` 9. None has more than two fields its handler actually reads. The pattern is consistent enough to be one systemic fix, not six: **required = what the handler reads; everything else optional and collapsed.** (§A.2.)

### Q.6 — Write PRD has too many inputs; skills are "low-intelligence high-mechanical"

**Confirmed.** `write-prd` shows 12 fields and requires none — the user is asked to pre-fill every section of the document the skill is supposed to write. See §1.16. This is the clearest instance of the pattern the question names: the skill is a section-stitcher with a form in front of it, so the intelligence that should turn a brief into a structured PRD is pushed back onto the user.

### Q.7 — Sales Advisor "Lead & Deal Advisory": too much put on the user

**Confirmed.** `lead-deal-advisory` requires the user to supply the scoring `weights` (a raw JS object), `threshold` and `hotThreshold` before it can rank anything. Deciding those *is* the advisory. The same "ask the user to configure the analysis" pattern appears in Restaurant (`targetFoodCostPct`, `targetMargin`), Analytics (`metricsPath`, `warehouseConfigPath`) and Product (`featureId`, `targetState`). It is machine configuration rendered as a user form.

---

## 3. Systemic findings

### 3.1 Missing skills — **none**

Every design row has at least one canonical skill. This includes the rows v7 listed as previously missing: both Executive skills, `reporting-data-ops`, the Songwriter genre-trend evaluator, Support's four intake skills (but see §1.19 — three are now base tools).

### 3.2 Trigger violations — **absence resolved; count now the problem**

- **Missing trigger:** 0 canonical skills.
- **Multiple triggers:** **20** canonical skills, across Content (3), Event (3), Hotel (4), Healthcare (4), Investment (3), Restaurant (2), and one each in Education/Sports/Product/Marketing. (v7 measured 18; the count rose because of the operational splits in §1.4, §1.9 and §1.19.)
- **Illegal kind:** 0 (`data` is gone).
- **Wrong kind:** 4 — Support `support-resolve-ticket` (user), `ticket-ops` (schedule), and Education `education-adaptive-personalization` (user), Scriptwriter `…-genre-market-evaluator-user` (user). Plus all nine trigger divergences in §1.1, §1.2, §1.5, §1.13, §1.20.

### 3.3 §0.9-shaped input defects — **moved, not resolved**

Every `operation` enum is gone. But the same failure now appears in three new shapes:

| Shape | Example | Why it is §0.9 |
|---|---|---|
| Flat union of sub-action parameters | `hotel-housekeeping-manager` (18 fields; `staffId` and `staffIds` side by side) | Choosing which ids to fill in *is* choosing the operation |
| A single required `data` bag | `hr-draft-jd-interview-kit`, `hr-interview-scheduling-user`, `marketing-campaign-execution-orchestrator` | The operation moved from an enum into the shape of an untyped object |
| Mode-typed single skills | `pipeline-ops` (17), `research-planning` (32), `analytics-*` (17 each) | Several skills' inputs in one schema |

### 3.4 ID conventions — residual, and one new divergence

| Item | State |
|---|---|
| Songwriter underscore vs kebab | **Still open, cosmetic only.** Tests pass; no runtime effect. |
| `product-analytics-insight` | **Superseded** — split into `product-data-analysis-user` + `product-insights-scheduled`; neither ID is in design |
| Split suffixes (`-user`, `-scheduled`, `-notifier`, `-ad-hoc`) | **New.** 13 canonical IDs carry a mode suffix the design does not name |

### 3.5 Undesigned canonical skills — **13**

`executive-speech-communication-copilot`, `executive-time-strategic-focus-proxy`, `sales-account-brief-generator`, `event-checkin-guest`, `event-update-seating`, `event-log-incident`, `hotel-housekeeping-manager`, `hotel-maintenance-dispatcher`, `hotel-room-status-manager`, `hotel-inventory-manager`, `product-delivery-sync-orchestrator`, `marketing-campaign-execution-orchestrator`, `marketing-reports-scheduled`, plus five split children (`education-lesson-assessment-drafting-scheduled`, `scriptwriting-market-report-scheduled`, `sports-predictor-ad-hoc`, `sports-ingame-predictive-modeling-scheduled`, `response-drafting-notifier`).

None is a trigger defect. Each is a design decision that has not been written down: either the design gains the row, or the skill is folded back into a design-named skill.

### 3.6 Test suite — **green, but with a build-order trap**

v7 §8's red state is closed. 95 / 3079 pass. However the red state in v7 was reproducible from a clean clone: `@stage7/shared/dist` is stale relative to `shared/src`, and `requireTenantContext` is missing from the built package. This is a reproducibility defect in the repo, not in this work — a developer running `npm test` before `npm run build --workspace=@stage7/shared` sees 5 failures they did not cause. Recommended: make the test target depend on the shared build, or commit the built artifact check to CI.

---

## A. Engineering findings (outside this design's scope, reported for completeness)

These are not design-versus-code gaps. They are defects found while measuring, each verified in source unless marked.

**A.1 — Tier field is now meaningless and still required.** (`src/adk/types.ts:120`) Every skill must declare a `tier` and `TIER_BEHAVIOUR` keys on it. With the model removed, the values are dead labels. Low risk; should be removed rather than tolerated. *(Resolved on the tierless branch: the `tier` field and `TIER_BEHAVIOUR` map were removed; skills no longer declare a tier.)*

**A.2 — Configuration is rendered as user input.** Naming a workspace, choosing a provider, typing `metricsPath` are operator concerns. The form gives them equal weight with the actual task. The fix is already demonstrated by `education-lesson-assessment-drafting-scheduled`: move them to `configSchema` and leave the `inputSchema` to the brief.

**A.3 — Inter-skill handoff is re-typed by the user.** Career discover → rank still requires retyping `jobTitles`. The reference picker exists but is wired only to Career templates. §Q.4 has the data-path bug that must be fixed before wiring more sources.

**A.4 — Design-listed Schedule triggers cannot fire as implemented.** `cto-architecture-tech-debt-evaluator`, `cto-cloud-spend-infrastructure-optimizer`, `cto-incident-war-room-synthesizer`, `executive-dev-career` (design: Schedule) declare no `configSchema`, so nothing can be scheduled for them. Matching the design's trigger for these requires the operational split pattern, not just changing the kind.

**A.5 — Sequential wiring still unverified.** Content's strategy → draft → publish and Scriptwriter's arc → formatting edges are named in trigger text; no test asserts the `Consumes`/`Produces` hand-off. Unchanged from v7.

**A.6 — Coordination point in the reference store.** `routes/tools.ts:451` uses `ASSISTANT_HOME` (seen again in skills as `persistenceEnvVar`, e.g. `restaurant-menu-engineering-cost-strategist.ts:30`). Every assistant on this deployment resolves reference data against the same store. Treat as a bug until shown otherwise — this was read from source but not exercised against a running server.

---

## B. Recommendations, in order

1. **Ruling needed on the trigger model (§3.2 / §4.4).** Before any more remediation, decide whether dual `user`+`schedule` triggers are allowed. If not, the 20 multi-trigger skills need an operational split, and the same split pattern is what fixes the nine wrong-kind divergences. This is the single decision that gates the rest.
2. **Fix the reference-data path (§A.6) before shipping more pickers.** Otherwise the select controls answer Q.4 by pointing at the wrong assistant's data.
3. **Convert the opaque-object inputs to real schemas (§Q.3, §3.3).** 14 skills. Mechanical, high user-visible return.
4. **Move operator configuration out of `inputSchema` (§Q.4–Q.7, §A.2).** Follow `education-lesson-assessment-drafting-scheduled`.
5. **Restore Support's four intake skills to user-facing (§1.19).** v7 recorded them as fixed; they are not.
6. **Decide Q.2 (co-creation engine).** A product decision; it is the one open question with a user-facing correctness path, not a schema fix.
7. **Add design rows for the 13 undesigned skills or fold them back (§3.5).**
8. **Sync the `shared` build into the test pipeline (§3.6)**, and remove the dead `tier` field (§A.1). *(Tier-field removal completed on the tierless branch; the shared-build sync remains open.)*

---

## Appendix — measurement notes

- Catalog rows: `scripts/registry-audit-facts.ts`. This was the file supplied in the review; note that its first loop reads `catalog.assistants?.get?.(id)` and `catalog[id]`, neither of which exists on the catalog object in the current ADK, so it printed nothing when run. The numbers here come from `catalog.blueprints.get(id)` → `{ canonicalSkills, lowerOrderTools }`. If you keep this script, that is the one-line change it needs.
- Design rows were parsed from `assistants_design_0922_v9.md` table rows (`| \`id\` | type | trigger | …`), normalised to `User` / `Schedule` / `Event` / `Internal Call`.
- Panel-field counts walk `inputSchema.properties`, counting leaves plus nested object properties plus array-of-object element properties, matching what `SchemaFields` renders recursively (`SchemaFields.tsx:517-530`).
- `npm run adk:validate` was run; it reports assistant doc/skill mismatches for four domains. Doc-drift is out of scope here.
- Unverified items are marked where they appear: the sequential wiring (§A.5) and the running-server behaviour of the reference store (§A.6).
