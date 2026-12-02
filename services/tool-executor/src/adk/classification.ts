/**
 * The v9 blueprint classification.
 *
 * ADK_OVERVIEW.md §3.1 draws the `isSkill` boundary. This table is the expected
 * answer for every capability the ADK ships, transcribed from
 * `docs/assistants_design_0922_v9.md`.
 *
 * It exists so the classification can be *checked* rather than merely asserted.
 * Every Skill file declares its own `isSkill` — that is the definition site and
 * the source of truth — and `adk:validate` plus `adk-classification.test.ts`
 * compare what was declared against this table. A Skill that quietly drifts from
 * the blueprint design fails a test instead of shipping a different profile than
 * the one that was reviewed.
 */

export interface SkillClassification {
  isSkill: boolean;
}

/**
 * Capability id → UI classification.
 *
 * `isSkill: true` entries mount an Overview panel and are the canonical,
 * user-facing entry points. `isSkill: false` entries are lower-order tools
 * reachable only from inside a higher-order Skill.
 */
export const SKILL_CLASSIFICATION: Record<string, SkillClassification> = {
  // --- career -------------------------------------------------------------
  'career-job-market-positioning-evaluator': { isSkill: true },
  'career-job-discovery-fit-ranking': { isSkill: true },
  'career-resume-template-manager': { isSkill: true },
  'career-interview-compensation-battlecard-creator': { isSkill: true },
  'career-interview-practice-mock-interviewer': { isSkill: true },
  'career-governed-application-outreach-manager': { isSkill: true },
  'career-application-execution-orchestrator': { isSkill: true },
  'career-portal-recruiter-workflow': { isSkill: true },
  'career-pipeline-outcome-tracker': { isSkill: true },
  'career-upskill-role-targeted-learning-planner': { isSkill: true },
  'career-profile-intake': { isSkill: false },
  'career-job-discovery': { isSkill: false },
  'career-application-execution': { isSkill: false },
  'career-rank': { isSkill: false },
  'career-outcome': { isSkill: false },
  'career-pipeline-report': { isSkill: false },
  'career-interview-prep': { isSkill: false },
  'career-advisory': { isSkill: false },
  'career-networking-outreach': { isSkill: false },
  'career-add-template': { isSkill: false },

  // --- executive ----------------------------------------------------------
  'executive-leadership-advisory': { isSkill: true },
  'executive-dev-career': { isSkill: true },
  'executive-feedback': { isSkill: true },
  'executive-risk-scenario': { isSkill: true },
  'executive-speech-communication-copilot': { isSkill: true },
  'executive-time-strategic-focus-proxy': { isSkill: true },

  // --- sales --------------------------------------------------------------
  'lead-deal-advisory': { isSkill: true },
  'outreach-drafting': { isSkill: true },
  'sales-account-brief-generator': { isSkill: true },
  'pipeline-ops': { isSkill: true },
  'sales_crm_sync': { isSkill: false },

  // --- event --------------------------------------------------------------
  'event-planning-budgeting': { isSkill: true },
  'event-vendor-contract-management': { isSkill: true },
  'event-checkin-guest': { isSkill: true },
  'event-update-seating': { isSkill: true },
  'event-log-incident': { isSkill: true },

  // --- restaurant ---------------------------------------------------------
  'restaurant-menu-engineering-cost-strategist': { isSkill: true },
  'restaurant-shift-prep-list-copilot': { isSkill: true },
  'restaurant-manage-reservation': { isSkill: true },
  'restaurant-update-guest-profile': { isSkill: true },
  'restaurant-supply-chain-inventory-reorder-manager': { isSkill: true },
  'restaurant-financial-forecast-evaluator': { isSkill: true },

  // --- content ------------------------------------------------------------
  'content-strategy-seo-evaluator': { isSkill: true },
  'editorial-calendar-article-copilot': { isSkill: true },
  'governed-publishing-cms-dispatcher': { isSkill: true },
  'content-performance-seo': { isSkill: false },
  'content-drafting-adaptation': { isSkill: false },
  'content-multi-channel-publishing': { isSkill: false },

  // --- songwriter ---------------------------------------------------------
  songwriter_genre_trend_evaluator: { isSkill: true },
  songwriting_lead_sheet_demo_dispatcher: { isSkill: true },
  songwriting_musical_lyric_cocreation: { isSkill: true },
  songwriting_lyric_prosody_evaluator: { isSkill: true },

  // --- scriptwriter -------------------------------------------------------
  'scriptwriting-genre-market-evaluator-user': { isSkill: true },
  'scriptwriting-market-report-scheduled': { isSkill: true },
  'scriptwriting-scene-beat-dialogue-copilot': { isSkill: true },
  'scriptwriting-narrative-arc-pacing-evaluator': { isSkill: true },
  'scriptwriting-script-formatting-submission-manager': { isSkill: true },

  // --- sports -------------------------------------------------------------
  // Group A — performance. No wagering context, ever.
  'sports-tactical-roster-evaluator': { isSkill: true },
  'sports-battlecard-creator': { isSkill: true },
  'sports-scouting-alert-dispatcher': { isSkill: true },
  // Group B — wagering.
  'sports-matchup-odds-explainer': { isSkill: true },
  'sports-bankroll-co-pilot': { isSkill: true },
  'sports-line-alert-dispatcher': { isSkill: true },
  'sports-predictor-ad-hoc': { isSkill: true },
  'sports-ingame-predictive-modeling-scheduled': { isSkill: true },

  // --- finance ------------------------------------------------------------
  'finance-modeling-analysis': { isSkill: true },
  'risk-regulatory-advisory': { isSkill: true },
  'budget-tracking': { isSkill: true },
  'reporting-data-ops': { isSkill: true },

  // --- wealth (investment) ------------------------------------------------
  'investment-market-data': { isSkill: true },
  'portfolio-risk-advisory': { isSkill: true },
  'bill-pay-rebalancing': { isSkill: true },
  'research-planning': { isSkill: true },

  // --- healthcare ---------------------------------------------------------
  'healthcare-clinical-practice-workflow-evaluator': { isSkill: true },
  'healthcare-clinical-decision-support-evaluator': { isSkill: true },
  'healthcare-patient-care-plan-educational-briefing-copilot': { isSkill: true },
  'healthcare-appointment-patient-intake-dispatcher': { isSkill: true },
  'care-resource-referral-coordinator': { isSkill: true },
  'healthcare-clinical-decision-support': { isSkill: false },
  'healthcare-operational-analytics': { isSkill: false },
  'healthcare-patient-communication': { isSkill: false },
  'healthcare-records-scheduling-ops': { isSkill: false },
  'healthcare-resource-coordination': { isSkill: false },

  // --- hotel --------------------------------------------------------------
  'hotel-revenue-performance-advisory': { isSkill: true },
  'hotel-guest-experience': { isSkill: true },
  'hotel-reservations-manager': { isSkill: true },
  'hotel-guest-profile-manager': { isSkill: true },
  'hotel-maintenance-dispatcher': { isSkill: true },
  'hotel-room-status-manager': { isSkill: true },
  'hotel-housekeeping-manager': { isSkill: true },
  'hotel-inventory-manager': { isSkill: true },

  // --- education ----------------------------------------------------------
  'education-learner-insight': { isSkill: true },
  'education-adaptive-personalization': { isSkill: true },
  'education-lesson-assessment-drafting-user': { isSkill: true },
  'education-lesson-assessment-drafting-scheduled': { isSkill: true },
  'education-resource-library': { isSkill: true },

  // --- hr -----------------------------------------------------------------
  'hr-screen-resume': { isSkill: true },
  'hr-assess-candidate': { isSkill: true },
  'hr-draft-jd-interview-kit': { isSkill: true },
  'hr-interview-scheduling-user': { isSkill: true },
  'hr-interview-scheduling-automated': { isSkill: true },
  'hr-compliance-check': { isSkill: true },
  'hr-hiring-analytics': { isSkill: true },

  // --- product ------------------------------------------------------------
  'create-roadmap': { isSkill: true },
  'write-prd': { isSkill: true },
  'product-data-analysis-user': { isSkill: true },
  'product-insights-scheduled': { isSkill: true },
  'product-delivery-sync-orchestrator': { isSkill: true },
  'product-jira': { isSkill: false },
  'product-confluence': { isSkill: false },
  'product-slack': { isSkill: false },
  'product-calendar': { isSkill: false },
  'product-markdown-parsing': { isSkill: false },

  // --- marketing ----------------------------------------------------------
  'plan-campaign': { isSkill: true },
  'analyze-performance': { isSkill: true },
  'marketing-campaign-execution-orchestrator': { isSkill: true },
  'marketing-reports-scheduled': { isSkill: true },
  'marketing-seo': { isSkill: true },
  'marketing-market-research': { isSkill: true },
  'marketing-audience-insights': { isSkill: true },
  'marketing-content-generation': { isSkill: false },
  'marketing-social-media': { isSkill: false },
  'marketing-email': { isSkill: false },
  'marketing-document-management': { isSkill: false },

  // --- analytics ----------------------------------------------------------
  'analytics-adhoc-query-evaluator': { isSkill: true },
  'analytics-scheduled-trend-monitor': { isSkill: true },

  // --- support ------------------------------------------------------------
  'support-resolve-ticket': { isSkill: true },
  'response-drafting-user': { isSkill: true },
  'response-drafting-notifier': { isSkill: true },
  'ticket-ops': { isSkill: true },
  'analytics-planning': { isSkill: true },
  'support-sentiment-analysis': { isSkill: false },
  'support-issue-analysis': { isSkill: false },
  'support-search-kb': { isSkill: false },

  // --- cto ----------------------------------------------------------------
  'cto-architecture-tech-debt-evaluator': { isSkill: true },
  'cto-cloud-spend-infrastructure-optimizer': { isSkill: true },
  'cto-incident-war-room-synthesizer': { isSkill: true },
  'cto-team-delivery-health-evaluator': { isSkill: true },
  'cto-disaster-recovery-planner': { isSkill: true },
  'cto-engineering-action-iac-drift-remediation': { isSkill: true },
  'cto-architecture-advisory': { isSkill: false },
  'cto-infrastructure-query': { isSkill: false },
  'cto-engineering-actions': { isSkill: false },
  'cto-incident-disaster-readiness': { isSkill: false },
  'calculate-dora-metrics': { isSkill: false },

  // --- legal --------------------------------------------------------------
  'contract-document-advisory-user': { isSkill: true },
  'contract-document-advisory-scheduled': { isSkill: true },
  'legal-document-ops': { isSkill: true },
  'legal-research': { isSkill: true },
  'compliance-tracking-user': { isSkill: true },
  'compliance-tracking-scheduled': { isSkill: true },
  legal_draft: { isSkill: false },
  legal_redline: { isSkill: false },
  legal_analyze_clauses: { isSkill: false },
  legal_finalize: { isSkill: false },
};

/** Skills that mount an Overview panel on the Assistant page. */
export const CANONICAL_SKILL_IDS = Object.entries(SKILL_CLASSIFICATION)
  .filter(([, classification]) => classification.isSkill)
  .map(([id]) => id);

/** Lower-order tools, reachable only from inside a higher-order Skill. */
export const LOWER_ORDER_TOOL_IDS = Object.entries(SKILL_CLASSIFICATION)
  .filter(([, classification]) => !classification.isSkill)
  .map(([id]) => id);

export function classificationOf(skillId: string): SkillClassification | undefined {
  return SKILL_CLASSIFICATION[skillId];
}
