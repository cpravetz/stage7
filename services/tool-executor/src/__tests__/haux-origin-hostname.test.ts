/**
 * Haux origin validation.
 *
 * The OD-52 base commit (67466c38) retired the async DNS-resolution SSRF
 * guard: the integration is runtime by design — a tenant can point stage7 at
 * any Haux server it can reach, and egress policy belongs in the network
 * layer, not in this app's configuration. assertSafeHauxOrigin is therefore
 * synchronous and validates URL shape only. The isPrivateAddress
 * classification table is still pinned (the util remains for other callers);
 * the origin tests below pin the current shape contract, not the retired
 * guard.
 */

import { isPrivateAddress } from '../utils/hostname';
import { assertSafeHauxOrigin } from '../routes/haux-connection';
import { Stage7Error } from '@stage7/shared';

describe('isPrivateAddress: the classification table', () => {
  it('refuses this-host, loopback, private, CGNAT, metadata, benchmarking, multicast', () => {
    const privateIps = [
      '0.0.0.0', '0.1.2.3',
      '10.0.0.1', '10.255.255.255',
      '127.0.0.1', '127.8.8.8',
      '100.64.0.1', '100.127.255.255',
      '169.254.169.254', // cloud metadata endpoint
      '172.16.0.1', '172.31.255.255',
      '192.168.1.1',
      '198.18.0.1', '198.19.255.255',
      '224.0.0.1', '255.255.255.255',
    ];
    for (const ip of privateIps) expect(isPrivateAddress(ip)).toBe(true);
  });

  it('allows public unicast addresses', () => {
    for (const ip of ['93.184.216.34', '1.1.1.1', '8.8.8.8', '172.32.0.1', '100.128.0.1', '198.20.0.1']) {
      expect(isPrivateAddress(ip)).toBe(false);
    }
  });

  it('classifies IPv6 loopback, unique-local, link-local, and IPv4-mapped', () => {
    expect(isPrivateAddress('::1')).toBe(true);
    expect(isPrivateAddress('::')).toBe(true);
    expect(isPrivateAddress('fc00::1')).toBe(true);
    expect(isPrivateAddress('fd12:3456::1')).toBe(true);
    expect(isPrivateAddress('fe80::1')).toBe(true);
    expect(isPrivateAddress('::ffff:10.0.0.1')).toBe(true);
    expect(isPrivateAddress('::ffff:93.184.216.34')).toBe(false);
    expect(isPrivateAddress('2001:db8::1')).toBe(false);
  });
});

describe('assertSafeHauxOrigin: origin shape contract', () => {
  it('accepts a bare https origin and strips a trailing slash', () => {
    expect(assertSafeHauxOrigin('https://haux.example.com')).toBe('https://haux.example.com');
    expect(assertSafeHauxOrigin('https://haux.example.com/')).toBe('https://haux.example.com');
  });

  it('accepts the localhost alias for a self-hosted local Haux', () => {
    expect(assertSafeHauxOrigin('http://localhost:5173/')).toBe('http://localhost:5173');
  });

  it('refuses a value that is not a URL', () => {
    expect(() => assertSafeHauxOrigin('not a url')).toThrow(Stage7Error);
  });

  it('refuses a path, query, or fragment on the origin', () => {
    expect(() => assertSafeHauxOrigin('https://haux.example.com/v1')).toThrow(Stage7Error);
    expect(() => assertSafeHauxOrigin('https://haux.example.com/?x=1')).toThrow(Stage7Error);
    expect(() => assertSafeHauxOrigin('https://haux.example.com/#frag')).toThrow(Stage7Error);
  });

  it('refuses non-http protocols', () => {
    expect(() => assertSafeHauxOrigin('ftp://haux.example.com')).toThrow(Stage7Error);
  });

  it('refuses embedded credentials', () => {
    expect(() => assertSafeHauxOrigin('https://user:pass@haux.example.com')).toThrow(Stage7Error);
  });
});
