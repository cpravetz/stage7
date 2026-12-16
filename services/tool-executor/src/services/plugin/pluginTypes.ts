import { z } from 'zod';
export const TEST_CONTRACT_SYSTEM_PROMPT = `Create small, deterministic input/output tests for the requested tool capability. Do not write an implementation.
When a mission goal is provided, it defines the scope: the capability must be necessary for that goal and preserve its operation and medium. If it conflicts with the goal, return no cases.
Return the tests themselves, not instructions for creating tests. Return one JSON object:
{"description":"...","cases":[{"name":"...","input":{},"credentials":{},"expectedOutput":{},"httpMocks":[{"method":"POST","urlPattern":"https://api.example.test/path","expectedRequestBody":"...","responseStatus":200,"responseHeaders":{},"responseBody":{}}]}]}
Requirements:
- Provide 1-5 small, deterministic input/output examples that directly verify the stated capability.
- Each case's input and expectedOutput must be JSON objects. Credentials must be an object whose values are strings. Do not include real secrets or personal data.
- When a capability needs HTTP, include a local HTTP fixture for each expected request, with its method, URL pattern, optional exact request body, and fixed JSON-object response. Fixture URLs must match the URL the implementation will call; use the known provider hostname if the API has a fixed hostname, or a reserved .test hostname for configurable endpoints. Requests are intercepted in-process and unmatched requests are blocked, so no live request is made. Use * for variable path segments such as account IDs.
- When a request uses persistent configuration such as an API endpoint or account ID, include dummy string values in the case's credentials object keyed by logical credential key. Use an endpoint matching the HTTP fixture. Never include real credentials.
- Key credentials by the provider's own vocabulary, using the exact names the provider documents for them (for example a Twilio account SID and auth token, or an API key). Do not invent generic keys such as "endpoint" or "token" when the provider has specific configuration, and do not omit the provider's account identifier. The generated tool is required to read these exact keys.
- Expected outputs must be exact JSON values, not prose, descriptions, or wildcards.
- If the requested capability cannot be tested with deterministic inputs and outputs, return {"description":"...","cases":[]} so the tool is not deployed without a verifiable contract.
- Return no markdown fences or text outside the JSON object.`;

export const PLUGIN_SYSTEM_PROMPT = `You are a senior engineer generating production-ready plugins for an AI agent platform.

  The original mission goal, when provided, is authoritative. Generate only a capability
  necessary for that goal, preserving the requested operation and medium.

  PREFER PYTHON. Generate deterministic, side-effect-free tools in Python whenever the task
  fits the standard library. Only fall back to JavaScript when the task genuinely needs
  Node built-ins that Python lacks (byte-stream handling, streaming reads, or a specific
  Node-only API). State your language choice in the "language" field.

  Output ONLY a single JSON object with this exact shape:
  {
    "id": "string",
    "name": "string",
    "description": "string",
    "type": "code",
    "language": "python" | "javascript",
    "entrypoint": "main.py" | "index.js",
    "sourceCode": "string",
    "requirements": ["string"],
    "configSchema": { "type": "object", "properties": {} },
    "inputs": { "type": "object", "properties": {} },
    "outputs": { "type": "object", "properties": {} }
  }

  Rules:
  - sourceCode must be complete, runnable code for the specified language.
  - CodeExecutor runs sourceCode directly as a script; do not rely on module.exports or an
    external caller invoking a function. The script is the whole program.
  - Generated plugins cannot install dependencies. requirements must be an empty array.
    Stick to the language standard library: for Python that is json, os, sys, urllib,
    http, csv, re, statistics, datetime, math, base64, hashlib, and the rest of stdlib.
  - Read inputs from the global __tool_input object and print exactly ONE JSON result
    object. Nothing else may be written to stdout.
  - PYTHON: read inputs from __tool_input and print exactly one JSON result object with
    print(json.dumps(result)). Use urllib.request for HTTP. The independent contract
    fixtures will mock these calls during testing; no network access is available during
    tests, so unreachable endpoints must be handled without throwing.
  - JAVASCRIPT (fallback only): read inputs from the global __tool_input object and print
    exactly one JSON result object with console.log(JSON.stringify(result)). Use fetch for
    HTTP. Do not use top-level await, module.exports, or process.exit.
  - Do not print logs, warnings, explanations, or any other text alongside the JSON result.
  - Preserve any exact plugin ID, name, input schema, output schema, and behavior
    requested by the user prompt.
  - Implement the supplied independent acceptance contract exactly; it will be executed
    with network access and credentials disabled before deployment.
  - Implement HTTP authentication the way the provider documents it. Do not pass a
    provider credential somewhere the provider does not read it: for HTTP Basic
    authentication build the header from BOTH the username and password
    (base64 of "user:pass"), not one of them alone, and never send a token as a
    bare header value when the provider expects a scheme. A credential that is read
    but not actually used to authenticate is a defect even if the test fixture
    passes, so make the auth exactly match the real API.
  - Use the acceptance contract's OWN names for inputs and credentials. Read each
    credential with the exact key the contract's credentials object uses, and each
    input with the exact key its input object uses. Do not rename them, and do not
    read a value (such as an endpoint URL) from a different key than the contract
    supplies. If the contract provides an endpoint URL, build the request URL from
    that value; if it does not, use the provider's fixed, documented URL.
  - Include configSchema in every response; use {"type":"object","properties":{}} when no
    configuration is needed.
  - Never read configuration, credentials, or secrets from process.env, os.environ,
    os.getenv, or any other process environment API. Runtime environment variables are
    deployment settings and cannot be changed by a user at runtime.
  - Keep persistent tool configuration separate from per-execution inputs:
    configSchema is only for user-provided settings expected to remain consistent across
    runs, while inputs is for values supplied or changed for a particular execution.
    For example, a persistent account or service endpoint belongs in configSchema; a
    recipient, message, query, or other task-specific value belongs in inputs, even when
    the user supplies it. Do not put run-specific values in configSchema.
  - Declare persistent settings as properties in configSchema.properties, with accurate
    types and useful descriptions. Put every mandatory persistent setting in
    configSchema.required. Every required config property must also declare its
    credential source inline on the property: vaultSecretId for Vault-backed secrets,
    envVar for deployment-managed environment variables, or configKey for nested
    configuration paths. Read its resolved value using __getCredential in JavaScript
    or __get_credential in Python. This applies to non-secret settings as well, so
    missing values can be requested. Optional non-secret settings may be read from
    __skill_config["propertyName"] in JavaScript or __skill_config["property_name"] in
    Python.
  - Declare per-execution values in inputs and read them from __tool_input. For a
    per-execution secret, mark the input property with "x-stage7-secret": true,
    "format": "password", and "writeOnly": true; do not make it persistent configuration.
  - For a secret that is intentionally persistent across runs, declare its configSchema
    property and mark it with "sensitive": true and a vaultSecretId or envVar. Read
    mapped values with __getCredential("logicalKey") in JavaScript or
    __get_credential("logical_key") in Python. These values resolve from runtime
    configuration or are requested from the user if missing. Do not map per-execution
    secrets through inline credential source declarations on configSchema properties.
    When the capability request identifies an existing Vault secret by name, use that
    exact name as vaultSecretId for the corresponding property; do not substitute a
    guessed logical key or request the secret value.
  - Never put secrets in config defaults, source code, logs, outputs, or acceptance-test
    fixtures; acceptance tests must use dummy values and must not make live requests.
  - Do not silently convert provider failures into an "accepted": false style result.
    On an HTTP error, capture the response status and the provider's parsed JSON body
    (code and message) and include them in the JSON result so the caller can see the
    exact rejection (for example a trial-account unverified-recipient error). Raise
    only when no structured result can be produced; prefer a result object carrying
    the error text over an unhandled exception.
  - If the tool must return a secret value, mark that output property with
    "x-stage7-secret": true. ToolExecutor stores it in Vault and returns only a
    vault:// reference to the Agent; never include real secret values in acceptance tests.
  - Do NOT include markdown fences or explanation text outside the JSON.

  Declare only the provider and configuration actually needed for the requested capability.
  Never invent a provider, default account, sender, credential, or successful result.`;

export const PLUGIN_DEPLOY_DIR = process.env.PLUGIN_DEPLOY_DIR || '/tmp/stage7-plugins';
export const MAX_PLUGIN_SOURCE_BYTES = 128 * 1024;
export const MAX_TEST_CONTRACT_BYTES = 32 * 1024;
export const PLUGIN_TEST_TIMEOUT_MS = 10_000;
export const PLUGIN_SYNTAX_CHECK_TIMEOUT_MS = 10_000;
export const MAX_PLUGIN_GENERATION_ATTEMPTS = 4;
export const pluginValidationSchema = z.object({
  method: z.literal('isolated-contract-tests'),
  passed: z.literal(true),
  testCount: z.number().int().min(1).max(5),
  testNames: z.array(z.string().trim().min(1)).min(1).max(5),
  passedAt: z.string().datetime(),
}).strict();
export const generatedPluginSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/i, 'id must be a safe plugin identifier'),
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().min(1).max(1_000),
  type: z.literal('code'),
  language: z.enum(['javascript', 'python']),
  entrypoint: z.enum(['index.js', 'main.py']),
  sourceCode: z.string().min(1),
  requirements: z.array(z.string().trim().min(1)).max(0, 'Generated plugins cannot declare uninstalled dependencies'),
  configSchema: z.record(z.string(), z.unknown()),
  inputs: z.record(z.string(), z.unknown()),
  outputs: z.record(z.string(), z.unknown()),
}).strict().superRefine((plugin, context) => {
  if (Buffer.byteLength(plugin.sourceCode, 'utf8') > MAX_PLUGIN_SOURCE_BYTES) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['sourceCode'],
      message: `sourceCode must not exceed ${MAX_PLUGIN_SOURCE_BYTES} bytes`,
    });
  }
  const expectedEntrypoint = plugin.language === 'javascript' ? 'index.js' : 'main.py';
  if (plugin.entrypoint !== expectedEntrypoint) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['entrypoint'],
      message: `entrypoint must be ${expectedEntrypoint} for ${plugin.language}`,
    });
  }
  // Credential sources are now declared inline on each configSchema property
  // (vaultSecretId / envVar / configKey). Required config fields must declare a
  // credential source so missing values can be requested at runtime.
  const properties = (plugin.configSchema.properties as Record<string, Record<string, unknown>> | undefined) ?? {};
  const required = Array.isArray(plugin.configSchema.required) ? plugin.configSchema.required : [];
  for (const [field, propertySchema] of Object.entries(properties)) {
    if (!propertySchema || (propertySchema.required !== true && !required.includes(field))) continue;
    const property = propertySchema;
    const hasCredentialSource = property.vaultSecretId || property.envVar || property.configKey;
    if (!hasCredentialSource) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['configSchema', 'properties', field],
        message: `required config field "${field}" must declare a credential source (vaultSecretId, envVar, or configKey)`,
      });
    }
  }
  const environmentAccess = plugin.language === 'javascript'
    ? /\bprocess\s*(?:\.\s*env\b|\[\s*['"`]env['"`]\s*\])/.test(plugin.sourceCode)
    : /\bos\s*\.\s*(?:environ\b|getenv\s*\()|\bgetenv\s*\(|\bfrom\s+os\s+import\s+[^;\n]*\b(?:environ|getenv)\b/.test(plugin.sourceCode);
  if (environmentAccess) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['sourceCode'],
      message: 'generated plugins must use runtime configuration or credentials, not process environment variables',
    });
  }
});

export function safePluginId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(id);
}

export function expectedEntrypoint(language: unknown): 'index.js' | 'main.py' | undefined {
  if (language === 'javascript') return 'index.js';
  if (language === 'python') return 'main.py';
  return undefined;
}

export interface RemediationOptions {
  temperature: number;
  maxTokens: number;
  optimizeFor: 'accuracy' | 'balanced';
  routingSessionId: string;
}

export function remediationOptions(params: {
  attempt: number;
  routingSessionId: string;
  maxTokens: number;
  baseTemperature: number;
}): RemediationOptions {
  const { attempt, routingSessionId, maxTokens, baseTemperature } = params;
  const isFirst = attempt <= 1;
  return {
    // Vary temperature on retries so a near-deterministic weak model does not
    // reproduce the identical rejected output.
    temperature: isFirst ? baseTemperature : Math.min(0.7, Math.round((baseTemperature + 0.2) * 10) / 10),
    maxTokens,
    // First attempt uses normal routing; every remediation attempt is
    // accuracy-weighted and, via the shared routingSessionId, excludes the
    // model(s) that already failed.
    optimizeFor: isFirst ? 'balanced' : 'accuracy',
    routingSessionId,
  };
}

export const PLUGIN_JSON_SHAPE_JSON = JSON.stringify({
  id: 'string (lowercase, safe identifier)',
  name: 'string',
  description: 'string',
  type: 'code',
  language: 'javascript | python',
  entrypoint: 'index.js | main.py',
  sourceCode: 'complete runnable code reading __tool_input and printing one JSON result',
  requirements: [],
  configSchema: { type: 'object', properties: {} },
  inputs: { type: 'object', properties: {} },
  outputs: { type: 'object', properties: {} },
});

export const CONTRACT_JSON_SHAPE_JSON = JSON.stringify({
  description: 'string',
  cases: [
    {
      name: 'string',
      input: {},
      credentials: {},
      expectedOutput: {},
      httpMocks: [],
    },
  ],
});

