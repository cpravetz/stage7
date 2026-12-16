// Applicant Tracking System providers for career job discovery. Every
// provider reads a public, no-auth endpoint the employer (or their ATS
// vendor) published for public consumption, and declares the host shape it
// will accept so a config-derived URL cannot be pointed somewhere else.
//
// This is a facade that re-exports all provider modules from the
// career-ats-providers/ directory to preserve existing imports and
// preamble assembly for sandbox execution.

// Utility functions
export {
  providerHttpOptions,
  providerMayClaim,
  pickArray,
} from './career-ats-providers/utils';

// Provider objects
export { greenhouseProvider } from './career-ats-providers/greenhouse';
export { ashbyProvider } from './career-ats-providers/ashby';
export { leverProvider } from './career-ats-providers/lever';
export { workdayProvider } from './career-ats-providers/workday';
export { icimsProvider, icimsRow } from './career-ats-providers/icims';
export { smartRecruitersProvider } from './career-ats-providers/smartrecruiters';
export { bambooProvider } from './career-ats-providers/bamboo';
export { breezyProvider } from './career-ats-providers/breezy';
export { jobviteProvider } from './career-ats-providers/jobvite';
export { successFactorsProvider } from './career-ats-providers/successfactors';
export { oracleProvider } from './career-ats-providers/oracle';
export { recruiteeProvider } from './career-ats-providers/recruitee';
export { teamtailorProvider } from './career-ats-providers/teamtailor';
export { workableProvider } from './career-ats-providers/workable';
export { phenomProvider } from './career-ats-providers/phenom';

// Registry
export {
  ATS_PROVIDERS,
  HTML_ATS_PROVIDERS,
  ATS_PROVIDER_IDS,
} from './career-ats-providers/registry';
