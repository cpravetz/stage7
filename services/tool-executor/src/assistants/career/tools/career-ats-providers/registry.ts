// Registry of all ATS providers.
import { greenhouseProvider } from './greenhouse';
import { ashbyProvider } from './ashby';
import { leverProvider } from './lever';
import { workdayProvider } from './workday';
import { icimsProvider } from './icims';
import { smartRecruitersProvider } from './smartrecruiters';
import { bambooProvider } from './bamboo';
import { breezyProvider } from './breezy';
import { jobviteProvider } from './jobvite';
import { successFactorsProvider } from './successfactors';
import { oracleProvider } from './oracle';
import { recruiteeProvider } from './recruitee';
import { teamtailorProvider } from './teamtailor';
import { workableProvider } from './workable';
import { phenomProvider } from './phenom';

export const ATS_PROVIDERS: Record<string, any> = {
  greenhouse: greenhouseProvider,
  lever: leverProvider,
  ashby: ashbyProvider,
  workday: workdayProvider,
  icims: icimsProvider,
  smartrecruiters: smartRecruitersProvider,
  bamboohr: bambooProvider,
  breezy: breezyProvider,
  jobvite: jobviteProvider,
  successfactors: successFactorsProvider,
  oracle: oracleProvider,
  recruitee: recruiteeProvider,
  teamtailor: teamtailorProvider,
  workable: workableProvider,
  phenom: phenomProvider,
};

// Providers that read HTML rather than JSON. Their row mapper returns parsed
// markup, so the fetcher asks for text instead of JSON.
export const HTML_ATS_PROVIDERS = new Set(['successfactors', 'workable', 'phenom']);

export const ATS_PROVIDER_IDS = Object.keys(ATS_PROVIDERS);
