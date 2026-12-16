import type { IsolatedHttpMock } from './types';

export function javascriptHttpMockPrelude(mocks: IsolatedHttpMock[]): string {
  if (mocks.length === 0) return '';
  return `
const __stage7_http_mocks = ${JSON.stringify(mocks)};
  const __stage7_http_mock_uses = __stage7_http_mocks.map(() => 0);
  // Twilio account/message SIDs and similar provider identifiers are generated
  // independently by the contract and the tool (the tool reads them from dummy
  // credentials during isolated tests). Treat any long ID-like path segment as
  // a wildcard so the two can diverge on the exact identifier without breaking
  // the acceptance match. Test fixtures also commonly pin a fake host
  // (e.g. api.twilio.test) while the generated tool calls the real provider
  // host (api.twilio.com); strip the scheme and any *.test host so host
  // differences between the contract and the generated tool never block a match.
  const __stage7_normalize = (value) => String(value)
    .replace(/^https?:\\/\\//i, '')
    .replace(/\\/[a-z0-9.-]*\\.test/gi, '')
    .replace(/[A-Za-z0-9_-]{20,}/g, '*');
  const __stage7_pattern_matches = (pattern, url) => {
    const expression = new RegExp('^' + __stage7_normalize(pattern).replace(/[.+?^\${}()|[\\]\\\\]/g, '\\\\$&').replace(/\\\*/g, '.*') + '$');
    return expression.test(__stage7_normalize(url));
  };
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    const method = String(init.method || input.method || 'GET').toUpperCase();
    const index = __stage7_http_mocks.findIndex((fixture, fixtureIndex) =>
      fixture.method === method
      && __stage7_pattern_matches(fixture.urlPattern, url)
      && __stage7_http_mock_uses[fixtureIndex] === 0
    );
    if (index < 0) throw new Error('Unmatched HTTP request blocked by the isolated test harness: ' + method + ' ' + url);
    const fixture = __stage7_http_mocks[index];
    const rawBody = init.body == null && input instanceof Request ? await input.text() : init.body;
    const requestBody = typeof rawBody === 'string' ? rawBody : (rawBody == null ? '' : String(rawBody));
    // Accept either a string or a JSON-object expected body: the LLM naturally
    // describes form/JSON bodies as objects, and both must compare against the
    // serialized request body the generated tool actually emits.
    const expectedBody = fixture.expectedRequestBody === undefined
      ? undefined
      : typeof fixture.expectedRequestBody === 'string'
        ? fixture.expectedRequestBody
        : JSON.stringify(fixture.expectedRequestBody);
    if (expectedBody !== undefined && requestBody !== expectedBody) {
      throw new Error('HTTP request body did not match the test fixture for ' + method + ' ' + url);
    }
    __stage7_http_mock_uses[index]++;
    const responseBody = fixture.responseStatus === 204 ? null : JSON.stringify(fixture.responseBody);
    return new Response(responseBody, { status: fixture.responseStatus, headers: fixture.responseHeaders || {} });
  };
  process.on('beforeExit', () => {
    if (__stage7_http_mock_uses.some((count) => count === 0)) {
      console.error('One or more expected HTTP fixture requests were not made');
      process.exitCode = 1;
    }
  });
  `;
}

export function pythonHttpMockPrelude(mocks: IsolatedHttpMock[]): string {
  if (mocks.length === 0) return '';
  return `
import io
import urllib.request

__stage7_http_mocks = json.loads(base64.b64decode('${Buffer.from(JSON.stringify(mocks)).toString('base64')}'))
__stage7_http_mock_uses = [0 for _ in __stage7_http_mocks]

class __Stage7MockResponse(io.BytesIO):
    def __init__(self, content, status, headers):
        super().__init__(content)
        self.status = status
        self.code = status
        self.headers = headers
    def __enter__(self):
        return self
    def __exit__(self, exc_type, exc_value, traceback):
        self.close()

def __stage7_mock_urlopen(request, *args, **kwargs):
    if isinstance(request, urllib.request.Request):
        url = request.full_url
        method = request.get_method().upper()
        data = request.data
    else:
        url = str(request)
        method = 'GET'
        data = None
    body = data.decode() if isinstance(data, bytes) else (str(data) if data is not None else '')
    for index, fixture in enumerate(__stage7_http_mocks):
        pattern = '^' + __import__('re').escape(fixture['urlPattern']).replace(r'\\*', '.*') + '$'
        if fixture['method'] != method or not __import__('re').match(pattern, url) or __stage7_http_mock_uses[index] > 0:
            continue
        expected = fixture.get('expectedRequestBody')
        if expected is not None:
            expectedStr = expected if isinstance(expected, str) else json.dumps(expected)
            if body != expectedStr:
                raise RuntimeError('HTTP request body did not match the test fixture for ' + method + ' ' + url)
        __stage7_http_mock_uses[index] += 1
        response_body = b'' if fixture['responseStatus'] == 204 else json.dumps(fixture['responseBody']).encode()
        response = __Stage7MockResponse(response_body, fixture['responseStatus'], fixture.get('responseHeaders', {}))
        if fixture['responseStatus'] >= 400:
            raise urllib.error.HTTPError(url, fixture['responseStatus'], 'Mock HTTP error', response.headers, response)
        return response
    raise RuntimeError('Unmatched HTTP request blocked by the isolated test harness: ' + method + ' ' + url)

urllib.request.urlopen = __stage7_mock_urlopen
`;
}
