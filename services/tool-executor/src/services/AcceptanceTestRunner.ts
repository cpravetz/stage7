import { z } from 'zod';
import { CodeExecutor } from '../executors/CodeExecutor';
import type { IsolatedHttpMock } from '../executors/CodeExecutor';

/**
 * The acceptance-test contract a tool declares to prove its behavior before it
 * is trusted. The same schema, runner, and isolation rules serve both sources
 * of tools: PluginGenerator validates LLM-generated plugins against their
 * contract before deployment, and folder-hosted code tools declare the same
 * contract in their manifest for the same runner to execute.
 */
export const pluginTestContractSchema = z.object({
  description: z.string().trim().min(1).max(1_000),
  cases: z.array(z.object({
    name: z.string().trim().min(1).max(120),
    input: z.record(z.string(), z.unknown()),
    credentials: z.record(z.string(), z.string()).optional(),
    expectedOutput: z.record(z.string(), z.unknown()),
    httpMocks: z.array(z.object({
      method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
      urlPattern: z.string().trim().min(1).max(512)
        .refine((value) => /^https?:\/\/[^\s]+$/i.test(value), 'must be an HTTP(S) URL pattern'),
      expectedRequestBody: z.union([z.string().max(16_384), z.record(z.string(), z.unknown())]).optional(),
      responseStatus: z.number().int().min(100).max(599),
      responseHeaders: z.record(z.string(), z.string()).optional(),
      responseBody: z.record(z.string(), z.unknown()),
    }).strict()).max(5).optional(),
  }).strict()).max(5),
}).strict();

export type PluginTestContract = z.infer<typeof pluginTestContractSchema>;

export type AcceptanceTestLanguage = 'javascript' | 'typescript' | 'python';

export interface AcceptanceTestRunOptions {
  language: AcceptanceTestLanguage;
  sourceCode: string;
  testContract: PluginTestContract;
  /**
   * Credential values the isolated runs receive. Isolated runs cannot reach the
   * credential provider, so callers supply dummy values derived from the
   * tool's configSchema (see deriveDummyCredentials); a case's own
   * `credentials` override them per run.
   */
  dummyCredentials?: Record<string, string>;
  timeoutMs?: number;
}

export interface AcceptanceTestRunResult {
  passed: boolean;
  failedCases: string[];
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function describeOutputMismatch(expected: unknown, actual: unknown, path = '$'): string {
  if (canonicalJson(expected) === canonicalJson(actual)) return '';
  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (expected.length !== actual.length) return `${path}: array length differs`;
    for (let index = 0; index < expected.length; index++) {
      const difference = describeOutputMismatch(expected[index], actual[index], `${path}[${index}]`);
      if (difference) return difference;
    }
  } else if (expected && actual && typeof expected === 'object' && typeof actual === 'object'
    && !Array.isArray(expected) && !Array.isArray(actual)) {
    const expectedRecord = expected as Record<string, unknown>;
    const actualRecord = actual as Record<string, unknown>;
    for (const key of Object.keys(expectedRecord).sort()) {
      const childPath = `${path}.${key.replace(/[^a-zA-Z0-9_-]/g, '?').slice(0, 80)}`;
      if (!(key in actualRecord)) return `${childPath}: missing field`;
      const difference = describeOutputMismatch(expectedRecord[key], actualRecord[key], childPath);
      if (difference) return difference;
    }
    if (Object.keys(actualRecord).some((key) => !(key in expectedRecord))) return `${path}: unexpected field`;
  }
  return `${path}: value or type differs`;
}

/**
 * Dummy values for every configSchema property that declares a credential
 * source (vaultSecretId / envVar / configKey). Isolated tests cannot receive
 * real credentials — the executor rejects them — so a tool that gates on its
 * credentials still proceeds to the mocked HTTP call and the contract can
 * validate behavior. Real secrets never appear in test fixtures.
 */
export function deriveDummyCredentials(configSchema: unknown): Record<string, string> {
  const properties = ((configSchema as { properties?: Record<string, Record<string, unknown>> } | undefined)?.properties) ?? {};
  return Object.fromEntries(
    Object.entries(properties)
      .filter(([, schema]) => schema && (schema.vaultSecretId || schema.envVar || schema.configKey))
      .map(([key]) => [key, `test-${key}`]),
  );
}

/**
 * Runs a tool's acceptance contract in the isolated sandbox: one bwrap-isolated
 * child process per case, HTTP fixtures intercepted in-process, output compared
 * as canonical JSON. This is the single acceptance path — PluginGenerator's
 * pre-deploy gate and folder-tool contract tests execute through it.
 */
export async function runAcceptanceTests(
  options: AcceptanceTestRunOptions,
  codeExecutor: CodeExecutor = new CodeExecutor(),
): Promise<AcceptanceTestRunResult> {
  const failedCases: string[] = [];
  const dummyCredentials = options.dummyCredentials ?? {};

  for (const testCase of options.testContract.cases) {
    const testCredentials = { ...dummyCredentials, ...testCase.credentials };
    const execution = await codeExecutor.execute({
      language: options.language,
      code: options.sourceCode,
      input: testCase.input,
      httpMocks: testCase.httpMocks as IsolatedHttpMock[] | undefined,
      timeoutMs: options.timeoutMs,
      isolated: true,
      testCredentials,
    }, testCredentials);
    if (!execution.success) {
      failedCases.push(`${testCase.name}: execution failed: ${(execution.error || 'unknown error').slice(0, 300)}`);
      continue;
    }
    let actualOutput: unknown;
    try {
      actualOutput = JSON.parse(execution.output || '');
    } catch (error) {
      failedCases.push(`${testCase.name}: output was not one JSON value: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (actualOutput === null || typeof actualOutput !== 'object' || Array.isArray(actualOutput)) {
      failedCases.push(`${testCase.name}: output must be a JSON object`);
      continue;
    }
    if (canonicalJson(actualOutput) !== canonicalJson(testCase.expectedOutput)) {
      failedCases.push(`${testCase.name}: output did not match the acceptance contract (${describeOutputMismatch(testCase.expectedOutput, actualOutput)})`);
    }
  }

  return { passed: failedCases.length === 0, failedCases };
}
