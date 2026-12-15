import fs from 'fs';
import os from 'os';
import path from 'path';
import { MathExecutor, MathResult } from '../src/executors/MathExecutor';
import { DataAnalysisExecutor, DataAnalysisResult } from '../src/executors/DataAnalysisExecutor';
import { CalendarExecutor, CalendarResult } from '../src/executors/CalendarExecutor';
import { WeatherExecutor, WeatherResult } from '../src/executors/WeatherExecutor';
import { ApiClientExecutor, ApiClientResult } from '../src/executors/ApiClientExecutor';
import { ToolCredentials } from '../src/services/CredentialProvider';

const NO_CREDS: ToolCredentials = {};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

// ---------------------------------------------------------------------------
// MathExecutor
// ---------------------------------------------------------------------------

describe('WeatherExecutor', () => {
  const executor = new WeatherExecutor();
  const originalFetch = global.fetch;
  let fetchMock: jest.Mock;

  const GEOCODE_BODY = {
    results: [{ name: 'Berlin', latitude: 52.52, longitude: 13.41, country: 'Germany', admin1: 'Berlin' }],
  };
  const FORECAST_BODY = {
    current: {
      time: '2026-03-02T08:15',
      temperature_2m: 6.4,
      relative_humidity_2m: 72,
      apparent_temperature: 4.1,
      precipitation: 0.2,
      weather_code: 61,
      wind_speed_10m: 11.5,
      is_day: 1,
    },
  };

  beforeEach(() => {
    fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  it('geocodes then fetches the forecast, and returns mapped conditions', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(GEOCODE_BODY)).mockResolvedValueOnce(jsonResponse(FORECAST_BODY));

    const result: WeatherResult = await executor.execute({ location: 'Berlin' }, NO_CREDS);
    expect(result.success).toBe(true);
    expect(result.weather).toBeDefined();
    expect(result.weather!.location).toBe('Berlin, Berlin, Germany');
    expect(result.weather!.latitude).toBeCloseTo(52.52);
    expect(result.weather!.temperature).toBeCloseTo(6.4);
    expect(result.weather!.condition).toBe('Slight rain');
    expect(result.weather!.isDay).toBe(true);
    expect(result.weather!.units).toBe('metric');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const geoUrl = new URL(String(fetchMock.mock.calls[0][0]));
    expect(geoUrl.origin + geoUrl.pathname).toBe('https://geocoding-api.open-meteo.com/v1/search');
    expect(geoUrl.searchParams.get('name')).toBe('Berlin');
    expect(geoUrl.searchParams.get('count')).toBe('1');
    expect(geoUrl.searchParams.get('language')).toBe('en');
    expect(geoUrl.searchParams.get('format')).toBe('json');

    const forecastUrl = new URL(String(fetchMock.mock.calls[1][0]));
    expect(forecastUrl.origin + forecastUrl.pathname).toBe('https://api.open-meteo.com/v1/forecast');
    expect(forecastUrl.searchParams.get('latitude')).toBe('52.52');
    expect(forecastUrl.searchParams.get('longitude')).toBe('13.41');
    expect(forecastUrl.searchParams.get('timezone')).toBe('UTC');
    expect(forecastUrl.searchParams.get('current')).toBe(
      'temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m,is_day'
    );
    expect(forecastUrl.searchParams.get('temperature_unit')).toBeNull();
  });

  it('requests fahrenheit/mph and a forecast window for imperial units', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(GEOCODE_BODY)).mockResolvedValueOnce(jsonResponse(FORECAST_BODY));
    const result = await executor.execute({ location: 'Berlin', units: 'imperial', forecastDays: 3 }, NO_CREDS);
    expect(result.success).toBe(true);
    expect(result.weather!.units).toBe('imperial');

    const forecastUrl = new URL(String(fetchMock.mock.calls[1][0]));
    expect(forecastUrl.searchParams.get('temperature_unit')).toBe('fahrenheit');
    expect(forecastUrl.searchParams.get('wind_speed_unit')).toBe('mph');
    expect(forecastUrl.searchParams.get('forecast_days')).toBe('3');
  });

  it('maps WMO weather codes to readable conditions', async () => {
    const cases: Array<[number, string]> = [
      [0, 'Clear sky'],
      [2, 'Partly cloudy'],
      [3, 'Overcast'],
      [45, 'Fog'],
      [55, 'Dense drizzle'],
      [65, 'Heavy rain'],
      [75, 'Heavy snow fall'],
      [82, 'Violent rain showers'],
      [86, 'Heavy snow showers'],
      [95, 'Thunderstorm'],
    ];
    for (const [code, expected] of cases) {
      fetchMock.mockReset();
      fetchMock
        .mockResolvedValueOnce(jsonResponse(GEOCODE_BODY))
        .mockResolvedValueOnce(jsonResponse({ current: { ...FORECAST_BODY.current, weather_code: code } }));
      const result = await executor.execute({ location: 'Berlin' }, NO_CREDS);
      expect(result.weather!.condition).toBe(expected);
    }
  });

  it('reports a blank location without calling the network', async () => {
    const result = await executor.execute({ location: '   ' }, NO_CREDS);
    expect(result.success).toBe(false);
    expect(result.error).toBe('Weather location is required');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects an out-of-range forecastDays', async () => {
    const result = await executor.execute({ location: 'Berlin', forecastDays: 30 }, NO_CREDS);
    expect(result.success).toBe(false);
    expect(result.error).toContain('forecastDays');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns a clear error when geocoding finds nothing', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ results: [] }));
    const result = await executor.execute({ location: 'Nowhereville' }, NO_CREDS);
    expect(result.success).toBe(false);
    expect(result.error).toBe("No location found for 'Nowhereville'");
  });

  it('surfaces a non-OK HTTP response from Open-Meteo', async () => {
    fetchMock.mockResolvedValueOnce(new Response('upstream exploded', { status: 503 }));
    const result = await executor.execute({ location: 'Berlin' }, NO_CREDS);
    expect(result.success).toBe(false);
    expect(result.error).toContain('503');
    expect(result.error).toContain('upstream exploded');
  });

  it('surfaces a network failure without throwing', async () => {
    fetchMock.mockRejectedValueOnce(new Error('ECONNRESET'));
    const result = await executor.execute({ location: 'Berlin' }, NO_CREDS);
    expect(result.success).toBe(false);
    expect(result.error).toContain('ECONNRESET');
  });

  it('applies a timeout signal to every request', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(GEOCODE_BODY)).mockResolvedValueOnce(jsonResponse(FORECAST_BODY));
    await executor.execute({ location: 'Berlin' }, NO_CREDS);
    for (const call of fetchMock.mock.calls) {
      const init = call[1] as RequestInit;
      expect(init.signal).toBeDefined();
    }
  });
});

// ---------------------------------------------------------------------------
// ApiClientExecutor (fully mocked network)
// ---------------------------------------------------------------------------

describe('ApiClientExecutor', () => {
  const executor = new ApiClientExecutor();
  const originalFetch = global.fetch;
  let fetchMock: jest.Mock;

  beforeEach(() => {
    fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
    delete process.env.API_CLIENT_BASE_URL;
  });

  afterAll(() => {
    global.fetch = originalFetch;
    delete process.env.API_CLIENT_BASE_URL;
  });

  const creds = (extra: ToolCredentials = {}): ToolCredentials => ({
    api_base_url: 'https://api.acme.test/v1',
    ...extra,
  });

  it('joins the path onto the configured base and appends the query string', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: 7 }, 200));
    const result: ApiClientResult = await executor.execute(
      { path: 'users/7', query: { verbose: true, page: 2 } },
      creds()
    );
    expect(result.success).toBe(true);
    expect(result.status).toBe(200);
    expect(result.data).toEqual({ id: 7 });
    expect(typeof result.durationMs).toBe('number');

    const url = new URL(String(fetchMock.mock.calls[0][0]));
    expect(url.origin + url.pathname).toBe('https://api.acme.test/v1/users/7');
    expect(url.searchParams.get('verbose')).toBe('true');
    expect(url.searchParams.get('page')).toBe('2');
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.method).toBe('GET');
    expect(init.signal).toBeDefined();
  });

  it('adds the right auth header for each mode', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ ok: true }));

    await executor.execute({ path: 'a', auth: 'bearer' }, creds({ api_token: 'tok-123' }));
    expect((fetchMock.mock.calls[0][1] as RequestInit).headers).toMatchObject({ Authorization: 'Bearer tok-123' });

    fetchMock.mockClear();
    await executor.execute({ path: 'a', auth: 'basic' }, creds({ api_username: 'u', api_password: 'p' }));
    const basic = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    expect(basic.Authorization).toBe(`Basic ${Buffer.from('u:p').toString('base64')}`);

    fetchMock.mockClear();
    await executor.execute({ path: 'a', auth: 'apiKeyHeader' }, creds({ api_key: 'k', api_key_header: 'X-Api-Key' }));
    expect((fetchMock.mock.calls[0][1] as RequestInit).headers).toMatchObject({ 'X-Api-Key': 'k' });

    fetchMock.mockClear();
    await executor.execute({ path: 'a' }, creds());
    expect((fetchMock.mock.calls[0][1] as RequestInit).headers).not.toHaveProperty('Authorization');
  });

  it('sends a JSON body for non-GET methods', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ created: true }, 201));
    const result = await executor.execute(
      { path: 'items', method: 'POST', body: { name: 'thing' }, headers: { 'X-Trace': 'abc' } },
      creds()
    );
    expect(result.success).toBe(true);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.method).toBe('POST');
    expect(init.body).toBe(JSON.stringify({ name: 'thing' }));
    expect(init.headers).toMatchObject({ 'X-Trace': 'abc', 'Content-Type': 'application/json' });
  });

  it('rejects absolute URLs and scheme-relative paths (SSRF guard)', async () => {
    const hostile = ['https://evil.test/steal', 'http://169.254.169.254/latest/meta-data', '//evil.test/x', 'file:///etc/passwd'];
    for (const p of hostile) {
      const result = await executor.execute({ path: p }, creds());
      expect(result.success).toBe(false);
      expect(result.error).toContain('relative path');
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps a traversing path on the configured origin', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }));
    const result = await executor.execute({ path: '../../other/thing' }, creds());
    expect(result.success).toBe(true);
    const url = new URL(String(fetchMock.mock.calls[0][0]));
    expect(url.origin).toBe('https://api.acme.test');
    expect(url.pathname).toBe('/other/thing');
  });

  it('rejects a non-http base URL', async () => {
    const result = await executor.execute({ path: 'a' }, { api_base_url: 'ftp://files.acme.test' });
    expect(result.success).toBe(false);
    expect(result.error).toContain('http or https');
  });

  it('rejects credentials embedded in the base URL', async () => {
    const result = await executor.execute({ path: 'a' }, { api_base_url: 'https://user:pass@api.acme.test/v1' });
    expect(result.success).toBe(false);
    expect(result.error).toContain('must not embed credentials');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports a clear error when no base URL is configured', async () => {
    const result = await executor.execute({ path: 'a' }, {});
    expect(result.success).toBe(false);
    expect(result.error).toBe(
      "No API base URL configured. Provide the 'api_base_url' credential or set API_CLIENT_BASE_URL."
    );
  });

  it('falls back to API_CLIENT_BASE_URL', async () => {
    process.env.API_CLIENT_BASE_URL = 'https://env.acme.test/api';
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }));
    const result = await executor.execute({ path: 'ping' }, {});
    expect(result.success).toBe(true);
    expect(new URL(String(fetchMock.mock.calls[0][0])).pathname).toBe('/api/ping');
    delete process.env.API_CLIENT_BASE_URL;
  });

  it('requires a path', async () => {
    const result = await executor.execute({ path: '  ' }, creds());
    expect(result.success).toBe(false);
    expect(result.error).toContain("'path' argument is required");
    // Pre-flight validation: no request was sent, so the outcome is known and
    // the agent can correct the arguments instead of blocking on an uncertain action.
    expect(result.outcomeKnown).toBe(true);
  });

  it('rejects an unsupported method and missing auth credentials', async () => {
    const badMethod = await executor.execute({ path: 'a', method: 'TRACE' as never }, creds());
    expect(badMethod.success).toBe(false);
    expect(badMethod.error).toContain('Unsupported HTTP method');

    const missingToken = await executor.execute({ path: 'a', auth: 'bearer' }, creds());
    expect(missingToken.success).toBe(false);
    expect(missingToken.error).toContain('api_token');

    const missingKey = await executor.execute({ path: 'a', auth: 'apiKeyHeader' }, creds());
    expect(missingKey.success).toBe(false);
    expect(missingKey.error).toContain('api_key');
  });

  it('returns non-2xx as a failure with the body, or as success when opted in', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ message: 'nope' }), {
      status: 404,
      statusText: 'Not Found',
      headers: { 'content-type': 'application/json' },
    }));
    const failed = await executor.execute({ path: 'missing' }, creds());
    expect(failed.success).toBe(false);
    expect(failed.status).toBe(404);
    expect(failed.data).toEqual({ message: 'nope' });
    expect(failed.error).toContain('HTTP 404');
    expect(failed.error).toContain('nope');

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ message: 'nope' }), {
      status: 404,
      statusText: 'Not Found',
      headers: { 'content-type': 'application/json' },
    }));
    const accepted = await executor.execute({ path: 'missing', acceptErrorResponses: true }, creds());
    expect(accepted.success).toBe(true);
    expect(accepted.status).toBe(404);
    expect(accepted.data).toEqual({ message: 'nope' });
  });

  it('returns a clear error on a network failure', async () => {
    fetchMock.mockRejectedValueOnce(new Error('socket hang up'));
    const result = await executor.execute({ path: 'a' }, creds());
    expect(result.success).toBe(false);
    expect(result.error).toContain('socket hang up');
  });

  it('uses the caller supplied timeout signal', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({}));
    await executor.execute({ path: 'a', timeoutMs: 250 }, creds());
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.signal).toBeDefined();
  });
});
