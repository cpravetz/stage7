import { pythonHttpMockPrelude } from './httpMocks';
import type { NamedCredentialSource } from '../../services/CredentialProvider';
import type { CodeExecutionOptions } from './types';

export interface PythonPreludeArgs {
  options: CodeExecutionOptions;
  resolvedCreds: Record<string, string | undefined>;
  sourceMappings: NamedCredentialSource[];
  vaultToken: string;
}

/**
 * Build the script the Python sandbox runs: base64-encoded
 * input/config/credentials, credential helpers, the `__resolve_auth`
 * implementation, any isolated HTTP fixtures, then the tool's own code.
 */
export function buildPythonPrelude(args: PythonPreludeArgs): string {
  const { options, resolvedCreds, sourceMappings, vaultToken } = args;
  const code = options.code;
        const wrapped = `import json
import os
import base64
import urllib.request

__tool_input = json.loads(base64.b64decode('${Buffer.from(JSON.stringify(options.input || {})).toString('base64')}'))

__skill_config = json.loads(base64.b64decode('${Buffer.from(JSON.stringify(options.config || {})).toString('base64')}'))

__skill_credentials = json.loads(base64.b64decode('${Buffer.from(JSON.stringify({ ...resolvedCreds, ...options.credentials })).toString('base64')}'))

__credential_sources = json.loads(base64.b64decode('${Buffer.from(JSON.stringify(sourceMappings)).toString('base64')}'))

def __get_credential(logical_key):
    return __skill_credentials.get(logical_key, '')

def __get_credential_source(logical_key):
    for s in __credential_sources:
        if s.get('logicalKey') == logical_key:
            return s
    return None

async def __resolve_auth(auth):
    import asyncio
    type_ = (auth.get('type') if auth else None) or 'none'
    headers = {}
    
    async def resolve_val(val):
        if val is None:
            return ''
        if isinstance(val, dict):
            if val.get('vaultSecretId'):
                try:
                    vault_url = os.environ.get('VAULT_URL', 'http://vault:4000')
                    req = urllib.request.Request(
                        f'{vault_url}/api/vault/secrets/{val["vaultSecretId"]}/decrypt',
                        headers={'Authorization': 'Bearer ' + base64.b64decode('${Buffer.from(vaultToken).toString('base64')}').decode()}
                    )
                    with urllib.request.urlopen(req, timeout=5) as resp:
                        import json as json_mod
                        data = json_mod.loads(resp.read().decode())
                        return data.get('plaintext', '') or ''
                except Exception:
                    return ''
            if val.get('envVar'):
                return os.environ.get(val['envVar'], '') or ''
            if val.get('configKey'):
                return os.environ.get(val['configKey'], '') or ''
            return ''
        if isinstance(val, str):
            import re
            m = re.match(r'^\\$\\{(\\w+)\\}$', val)
            return os.environ.get(m.group(1), '') if m else val
        return str(val)
    
    if type_ == 'bearer':
        tok = auth.get('token')
        t = await resolve_val(tok if tok is not None else auth.get('accessToken'))
        if t:
            headers['Authorization'] = 'Bearer ' + t
    elif type_ == 'basic':
        u = await resolve_val(auth.get('username'))
        p = await resolve_val(auth.get('password'))
        if u or p:
            raw = u + ':' + p
            headers['Authorization'] = 'Basic ' + base64.b64encode(raw.encode()).decode()
    elif type_ == 'api_key':
        hn = auth.get('header') or 'X-API-Key'
        raw_value = auth.get('value')
        v = await resolve_val(raw_value if raw_value is not None else auth.get('apiKey'))
        if v:
            headers[hn] = v
    elif type_ == 'custom':
        if auth.get('headers'):
            for k, v in auth['headers'].items():
                if v is not None:
                    headers[k] = str(v)
    return {'headers': headers, 'type': type_}

${options.isolated ? pythonHttpMockPrelude(options.httpMocks || []) : ''}
${code}`;
  return wrapped;
}

/** The loopback bridge prelude exposing `__execute_tool` to the sandbox script. */
export function pythonBridgeCode(bridgeUrl: string): string {
          return `__bridge_url = '${bridgeUrl}'
import urllib.request
import json as _json

async def __execute_tool(tool_id, input):
    data = _json.dumps({'toolId': tool_id, 'input': input}).encode()
    req = urllib.request.Request(__bridge_url, data=data, headers={'Content-Type': 'application/json'}, method='POST')
    with urllib.request.urlopen(req) as resp:
        return _json.loads(resp.read().decode())
`;
}
