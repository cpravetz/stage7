import { Tool } from '../../types';
import { parseToolOutputJson } from '../../utils/schemaValidator';
import { schemaRecord } from '../ToolConfig';
import { extractJsonObject } from '../../adk/resilience';
import { httpRequest, llmCallTimeoutMs } from '@stage7/shared';
import logger from '../../utils/logger';

const BRAIN_URL = process.env.BRAIN_URL || 'http://brain:3100';
const HEALING_SYSTEM_PROMPT = `You are a senior engineer debugging a failed code execution. Given the error message, source code, and input that caused the failure, provide a corrected version of the code. Output ONLY a single JSON object with this exact shape: { "sourceCode": "corrected code string", "explanation": "brief explanation of the fix" }`;
export const MAX_HEALING_ATTEMPTS = 2;

export function generatedToolUsesProcessEnvironment(language: unknown, sourceCode: string): boolean {
  return language === 'javascript'
    ? /\bprocess\s*(?:\.\s*env\b|\[\s*['"`]env['"`]\s*\])/.test(sourceCode)
    : /\bos\s*\.\s*(?:environ\b|getenv\s*\()|\bgetenv\s*\(|\bfrom\s+os\s+import\s+[^;\n]*\b(?:environ|getenv)\b/.test(sourceCode);
}

export function toolFailureMessage(value: unknown, depth = 0): string | undefined {
  if (depth > 4) return undefined;
  const parsed = typeof value === 'string' ? parseToolOutputJson(value) : value;
  const payload = schemaRecord(parsed);
  if (!payload) return undefined;
  // An explicit `error` string indicates failure unless the payload also
  // declares `success: false` — in that case the tool is reporting a nested
  // callee's failure, not its own (the code process itself exited 0).
  if (typeof payload.error === 'string' && payload.error.trim() && payload.success !== false) {
    return payload.error.trim();
  }
  if (payload.isError === true || payload.status === 'failed') {
    return 'Tool returned an explicit failure result';
  }
  // Don't recurse when top-level already has explicit success/failure
  if ('success' in payload || 'isError' in payload || 'status' in payload) return undefined;
  for (const key of ['output', 'data', 'result']) {
    const message = toolFailureMessage(payload[key], depth + 1);
    if (message) return message;
  }
  return undefined;
}

/**
 * Recover the provider's HTTP status from a plugin's failure text (e.g.
 * `HTTP 401: Invalid Username`). Plugins report the status they saw, but as
 * prose; extracting it lets the classifier distinguish a credential rejection
 * (401) from a malformed request (4xx/404) from a documented rule (422)
 * instead of guessing from words alone.
 */
export function providerStatusFromMessage(message: string): number | undefined {
  const match = /\b(?:HTTP\s*)?([45]\d{2})\b/.exec(message);
  if (!match) return undefined;
  const status = Number(match[1]);
  return Number.isInteger(status) && status >= 400 && status < 600 ? status : undefined;
}

/**
 * The `{ success, error, durationMs, ...data }` envelope every native executor
 * result follows. A result without a `success` flag is a dispatch failure, not
 * a silent pass-through.
 */
export function normalizeNativeResult(
  result: unknown,
): { success: boolean; error?: string; durationMs?: number; data: Record<string, unknown> } {
  if (!result || typeof result !== 'object' || !('success' in result)) {
    return { success: false, data: {}, error: 'Native executor returned no success flag' };
  }
  const { success, error, durationMs, ...data } = result as Record<string, unknown>;
  if (success !== true) {
    return { success: false, data: {}, error: typeof error === 'string' ? error : 'Native executor failed' };
  }
  return {
    success: true,
    ...(durationMs !== undefined ? { durationMs: durationMs as number } : {}),
    data,
  };
}

export async function healCodeToolViaBrain(
  tool: Tool,
  input: Record<string, unknown>,
  errorMessage: string,
): Promise<{ success: boolean; fixedSourceCode?: string; error?: string }> {
  const manifest = tool.manifest as Record<string, unknown> | undefined;
  const sourceCode = (manifest?.sourceCode as string) || '';
  if (!sourceCode) {
    return { success: false, error: 'No sourceCode to heal' };
  }

  const userPrompt = `ERROR: ${errorMessage}\n\nINPUT: ${JSON.stringify(input, null, 2)}\n\nCODE:\n${sourceCode}\n\nProvide the corrected code.`;

  try {
    const response = await httpRequest(`${BRAIN_URL}/api/brain/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: userPrompt,
        systemPrompt: HEALING_SYSTEM_PROMPT,
        options: { temperature: 0.2, maxTokens: 4096 },
      }),
      // Code healing is an LLM completion; it needs the long ceiling.
      timeoutMs: llmCallTimeoutMs(),
    });

    if (!response.ok) {
      const text = await response.text();
      return { success: false, error: `Brain returned ${response.status}: ${text.slice(0, 200)}` };
    }

    const data = (await response.json()) as { content: string };
    const parsed = extractJsonObject(data.content);
    if (!parsed) {
      return { success: false, error: 'LLM response did not contain valid JSON' };
    }

    const fixedSourceCode = parsed.sourceCode as string;
    if (!fixedSourceCode || typeof fixedSourceCode !== 'string') {
      return { success: false, error: 'LLM response missing sourceCode' };
    }

    logger.info({ toolId: tool.id, healing: true }, 'Code tool healed by Brain');
    return { success: true, fixedSourceCode };
  } catch (err) {
    const healingError = err instanceof Error ? err.message : String(err);
    logger.error({ toolId: tool.id, error: healingError }, 'Code healing failed');
    return { success: false, error: healingError };
  }
}
