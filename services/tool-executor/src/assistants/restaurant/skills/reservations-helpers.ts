export const SAFETY_BOUNDARY = "food safety / allergen protocol";
export const NL = "\n";

export function buildFailResponse(status: string, message: string, title: string) {
  return {
    success: false,
    status,
    error: message,
    data: null,
    present: [{ id: 'notice', title, kind: 'text', body: message + NL + NL + SAFETY_BOUNDARY }],
  };
}

export function buildPresentNotice(title: string, body: string) {
  return {
    success: false,
    status: 'not-connected',
    connected: false,
    data: null,
    error: null,
    present: [{ id: 'notice', title, kind: 'text', body: body + NL + NL + SAFETY_BOUNDARY }],
  };
}

export function resolveUpstreamEnvelope(input: any) {
  let envelope = input && input.upstreamData;
  if (!envelope || typeof envelope !== 'object') return null;
  if (typeof envelope.output === 'string') {
    try { envelope = JSON.parse(envelope.output); } catch { return null; }
  }
  return envelope && typeof envelope === 'object' ? envelope : null;
}

export function extractProfileData(input: any, upstreamData: any) {
  const guestId = input.guestId || upstreamData.guestId || ('guest_' + Date.now());
  const name = input.name || upstreamData.name || upstreamData.guestName || 'Unknown';
  const phone = input.phone || upstreamData.phone || '';
  const email = input.email || upstreamData.email || '';
  const preferences = input.preferences || upstreamData.preferences || {};
  return { id: guestId, name, phone, email, preferences };
}

export function hasProfileData(profile: any) {
  return (profile.name && profile.name !== 'Unknown') || profile.phone || profile.email || (profile.preferences && typeof profile.preferences === 'object' && Object.keys(profile.preferences).length > 0);
}

export function storeProfile(ctx: any, profile: any, endpoint: string, upstream: any) {
  const profiles = ctx.store.load('guest_profiles', []);
  const list = Array.isArray(profiles) ? profiles : [];
  const stored = {
    ...profile,
    status: endpoint ? 'staged' : 'not-connected',
    updatedAt: new Date().toISOString(),
    source: upstream ? 'event' : 'manual',
  };
  const existingIdx = list.findIndex((p: any) => p && p.id === profile.id);
  if (existingIdx >= 0) list[existingIdx] = stored; else list.unshift(stored);
  ctx.store.save('guest_profiles', list.slice(0, 100));
}

export function buildDryRunReport(profile: any, endpoint: string) {
  const lines = [];
  lines.push('Guest profile created (dry-run — no live endpoint mutation).');
  lines.push('');
  lines.push('Profile details:');
  lines.push('  Guest ID: ' + profile.id);
  lines.push('  Name: ' + profile.name);
  lines.push('  Phone: ' + (profile.phone || '(not provided)'));
  lines.push('  Email: ' + (profile.email || '(not provided)'));
  const prefKeys = Object.keys(profile.preferences);
  if (prefKeys.length > 0) {
    lines.push('  Preferences:');
    prefKeys.forEach(function (key) { lines.push('    ' + key + ': ' + profile.preferences[key]); });
  } else {
    lines.push('  Preferences: (none provided)');
  }
  lines.push('');
  lines.push('Endpoint: ' + endpoint + ' (dry-run, profile shown but not persisted remotely)');
  lines.push('');
  lines.push(SAFETY_BOUNDARY);
  return lines;
}

export function buildSuccessResponse(profile: any, lines: string[]) {
  return { success: true, data: profile, present: [{ id: 'report', title: 'Guest Profile (dry-run)', kind: 'text', body: lines.join(NL) }] };
}