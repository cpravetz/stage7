// Profile targeting for career job discovery: reads the stored candidate
// profile and derives search queries, companies, and keywords from it when
// the caller supplied none.
import { asList, isPlainObject, stripHtml } from './career-helpers';

// Reads the stored profile so a run with no explicit criteria can still search.
// Returns { profile, targetRoles, targetCompanies, keywords, resumeText }.
export function loadCandidateProfile(input: any, ctx: any) {
  const profileId = input.profileId || 'default';
  return ctx.store.load('profiles/' + profileId, null);
}

export function collectResumeText(profile: any) {
  if (!isPlainObject(profile)) return '';
  const parts = [];
  const r = profile.resume;
  if (isPlainObject(r)) {
    if (typeof r.parsedText === 'string') parts.push(r.parsedText);
    if (typeof r.rawText === 'string' && r.rawText !== r.parsedText) parts.push(r.rawText);
  }
  if (typeof profile.resumeText === 'string') parts.push(profile.resumeText);
  if (typeof profile.summary === 'string') parts.push(profile.summary);
  return parts.filter(Boolean).join('\n').trim();
}

// Stems a role phrase to its distinctive head noun so "Chief Product Officer"
// and "Senior Product Manager" share the searchable token "product".
export function roleTokens(role: any) {
  const stop = new Set(['a', 'an', 'the', 'of', 'and', 'or', 'to', 'for', 'in', 'at', 'senior', 'sr', 'junior', 'jr', 'staff', 'principal', 'lead', 'head', 'chief', 'vp', 'vice', 'president', 'director', 'manager', 'associate', 'specialist', 'general']);
  const words = String(role || '').toLowerCase().split(/[^a-z0-9+#.]+/).filter(Boolean);
  return words.filter(function (w) { return w.length > 2 && !stop.has(w); });
}

// Derives search queries from the profile when the caller gave none.
//
// Order of preference:
//   1. preferences.targetRoles, which the user has already curated
//   2. title-ish lines from the resume, which is the "determine it from my
//      resume" path
//
// The resume path deliberately looks for a self-declared title near the top of
// the document rather than trying to infer one from the whole body: a resume
// contains every job the candidate has ever had, so scanning all of it yields
// whatever is most frequent rather than what they want next.
export function deriveQueriesFromProfile(profile: any) {
  const prefs = isPlainObject(profile) && isPlainObject(profile.preferences) ? profile.preferences : {};
  const explicit = asList(prefs.targetRoles);
  if (explicit.length) return { queries: explicit, from: 'profile preferences.targetRoles' };

  const resume = collectResumeText(profile);
  if (!resume) return { queries: [], from: null };

  const lines = resume.split(/[\r\n]+/).map(function (l) { return l.trim(); }).filter(Boolean);
  const found = [];
  for (const line of lines.slice(0, 25)) {
    const t = stripHtml(line);
    // A headline line: short, no sentence punctuation, and contains a role word.
    if (t.length > 60 || t.length < 3) continue;
    if (/[.!?;]/.test(t)) continue;
    if (/\b(experience|education|skills|summary|contact|email|phone|linkedin|github|http)/i.test(t)) continue;
    const tokens = roleTokens(t);
    if (!tokens.length) continue;
    if (!/(officer|manager|director|engineer|developer|designer|analyst|scientist|architect|consultant|lead|head|vp|president|specialist|strategist|marketer|recruiter|researcher|writer|accountant|attorney|advisor|scientist|technician|nurse|teacher|professor|sales)/i.test(t)) continue;
    found.push(t);
    if (found.length >= 3) break;
  }
  return { queries: found, from: 'resume headline' };
}

// Derives target companies from the profile, used to seed the ATS tier when the
// caller named no companies.
export function deriveCompaniesFromProfile(profile: any) {
  const prefs = isPlainObject(profile) && isPlainObject(profile.preferences) ? profile.preferences : {};
  const explicit = asList(prefs.targetCompanies);
  if (explicit.length) return explicit;
  const fromResume: string[] = [];
  const resume = collectResumeText(profile);
  const expRe = /\b(?:at|@)\s+([A-Z][A-Za-z0-9&.\- ]{1,40})/g;
  let m;
  while ((m = expRe.exec(resume)) && fromResume.length < 15) {
    const name = m[1].trim().replace(/[.,]$/, '');
    if (name.length > 1 && !fromResume.includes(name)) fromResume.push(name);
  }
  return fromResume;
}

// Keyword filter terms derived from the profile, used to keep the query
// substring test from admitting every listing that shares one common word.
export function deriveKeywordsFromProfile(profile: any) {
  const prefs = isPlainObject(profile) && isPlainObject(profile.preferences) ? profile.preferences : {};
  return asList(prefs.keywords).map(function (k) { return String(k).toLowerCase(); }).filter(Boolean);
}
