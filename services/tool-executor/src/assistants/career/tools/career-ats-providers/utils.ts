// Utility functions for ATS providers.
import {
  hostnameOf,
  isPlainObject,
} from '../career-helpers';

// Restricts a config-derived request to the hosts the provider legitimately
// contacts: the entry's own host plus every vendor domain the provider uses to
// reach its API. Pinning only the entry's host would block the provider's own
// API host; pinning only the vendor hosts would defeat the point of the guard.
//
// Only applied when the entry supplied a URL. A provider with a fixed literal
// host and no config input needs nothing.
export function providerHttpOptions(entry: any, provider: any) {
  const opts: Record<string, any> = {};
  const hosts = [];
  for (const raw of [entry && entry.api, entry && entry.careers_url]) {
    if (typeof raw !== 'string' || !raw) continue;
    const h = hostnameOf(raw);
    if (h) hosts.push(h);
  }
  if (provider && Array.isArray(provider.vendorDomains)) hosts.push(...provider.vendorDomains);
  if (!hosts.length) return opts;
  opts.allowedHosts = [...new Set(hosts)];
  return opts;
}

// Whether a fixed-host provider may claim this entry during auto-detection.
//
// A provider whose board identifier is a bare slug (Greenhouse, Lever, Ashby
// build their URL from the company name) must NOT claim an entry that points at
// a different vendor's careers page: "Deloitte" carries a Workday URL, and the
// slug "deloitte" would otherwise be probed against Greenhouse. An explicit
// `provider:` field still overrides this — the operator asked for it by name.
export function providerMayClaim(provider: any, entry: any) {
  if (!provider || !Array.isArray(provider.vendorDomains) || !provider.vendorDomains.length) return true;
  const supplied = [entry && entry.api, entry && entry.careers_url];
  let sawHost = false;
  for (const raw of supplied) {
    if (typeof raw !== 'string' || !raw) continue;
    const h = hostnameOf(raw);
    if (!h) continue;
    sawHost = true;
    const owned = provider.vendorDomains.some(function (d: any) {
      // String comparison rather than a built RegExp: a dynamic pattern would
      // have to be assembled from a string literal, where the enclosing
      // template literal can eat a backslash escape before the script parses.
      const clean = String(d).toLowerCase().replace(/^[.]+/, '');
      return h === clean || h.endsWith('.' + clean);
    });
    if (!owned) return false;
  }
  // No URL supplied: the slug is all there is, so the provider may try it.
  return !sawHost || true;
}

// Reads the documented array out of a payload, or returns null so the caller
// can tell "absent / wrong type" from "present and empty". An absent container
// is a markup or API change and must surface as a failure, not as zero jobs.
export function pickArray(payload: any, keys: any) {
  if (!isPlainObject(payload)) return null;
  for (const key of keys) {
    if (Array.isArray(payload[key])) return payload[key];
  }
  return null;
}
