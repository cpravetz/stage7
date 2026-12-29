// Haux channel boot gating tests.
//
// The boot hook must distinguish the three config-read outcomes: an
// unconfigured tenant keeps the channel closed (one line, no retry), a
// transiently unavailable artifacts/vault at boot retries with backoff (the
// deployed "configured but disconnected" symptom was a one-shot read losing
// the compose startup race), and a configured tenant with an unreadable
// secret warns and stops (retrying cannot succeed).

const readConfigMock = jest.fn();
const readSecretMock = jest.fn();
const startChannelMock = jest.fn();

jest.mock('../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { openChannelAtBoot, openChannelsAtBoot } from '../haux/channel-boot';
import type { ChannelBootDeps } from '../haux/channel-boot';

function deps(): ChannelBootDeps {
  return {
    readConfig: (...args: unknown[]) => readConfigMock(...args),
    readSecret: (...args: unknown[]) => readSecretMock(...args),
    startChannel: (...args: unknown[]) => startChannelMock(...args),
    // A real event-loop turn per attempt keeps the loop observable (a pure
    // resolved-promise delay would spin in microtasks and starve timers).
    delay: () => new Promise((resolve) => setImmediate(resolve)),
  };
}

const TENANT = 'stage7-local';
const CONFIG = { status: 'configured' as const, config: { connectionId: 'conn_x', hookUrl: 'http://h/v1', hauxOrigin: 'http://h' } };

describe('Haux channel boot gating', () => {
  beforeEach(() => {
    readConfigMock.mockReset();
    readSecretMock.mockReset();
    startChannelMock.mockReset();
  });

  it('starts the channel when the tenant is configured with a readable secret', async () => {
    readConfigMock.mockResolvedValue(CONFIG);
    readSecretMock.mockResolvedValue('sec');
    await openChannelAtBoot(TENANT, deps());
    expect(startChannelMock).toHaveBeenCalledTimes(1);
    expect(startChannelMock).toHaveBeenCalledWith('http://h', 'conn_x', 'sec', TENANT);
  });

  it('does not retry an unconfigured tenant', async () => {
    readConfigMock.mockResolvedValue({ status: 'unconfigured', config: null });
    await openChannelAtBoot(TENANT, deps());
    expect(startChannelMock).not.toHaveBeenCalled();
    expect(readConfigMock).toHaveBeenCalledTimes(1);
  });

  it('retries when the config read is unavailable at boot, then succeeds', async () => {
    readConfigMock
      .mockResolvedValueOnce({ status: 'unavailable', config: null })
      .mockResolvedValueOnce({ status: 'unavailable', config: null })
      .mockResolvedValueOnce(CONFIG);
    readSecretMock.mockResolvedValue('sec');
    await openChannelAtBoot(TENANT, deps());
    expect(readConfigMock).toHaveBeenCalledTimes(3);
    expect(startChannelMock).toHaveBeenCalledTimes(1);
  });

  it('keeps retrying while the read stays unavailable (no silent give-up)', async () => {
    readConfigMock.mockResolvedValue({ status: 'unavailable', config: null });
    let stopped = false;
    const d = deps();
    // Stop the loop after several attempts: a throw out of the read is
    // surfaced, not looped.
    d.readConfig = (...args: unknown[]) => {
      if (stopped) return Promise.reject(new Error('test end'));
      return readConfigMock(...args);
    };
    const pending = openChannelAtBoot(TENANT, d);
    // Several macrotask turns so the loop completes two full iterations
    // (read → delay → read) before we assert and stop it.
    for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
    expect(readConfigMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(startChannelMock).not.toHaveBeenCalled();
    stopped = true;
    await pending;
  });

  it('warns and does not retry when the secret is unreadable for a configured tenant', async () => {
    readConfigMock.mockResolvedValue(CONFIG);
    readSecretMock.mockResolvedValue(undefined);
    await openChannelAtBoot(TENANT, deps());
    expect(startChannelMock).not.toHaveBeenCalled();
    expect(readConfigMock).toHaveBeenCalledTimes(1);
  });
  it('opens the channel for every discovered tenant, not only the default', async () => {
    // A connection registered under another tenant must open its channel at
    // boot: discovery lists the tenant and openChannelAtBoot is called for it.
    readConfigMock.mockImplementation(async (tenantId: string) =>
      tenantId === 'other-tenant' ? CONFIG : { status: 'unconfigured', config: null },
    );
    readSecretMock.mockResolvedValue('sec');
    const d = { ...deps(), listTenants: async () => ['other-tenant'] };
    await openChannelsAtBoot(TENANT, d);
    expect(startChannelMock).toHaveBeenCalledTimes(1);
    expect(startChannelMock).toHaveBeenCalledWith('http://h', 'conn_x', 'sec', 'other-tenant');
  });
  it('falls back to the default tenant when discovery fails', async () => {
    readConfigMock.mockResolvedValue({ status: 'unconfigured', config: null });
    const d = { ...deps(), listTenants: async () => { throw new Error('artifacts down'); } };
    await openChannelsAtBoot(TENANT, d);
    expect(readConfigMock).toHaveBeenCalledWith(TENANT);
  });
});
