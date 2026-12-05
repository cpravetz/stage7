# Decision register: intended trigger for Skills the code could not settle (RESOLVED)

**Status:** RESOLVED 2026-12-01 — all nine settled; see the Resolution table below. Product decision (C. Pravetz, 2026-12-01): apply this register's own recommendations; do not invent new product direction. No connectors, rule sets, providers or feed integrations were fabricated to make an automatic trigger viable.
**Raised:** 2026-10-01, during the Skill-visibility / trigger-reachability audit
**Blocked on:** resolved — product decision received 2026-12-01 (C. Pravetz)
**Companion work:** twelve Skills were already reassigned to **User** in the same audit and are *not* listed here. See `docs/assistants_design_0922_v7.md` §0.14 for the rule that was applied and the ids it covered.

## Resolution (2026-12-01)

Most of these nine were settled in code between this register's last touch (2026-10-13) and this resolution, via the split pattern the design uses elsewhere (a User half plus an automated half — see `docs/skill-class4-split-configs.md`). This table records where each entry landed and why. The underlying review script (`scripts/skill-trigger-review.ts`) confirms none of the nine appear in its open findings after resolution.

| Skill | Register recommendation | Resolution |
|---|---|---|
| Legal `contract-document-advisory` | User | Split into `contract-document-advisory-user` (**User**) and `contract-document-advisory-scheduled` (Schedule over configured contract stores). Part B rows present (v7 §4). No document-management connector was fabricated. |
| Legal `compliance-tracking` | User | Split into `compliance-tracking-user` (**User**) and `compliance-tracking-scheduled` (Schedule). The User half still reports `documentProvided` honestly and asserts no verdict — no rule set or provider exists, none was invented. |
| Support `response-drafting` | Keep Event **and** declare `manifest.consumes` | **Resolved differently — see note.** The prose edge (`support-resolve-ticket`'s "classification" output) has no producer in code and could not supply the required `customerMessage`, so declaring `consumes` would have been a §0.14 violation, not a fix. The Skill was split into `response-drafting-user` (**User**) and `response-drafting-notifier` (Schedule, drains configured inbound-message queues). The sequential-per-ticket lifecycle the register wanted to protect runs through the notifier. |
| Education `education-lesson-assessment-drafting` | User + Part B row | Split into `education-lesson-assessment-drafting-user` (**User**) and `-scheduled`. Part B rows present (v7 §10). |
| HR `hr-trigger-interview-scheduling` | Keep Event; define the payload shape; declare `consumes` | Split into `hr-interview-scheduling-user` (**User**) and `hr-interview-scheduling-automated` (**Event**, `eventId: hr.candidate_assessment.recorded`). The payload shape is a declared `candidate` object (`{ candidateId, candidateName, roundType, interviewers[] }`), and this resolution added the missing `manifest.consumes: ['hr.candidate_assessment.recorded']` to the automated half — the event is emitted by `hr-assess-candidate`'s `manifest.emitEvent`, so the edge is parseable and monitorable (§0.14). |
| Scriptwriter `scriptwriting-genre-market-evaluator` | User (no market source being built) | User half `scriptwriting-genre-market-evaluator-user` (**User**); Part B row present (v7 §9). The scheduled market-report half reads local project records only (`externalDataFetched: false`). |
| Sports `sports-ingame-predictive-modeling` | Hold (needs a design decision) | Settled conservatively per the 2026-12-01 product decision: **User-triggered until a real feed exists.** The User half is `sports-predictor-ad-hoc` (**User**); the scheduled half reads the local live-games store only. No play-by-play feed was fabricated. Part B rows present; the stale §11 "not in code" note was updated. |
| Product `product-data-analysis` | User + Part B row with the trigger recorded | `product-data-analysis-user` (**User**); Part B row present with the trigger recorded (v7 §19). |
| Marketing `marketing-center` | Decide the §6 consolidation first | The consolidation/decomposition decision was made and executed: `marketing-center` was split+renamed into `marketing-analysis-user` (**User**, per-channel dispatch) and `marketing-reports-scheduled` (Schedule). Part B rows record both (v7 §13). |

**Two call-outs for review:**

- **`response-drafting` deviates from the register's literal recommendation** (keep Event + declare `consumes`). The recommendation predates the discovery that the Event's producer does not exist in code and that its payload could not supply `customerMessage` — the exact §0.14 defect this register exists to prevent. The split preserves the automated lifecycle without a fabricated edge.
- **`sports-ingame-predictive-modeling` got the conservative default** rather than the register's "hold": User-triggered until a real play-by-play feed exists, per the 2026-12-01 product decision to settle open triggers without inventing integrations.

## Why these nine were open

The other Skills fell into a decidable class: their handler refuses to run when a required input is absent, so the only thing that could ever supply it is a person, and the trigger is User. These nine are different — **their handlers read the input when present and carry on regardless**. There is no guard, no fetch, no base-tool call. They neither block nor self-supply, so the implementation genuinely does not record who was meant to invoke them. Nothing in the repo answers it.

`scripts/skill-trigger-review.ts` regenerates the full evidence table. Lower-order/base tools are excluded by design (see v7 §0.14, "Skills excluded from this discussion").

## The decisions

### Legal — `contract-document-advisory`
Required: `contractText`. Optional: `contractType`, `jurisdiction`. Handler reads it if present, produces a classification if not.

- **User** — an operator pastes a contract to triage. Matches the current §4 *Event* reading only if a document-management connector is eventually wired, which it is not.
- **Event/State** — a redline arriving in Drive/SharePoint fires it. Requires the connector to exist first; today nothing would ever fire it.
- **Recommendation: User**, or Event **only** alongside a real connector.

### Legal — `compliance-tracking`
Now has **no required inputs** (its unused `documentText` requirement was removed in this audit; the handler reports `documentProvided` rather than implying a check ran). Declared Schedule.

- The real gap is that there is **no rule set or provider**, so it cannot conclude anything — it returns `manual-review-required` honestly.
- **Decision needed:** is this a Schedule monitor over a real compliance feed (needs an integration), or a User-triggered "check this document against GDPR" tool (needs a rule set)? Both are unshippable today.
- **Recommendation: User**, matching `contract-document-advisory` above, so the pair is coherent.

### Support — `response-drafting`
Required: `customerMessage`. Optional: `ticket`, `tone`, `template`, `includeKB`, `suggestedActions`. Declared Event, and v7 §11 supports that: fired by `ticket-understanding`'s classification.

- **This is the one Event trigger in the list with a credible edge** — but it is **not declared** in `manifest.consumes`, so the edge exists only in prose. Per v7 §0.14 the Event being watched for "must be defined within the Skill itself, in a form the Assistant can parse and monitor — not left as a vague label."
- **Decision needed:** declare the edge (Skill now), or make it User (a support agent pastes the customer's message and asks for a draft).
- **Recommendation:** keep Event, **and** declare `consumes`. Making it User would re-open the ticket lifecycle that §11 says is genuinely sequential per ticket.

### Education — `education-lesson-assessment-drafting`
Required: `task`, `subject`, `topic`. Eleven optional fields (grade, standards, objectives, quizType, questionCount, difficulty, …). Declared Event. **Not in Part B under this id.**

- Its required inputs are a request to produce something, not a payload an event would carry.
- **Recommendation: User.** Also needs a Part B row.

### HR — `hr-trigger-interview-scheduling`
Required: `data`. Optional: `dryRun`, `filters`, `pagination`, `confirmation`. Declared Event, has an endpoint (`HR_RECRUITING_ENDPOINT`).

- v7 §6 explicitly split `recruiting-ops` into "a User-triggered JD/interview-kit builder and an Event-triggered interview scheduler" — so Event here *is* the designed answer, and `hr-draft-jd-interview-kit` is the User half.
- The open part is only the shape of `data`: a bare `"data is required"` string is not a parseable Event definition (§0.14).
- **Recommendation: keep Event; define the payload shape** and declare `consumes`. This one is close to done.

### Scriptwriter — `scriptwriting-genre-market-evaluator`
Required: `genre`. Nine optional (genreFocus, marketDataSource, targetFormat, topic, logline, script, audience, targetDuration, pageTarget). Declared Schedule, has `SCRIPTWRITING_SUBMISSION_ENDPOINT` in its manifest.

- A schedule-driven market monitor needs the market source configured; with nothing configured it cannot poll.
- **Decision needed:** is this a recurring market monitor (needs a live source + cron) or a User request to check a genre?
- **Recommendation: User** unless a market data source is actually being built.

### Sports — `sports-ingame-predictive-modeling`
Required: `event`. Optional: sport, gameStatus, playByPlay, lineup, momentum, timeRemaining. Declared Event. **Not in Part B** — v7 §11 states "In-Game & Predictive Modeling — not in code," so this is new code the design has not caught up with.

- **Decision needed:** what fires it, and on what cadence? Real-time in-game implies a live play-by-play feed and a state condition; nothing supplies `event` today.
- **Recommendation: hold.** It needs a design decision before a trigger is assigned — note also that v7 §11 lists it as missing, so Part B needs updating regardless.

### Product — `product-data-analysis`
Required: `metric`. Optional: dimensions, filters, startDate, endDate, granularity. Declared Event; v7 §19 names the equivalent `product-analytics-insight` with no trigger recorded.

- Forwarded wholesale to `PRODUCT_ANALYTICS_API_URL` (see the `createExternalActionSkill` body-serialisation path), so a person supplying `metric` is perfectly coherent.
- **Recommendation: User**, and add a Part B row with the trigger recorded — v7 §19 currently leaves it blank.

### Marketing — `marketing-center`
Required: `targetChannel`. Optional: `data`. Declared Event; the one Skill in the list that is a real orchestrator — `lowerOrderTools` covers 7 marketing Skills.

- v7 §13 requires consolidating `marketing-content-generation`, `marketing-social-media` and `marketing-email` into one Skill. `marketing-center` looks like that consolidation, and `targetChannel` is the switch over the fragments.
- **This is also a §0.9 problem**, not just a trigger one: selecting which sub-operation runs is exactly the enum §0.9 forbids as a required field. But `targetChannel` names a *destination*, not an operation, so it is weaker evidence than `operation`/`mode` — the judgement is product's.
- **Recommendation: decide the §6 consolidation first.** The trigger cannot be settled independently, because if the three fragments remain separate Skills this wrapper should not exist.

## What was already decided, so it is not re-litigated here

- The twelve Skills whose handlers block on a missing required input are **User**-triggered. Rationale and ids in v7 §0.14.
- `isSkill: false` base tools need no trigger, no UX panel, and no user inputs. They are excluded from this document by construction.
- `content-multi-channel-publishing` exposes 33 optional inputs spanning CMS, social video and email (`videoFile`, `newsletterId`, `playlistId`). It is a §6 consolidation candidate hiding behind an optional-anything schema; it is not in the table above because its inputs are all optional, but it will not behave as one Skill until it is split.

## Addendum (2026-12-02): the "declared an input the handler never read" findings — nine, all withdrawn as evidence artifacts

After this register closed, `scripts/skill-trigger-review.ts` surfaced a second class on nine further Skills: education-learner-insight (`learner`), event-day-of-operations (`event`), event-vendor-contract-management (`contractId`), songwriter_genre_trend_evaluator (`genre`), and five sports Skills — sports-battlecard-creator (`entity`, `opponent`), sports-line-alert-dispatcher (`entity`, `sport`), sports-matchup-odds-explainer (`event`, `oddsA`, `oddsB`), sports-scouting-alert-dispatcher (`entity`, `alertType`), sports-tactical-roster-evaluator (`entity`, `opponent`). Unlike the register's decidable class, these handlers were reported as reading the input when present and carrying on regardless, so the §0.14 User-reassignment rule did not apply.

Reading each handler showed **none of the nine declared inputs is unread**:

| Skill | Flagged input(s) | Handler evidence |
|---|---|---|
| education-learner-insight | `learner` | `createExternalActionSkill`: the generated handler serialises the whole input as the request body (`JSON.stringify(input)` in `adk/code-skill-factory.ts`), so every declared property — `learner` included — is forwarded to `EDUCATION_LMS_ENDPOINT` |
| event-day-of-operations | `event` | same forwarding path, to `EVENT_OPERATIONS_ENDPOINT` |
| event-vendor-contract-management | `contractId` | same forwarding path, to `EVENT_VENDOR_ENDPOINT` |
| songwriter_genre_trend_evaluator | `genre` | same forwarding path, to `CREATIVE_INTELLIGENCE_ENDPOINT` |
| sports-battlecard-creator | `entity`, `opponent` | handler opens `const entity = input.entity || …` / `const opponent = input.opponent || …`; both feed the playbook, the archive id, and the rendered summary |
| sports-line-alert-dispatcher | `entity`, `sport` | read at the top of the handler; both feed the alert id, the stored spec, the per-sport store key, and the rendered body |
| sports-matchup-odds-explainer | `event`, `oddsA`, `oddsB` | `input.event` becomes `eventId`; `input.oddsA`/`input.oddsB` are the fallback odds used whenever the odds provider is unconfigured or errors |
| sports-scouting-alert-dispatcher | `entity`, `alertType` | read at the top of the handler; both feed the alert id, spec, and summary |
| sports-tactical-roster-evaluator | `entity`, `opponent` | read at the top of the handler; both parameterise the stats-provider URL and the tactical evaluation |

The findings were artifacts of the review script's evidence, not of the handlers: the script indexed handler source only under `services/tool-executor/src/data/skills` — which holds just the aggregate re-export and the factories now that definitions live in `services/tool-executor/src/assistants/<id>/skills/` — so its per-skill source slice was the empty string, its external-action exemption never matched, and every required input read as never-read. The script now indexes the `assistants/` and `adk/` definition directories as well.

Re-run result (2026-12-02): the class is empty — `declared an input never read by the handler : 0`. The nine remain in the script's table only as no-user-trigger Skills (4 obtain no data of their own and do not block; 5 fetch their own data; 0 block on a missing input), which is the pre-existing trigger question this register already scoped for its own nine — not the input-reading class — and is not re-settled here. No User triggers were reassigned, no suppliers invented.

No declarations were trimmed, no skill definitions changed, and no Part B rows move: every flagged input is read and load-bearing in its handler. The same change guards `adk/cli.ts`'s validator behind `require.main === module`: indexing `adk/` sources now imports that module, which previously ran the full validation pass and mutated `process.exitCode` at import time.

Verification (2026-12-02): `adk:validate` 0 errors / 13 warnings (baseline unchanged); Jest — sports-skills, songwriting-skills, adk-validate-cadence, skillTriggerReachability, trigger-scheduler-catalog, triggerMetadata: 149/149 passing; lint problem counts identical to origin/main.

## Companion note (2026-12-05, OD-28): the nine open no-user-trigger findings settled — User in place

The trigger question this addendum explicitly left open ("not re-settled here") was settled by work order **OD-28** (spec art_tNXvvK2i, research art_KstBq7QL) on **2026-12-05**, applying this register's 2026-12-01 decision unchanged: **all nine Skills — education-learner-insight, event-day-of-operations, event-vendor-contract-management, songwriter_genre_trend_evaluator, and the five sports Skills — are reassigned to User in place.** No splits, no new ids. The deciding fact is the register's own §0.14 test — *who can produce the required input?* — answered User for all nine: no local source store with domain data exists for any of them (their stores are output archives), so an automated half would sweep an empty store. The seven external event ids the nine declared (`event.external.event_day.started`, `event.external.vendor_contract.requested`, `sports.external.match_calendar.updated` ×2, `sports.external.odds.updated` ×2, `sports.external.transfer_news.published`) had zero producers and zero `manifest.consumes`, and are **removed from the manifests entirely** per the `response-drafting` precedent — an edge with no producer must not stay declared. No connector, rule set, provider, or feed was fabricated.

**Script-evidence correction, same change:** two defects in `scripts/skill-trigger-review.ts` had misclassified the nine ever since the 2026-12-02 re-run: (1) `obtainsData` searched only the skill's own source slice, so the four `createExternalActionSkill` skills — whose fetch lives in a generated handler string in `adk/code-skill-factory.ts` — were reported as "cannot obtain own data" (they fetch a configured endpoint); (2) `designFor` read the Part B inputs column (`c[4]`) instead of the trigger column (`c[3]`), so the report's v7 cell showed declared inputs rather than the design trigger. Both are fixed; after the reassignments the script reports `total: 0`.

**Existing context, not new work:** the scheduled sports predictor's `live-games` store has no production writer anywhere in `services/` — the scheduled half degrades honestly (`gamesInScope: 0`), but today it is coverage that never fires. This predates OD-28 and remains an open observation, not settled here. Likewise recorded for the future only: if `songwriter_genre_trend_evaluator` ever gains a sibling, the underscore-vs-kebab id convention for the songwriting assistant is a small open decision.
