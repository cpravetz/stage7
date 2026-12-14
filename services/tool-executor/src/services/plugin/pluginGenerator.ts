import { logger, httpRequest, llmCallTimeoutMs } from '@stage7/shared';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { PluginGenerationResult, Tool } from '../../types';
import { CodeExecutor } from '../../executors/CodeExecutor';
import { ToolRegistry } from '../ToolRegistry';
import { pluginTestContractSchema, runAcceptanceTests, deriveDummyCredentials } from '../AcceptanceTestRunner';
import {
  MAX_PLUGIN_SOURCE_BYTES,
  MAX_PLUGIN_GENERATION_ATTEMPTS,
  PLUGIN_SYSTEM_PROMPT,
  generatedPluginSchema,
  PLUGIN_TEST_TIMEOUT_MS,
  remediationOptions,
} from './pluginTypes';
import { extractFirstJsonObject } from './jsonUtils';
import { missionScope, buildPluginContentRepairQuery } from './remediationQueries';
import { resolveRemediationQuery } from './remediationEngine';

export async function generateContractTestedTool(options: {
  description: string;
  requirements: string[];
  context: Record<string, unknown>;
  testContract: z.infer<typeof pluginTestContractSchema>;
  brainUrl: string;
  missionId?: string;
  repairFeedback?: string;
  maxAttempts?: number;
  secretHint?: string;
  capabilityRequest?: Record<string, unknown>;
  /** The capability phrase the agent asked for, used to record what the tool was created for. */
  capability?: string;
  reportComplaint: (requestId: unknown, reason: string, missionId?: string) => Promise<void>;
  registry?: ToolRegistry | null;
  codeExecutor?: CodeExecutor;
}): Promise<PluginGenerationResult> {
    const {
      description,
      requirements,
      context,
      testContract,
      brainUrl,
      missionId,
      secretHint = '',
      capability,
      reportComplaint,
      registry,
      codeExecutor = new CodeExecutor(),
    } = options;
    const capabilityRequest = options.capabilityRequest ?? {
      ...(typeof capability === 'string' ? { capability } : {}),
      description,
      requirements,
      ...(missionId ? { missionId } : {}),
      ...(typeof context.missionGoal === 'string' ? { missionGoal: context.missionGoal } : {}),
    };
    const basePrompt = `Generate an executable plugin for this capability:\n${description}\nRequirements: ${requirements.join(', ')}\nContext: ${JSON.stringify(context)}\n${secretHint}\nIndependent acceptance contract to implement exactly:\n${JSON.stringify(testContract)}`;
    const maxAttempts = options.maxAttempts || MAX_PLUGIN_GENERATION_ATTEMPTS;
    // Stable per-generation routing session: every attempt below shares it so
    // the Brain excludes models that already failed and rotates to a new one.
    const routingSessionId = `plugin-gen:${missionId || 'tool'}:${randomUUID()}`;
    // Focused remediation query for the *next* attempt. null = use the full
    // first-attempt prompt. Each defect class builds its own minimal query.
    let focusedQuery: string | null = options.repairFeedback
      ? buildPluginContentRepairQuery({ description, testContract, reason: options.repairFeedback })
      : null;
    let lastReason = options.repairFeedback || 'Generated plugin failed validation after bounded repair attempts';

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const nonce = `plugin-gen-${attempt}-${Date.now()}`;
      const prompt = `${missionScope(context)}${focusedQuery ?? basePrompt}\nRetry nonce: ${nonce}`;
      const response = await httpRequest(`${brainUrl}/api/brain/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt,
          systemPrompt: PLUGIN_SYSTEM_PROMPT,
          options: remediationOptions({ attempt, routingSessionId, maxTokens: 8192, baseTemperature: 0.2 }),
          missionId,
        }),
        // Plugin generation is an LLM completion; it needs the long ceiling.
        timeoutMs: llmCallTimeoutMs(),
      });

      if (!response.ok) {
        const text = await response.text();
        logger.error({ status: response.status, body: text.slice(0, 200) }, 'Plugin generation LLM call failed');
        return { success: false, error: `LLM returned ${response.status}: ${text.slice(0, 200)}` };
      }

      const data = await response.json() as { content?: unknown; requestId?: unknown };
      let rawPlugin: unknown;
      let validationError: string | undefined;
      if (typeof data.content !== 'string' || Buffer.byteLength(data.content, 'utf8') > MAX_PLUGIN_SOURCE_BYTES * 2) {
        validationError = 'LLM plugin response content is missing or exceeds the response size limit';
      } else {
        // Models frequently wrap the JSON in prose or markdown fences. Pull the
        // first balanced top-level object out of the content before parsing so
        // a single JSON object survives conversational wrappers.
        rawPlugin = extractFirstJsonObject(data.content);
        if (rawPlugin === undefined) {
          // Some models answer in prose or markdown fences, or truncate. Fix the
          // specific defect with a focused query instead of re-sending the whole
          // generation prompt.
          if (attempt < maxAttempts) {
            focusedQuery = resolveRemediationQuery({
              kind: 'truncated',
              description,
              testContract,
              reason: 'response was not a JSON object (prose or markdown fences only)',
              previousContent: typeof data.content === 'string' ? data.content : undefined,
            }).focusedQuery;
            lastReason = 'LLM plugin response did not contain a single JSON object';
            continue;
          }
          validationError = 'LLM plugin response did not contain a single JSON object';
        }
      }

      const validation = validationError
        ? undefined
        : generatedPluginSchema.safeParse(rawPlugin);
      if (validation && !validation.success) {
        validationError = `Generated plugin failed validation: ${validation.error.issues.map((issue) => `${issue.path.join('.') || 'plugin'} ${issue.message}`).join('; ')}`;
      }
      if (validationError || !validation?.success) {
        const reason = validationError || 'Generated plugin response could not be validated';
        await reportComplaint(data.requestId, reason, missionId);
        lastReason = reason;
        // Focused query naming the exact validation failure; no full re-send.
        focusedQuery = resolveRemediationQuery({
          kind: 'schema',
          reason,
          description,
          testContract,
          previousContent: typeof data.content === 'string' ? data.content : undefined,
        }).focusedQuery;
        continue;
      }

      const parsed = validation.data;
      if (registry?.get(parsed.id)) {
        const reason = `Generated plugin id '${parsed.id}' is already registered`;
        await reportComplaint(data.requestId, reason, missionId);
        lastReason = reason;
        // Narrow defect: only the id must change.
        focusedQuery = resolveRemediationQuery({ kind: 'registry', id: parsed.id }).focusedQuery;
        continue;
      }

      const tool: Tool = {
        id: parsed.id,
        name: parsed.name,
        description: parsed.description,
        type: 'code',
        manifest: {
          language: parsed.language,
          entrypoint: parsed.entrypoint,
          sourceCode: parsed.sourceCode,
          requirements: parsed.requirements,
          configSchema: parsed.configSchema,
          inputs: parsed.inputs,
          outputs: parsed.outputs,
          testContract,
        },
        inputSchema: parsed.inputs,
        configSchema: parsed.configSchema,
        outputSchema: parsed.outputs,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      // Credential sources are now declared inline on each configSchema property
      // (vaultSecretId / envVar / configKey). Collect the logical keys so the
      // isolated test harness can supply dummy values.
      const dummyCredentials = deriveDummyCredentials(parsed.configSchema);
      const acceptance = await runAcceptanceTests({
        language: parsed.language,
        sourceCode: parsed.sourceCode,
        testContract,
        dummyCredentials,
        timeoutMs: PLUGIN_TEST_TIMEOUT_MS,
      }, codeExecutor);
      if (!acceptance.passed) {
        const reason = `Generated plugin failed isolated acceptance tests: ${acceptance.failedCases.join('; ')}`;
        await reportComplaint(data.requestId, reason, missionId);
        lastReason = reason;
        // Focused query: current source + only the failing cases to fix.
        focusedQuery = resolveRemediationQuery({
          kind: 'testFailure',
          description,
          testContract,
          sourceCode: parsed.sourceCode,
          failedCases: acceptance.failedCases,
        }).focusedQuery;
        continue;
      }

      tool.manifest.validation = {
        method: 'isolated-contract-tests',
        passed: true,
        testCount: testContract.cases.length,
        testNames: testContract.cases.map((testCase) => testCase.name),
        passedAt: new Date().toISOString(),
      };
      logger.info({ toolId: tool.id, toolName: tool.name, attempt }, 'Plugin generation completed');
      return { success: true, tool };
    }

    return { success: false, error: lastReason };
  }
