/**
 * Haux origin hostname validation (OD-54 follow-up F8).
 *
 * The rework's SSRF guard checked IP literals only, so an internal DNS name
 * (https://vault:4000) passed and would be fetched with the tenant's
 * registration token attached. The guard now resolves the hostname and
 * refuses private/reserved/link-local answers before any Haux call. DNS is
 * mocked — these tests pin the classification and the guard's decisions, not
 * the OS resolver.
 */

const resolveHostnameAddressesMock = jest.fn();

jest.mock('../utils/hostname', () => ({
  ...jest.requireActual('../utils/hostname'),
  resolveHostnameAddresses: (...args: unknown[]) => resolveHostnameAddressesMock(...args),
}));

import { isPrivateAddress } from '../utils/hostname';
import { assertSafeHauxOrigin } from '../routes/haux-connection';

beforeEach(() => {
  resolveHostnameAddressesMock.mockReset();
  // Default: the host resolves to a public address (the happy path).
  resolveHostnameAddressesMock.mockResolvedValue(['93.184.216.34']);
});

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

describe('assertSafeHauxOrigin: hostname forms', () => {
  it('refuses a vault:4000-style internal DNS name that resolves private', async () => {
    resolveHostnameAddressesMock.mockResolvedValue(['10.0.0.5']);
    await expect(assertSafeHauxOrigin('https://vault:4000')).rejects.toMatchObject({ statusCode: 400 });
    expect(resolveHostnameAddressesMock).toHaveBeenCalledWith('vault');
  });

  it('refuses an internal name even when only one of several answers is private', async () => {
    resolveHostnameAddressesMock.mockResolvedValue(['93.184.216.34', '192.168.1.10']);
    await expect(assertSafeHauxOrigin('https://haux.internal')).rejects.toMatchObject({ statusCode: 400 });
  });

  it('refuses a host that does not resolve', async () => {
    resolveHostnameAddressesMock.mockRejectedValue(new Error('ENOTFOUND'));
    await expect(assertSafeHauxOrigin('https://no-such-host.example')).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('does not resolve'),
    });
  });

  it('allows a public hostname without consulting the literal checks', async () => {
    await expect(assertSafeHauxOrigin('https://haux.example.com')).resolves.toBe('https://haux.example.com');
  });

  it('allows the localhost alias (http, self-hosted local Haux) without DNS', async () => {
    await expect(assertSafeHauxOrigin('http://localhost:5173/')).resolves.toBe('http://localhost:5173');
    expect(resolveHostnameAddressesMock).not.toHaveBeenCalled();
  });

  it('still refuses private IP literals before any DNS work', async () => {
    await expect(assertSafeHauxOrigin('http://169.254.169.254:8080')).rejects.toMatchObject({ statusCode: 400 });
    expect(resolveHostnameAddressesMock).not.toHaveBeenCalled();
  });
});
