/**
 * Hostname resolution + private-address classification for the Haux origin
 * SSRF guard (OD-54 follow-up F8).
 *
 * The rework's validator only checked IP literals, so an internal DNS name
 * (https://vault:4000) sailed through and was fetched with the tenant's
 * registration token attached. Origins are now resolved and every returned
 * address is checked — a hostname that resolves to anything private,
 * reserved, or link-local is refused before any Haux call.
 *
 * resolveHostnameAddresses is its own module so tests can mock DNS without
 * intercepting calls inside the route module.
 */

import { promises as dnsPromises } from 'node:dns';
import net from 'node:net';

/** The addresses a hostname resolves to (A/AAAA via the OS resolver). */
export async function resolveHostnameAddresses(hostname: string): Promise<string[]> {
  const records = await dnsPromises.lookup(hostname, { all: true });
  return records.map((record) => record.address);
}

/**
 * True for addresses a tenant-supplied origin must never reach:
 * this-host, loopback, link-local (incl. the 169.254.169.254 metadata
 * endpoint), private ranges, CGNAT, benchmarking, multicast, and reserved.
 * IPv6: loopback, unique-local (fc00::/7), link-local (fe80::/10), and
 * IPv4-mapped addresses (checked as their embedded IPv4).
 */
export function isPrivateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 0 || // this-host range
      a === 10 || // private
      a === 127 || // loopback
      (a === 100 && b >= 64 && b <= 127) || // CGNAT
      (a === 169 && b === 254) || // link-local / cloud metadata
      (a === 172 && b >= 16 && b <= 31) || // private
      (a === 192 && b === 168) || // private
      (a === 198 && (b === 18 || b === 19)) || // benchmarking
      a >= 224 // multicast + reserved
    );
  }
  const lower = ip.toLowerCase();
  if (lower === '::' || lower === '::1') return true;
  const mapped = lower.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mapped) return isPrivateAddress(mapped[1]);
  const firstHextet = lower.split(':')[0];
  // fe80::/10 spans fe80–febf in the first hextet.
  return /^f[cd]/.test(firstHextet) || /^fe[89ab]/.test(firstHextet);
}
