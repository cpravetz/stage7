import { logger, httpRequest, llmCallTimeoutMs } from '@stage7/shared';
import { PluginGenerationRequest, PluginGenerationResult, Tool } from '../../types';
import { randomUUID } from 'node:crypto';
import { ToolRegistry } from '../ToolRegistry';
import { ToolDiscovery } from '../ToolDiscovery';
import { CredentialProvider } from '../CredentialProvider';
import { CodeExecutor } from '../../executors/CodeExecutor';
import { runAcceptanceTests, deriveDummyCredentials } from '../AcceptanceTestRunner';
import { extractFirstJsonObject } from './jsonUtils';
import {
  generatedPluginSchema,
  MAX_PLUGIN_SOURCE_BYTES,
  MAX_PLUGIN_GENERATION_ATTEMPTS,
  PLUGIN_SYSTEM_PROMPT,
  remediationOptions,
  PLUGIN_TEST_TIMEOUT_MS,
} from './pluginTypes';
import { generateContractTestedTool } from './pluginGenerator';
import { generateAcceptanceContract } from './contractGenerator';
import { reportBrainComplaint } from './reportBrainComplaint';
import { resolveRemediationQuery } from './remediationEngine';
import { deploy, listDeployed, loadDeployed } from './pluginDeployer';
import { credentialSecretHint } from './vaultHints';

export class PluginGeneratorFacade {
  private credentialProvider = CredentialProvider;
  private readonly codeExecutor = new CodeExecutor();
  private registry: ToolRegistry | null = null;
  private discovery: ToolDiscovery;

  constructor() {
    this.discovery = new ToolDiscovery();
  }

  setRegistry(registry: ToolRegistry): void {
    this.registry = registry;
  }

  async generate(request: PluginGenerationRequest): Promise<PluginGenerationResult> {
    logger.info({ description: request.description }, 'Plugin generation started');

    try {
      const discovered = await this.discovery.discoverAndRegister(request.description, {
        register: (tool: Tool) => {
          if (this.registry) {
            // registerOrReplace: a re-discovered tool may already be present
            // (e.g. restored from the ToolStore on boot), which must not throw.
            this.registry.registerOrReplace(tool);
          }
        },
      });

      if (discovered) {
        if (discovered.manifest?.requiresInstallation !== true) {
          logger.info({ toolId: discovered.id, source: (discovered.manifest as Record<string, unknown>)?.source }, 'External tool discovered, skipping generation');
          return { success: true, tool: discovered };
        }
        this.registry?.unregister(discovered.id);
        logger.info(
          { toolId: discovered.id, source: (discovered.manifest as Record<string, unknown>)?.source },
          'Discovered package requires installation and cannot satisfy the capability; generating an executable tool instead',
        );
      }

      const brainUrl = process.env.BRAIN_URL || 'http://brain:3100';
      const missionId = typeof request.context?.missionId === 'string'
        ? request.context.missionId
        : undefined;
      const contractResult = await generateAcceptanceContract({
        description: request.description,
        requirements: request.requirements || [],
        context: request.context || {},
        brainUrl,
        missionId,
        reportComplaint: reportBrainComplaint,
      });
      if (!contractResult.testContract) {
        return { success: false, error: contractResult.error || 'Acceptance contract generation failed' };
      }
      const testContract = contractResult.testContract;
      const secretHint = credentialSecretHint(
        Array.isArray(request.context?.vaultSecretNames)
          ? request.context.vaultSecretNames.filter((name): name is string => typeof name === 'string')
          : [],
      );
      const pluginCapabilityRequest = {
        capability: typeof request.capability === 'string' ? request.capability : undefined,
        description: request.description,
        requirements: request.requirements || [],
        ...(missionId ? { missionId } : {}),
        ...(typeof request.context?.missionGoal === 'string' ? { missionGoal: request.context.missionGoal } : {}),
      };
      const repairRejectedPlugin = async (reason: string): Promise<PluginGenerationResult> => {
        const repaired = await generateContractTestedTool({
          description: request.description,
          requirements: request.requirements || [],
          context: request.context || {},
          capability: request.capability,
          testContract,
          brainUrl,
          missionId,
          repairFeedback: reason,
          maxAttempts: 1,
          secretHint,
          capabilityRequest: pluginCapabilityRequest,
          reportComplaint: reportBrainComplaint,
          registry: this.registry,
          codeExecutor: this.codeExecutor,
        });
        return repaired.success
          ? repaired
          : { success: false, error: `${reason}; bounded repair failed: ${repaired.error || 'unknown error'}` };
      };

      const userPromptNonce = `plugin-user-${Date.now()}`;
      const userPrompt = `Generate an executable plugin for this capability:\n${request.description}\nRequirements: ${(request.requirements || []).join(', ')}\nContext: ${JSON.stringify(request.context || {})}\n${secretHint}\nIndependent acceptance contract to implement exactly:\n${JSON.stringify(testContract)}\nRetry nonce: ${userPromptNonce}`;
      const pluginRoutingSessionId = `plugin-user:${missionId || 'tool'}:${randomUUID()}`;

      const response = await httpRequest(`${brainUrl}/api/brain/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: userPrompt,
          systemPrompt: PLUGIN_SYSTEM_PROMPT,
          options: remediationOptions({ attempt: 1, routingSessionId: pluginRoutingSessionId, maxTokens: 8192, baseTemperature: 0.2 }),
          missionId,
        }),
        timeoutMs: llmCallTimeoutMs(),
      });

      if (!response.ok) {
        const text = await response.text();
        logger.error({ status: response.status, body: text.slice(0, 200) }, 'Plugin generation LLM call failed');
        return { success: false, error: `LLM returned ${response.status}: ${text.slice(0, 200)}` };
      }

      let data: { content?: unknown; requestId?: unknown } = await response.json() as { content?: unknown; requestId?: unknown };
      if (typeof data.content !== 'string' || Buffer.byteLength(data.content, 'utf8') > MAX_PLUGIN_SOURCE_BYTES * 2) {
        const error = 'LLM plugin response content is missing or exceeds the response size limit';
        await reportBrainComplaint(data.requestId, error, missionId);
        return await repairRejectedPlugin(error);
      }
      let rawPlugin: unknown;
      for (let pluginAttempt = 1; pluginAttempt <= MAX_PLUGIN_GENERATION_ATTEMPTS; pluginAttempt++) {
        const pluginContent = typeof data.content === 'string' ? data.content : '';
        rawPlugin = extractFirstJsonObject(pluginContent);
        if (rawPlugin !== undefined) break;
        if (pluginAttempt < MAX_PLUGIN_GENERATION_ATTEMPTS) {
          // Focused query for the specific defect (truncated prefix to complete,
          // or a JSON-envelope fix), not a full prompt re-send.
          const retryPrompt = resolveRemediationQuery({
            kind: 'truncated',
            description: request.description,
            testContract,
            reason: 'response was not a JSON object (prose or markdown fences only)',
            previousContent: pluginContent,
          }).focusedQuery;
          const pluginRetryNonce = `plugin-retry-${pluginAttempt}-${Date.now()}`;
          const retryResponse = await httpRequest(`${brainUrl}/api/brain/complete`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              prompt: `${retryPrompt}\nRetry nonce: ${pluginRetryNonce}`,
              systemPrompt: PLUGIN_SYSTEM_PROMPT,
              options: remediationOptions({ attempt: pluginAttempt + 1, routingSessionId: pluginRoutingSessionId, maxTokens: 8192, baseTemperature: 0.2 }),
              missionId,
            }),
            timeoutMs: llmCallTimeoutMs(),
          });
          if (retryResponse.ok) {
            data = await retryResponse.json() as { content?: unknown; requestId?: unknown };
          } else {
            break;
          }
        }
      }
      if (rawPlugin === undefined) {
        const reason = 'LLM plugin response must be a single JSON object: response did not contain a JSON object';
        await reportBrainComplaint(data.requestId, reason, missionId);
        return await repairRejectedPlugin(reason);
      }
      const validation = generatedPluginSchema.safeParse(rawPlugin);
      if (!validation.success) {
        const reason = `Generated plugin failed validation: ${validation.error.issues.map((issue) => `${issue.path.join('.') || 'plugin'} ${issue.message}`).join('; ')}`;
        await reportBrainComplaint(data.requestId, reason, missionId);
        return await repairRejectedPlugin(reason);
      }
      const parsed = validation.data;
      if (this.registry?.get(parsed.id)) {
        const reason = `Generated plugin id '${parsed.id}' is already registered`;
        await reportBrainComplaint(data.requestId, reason, missionId);
        return await repairRejectedPlugin(reason);
      }
      const tool: Tool = {
        id: parsed.id,
        name: parsed.name,
        description: parsed.description,
        type: 'code',
        manifest: {
          language: parsed.language || 'javascript',
          entrypoint: parsed.entrypoint || 'index.js',
          sourceCode: parsed.sourceCode,
          requirements: parsed.requirements || [],
          configSchema: parsed.configSchema || { type: 'object', properties: {} },
          inputs: parsed.inputs || {},
          outputs: parsed.outputs || {},
          testContract,
          ...(pluginCapabilityRequest ? { capabilityRequest: pluginCapabilityRequest } : {}),
        },
        inputSchema: parsed.inputs || { type: 'object', properties: {} },
        configSchema: parsed.configSchema || { type: 'object', properties: {} },
        outputSchema: parsed.outputs || {},
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const dummyCredentials = deriveDummyCredentials(parsed.configSchema || tool.configSchema);
      const acceptance = await runAcceptanceTests({
        language: parsed.language,
        sourceCode: parsed.sourceCode,
        testContract,
        dummyCredentials,
        timeoutMs: PLUGIN_TEST_TIMEOUT_MS,
      }, this.codeExecutor);
      if (!acceptance.passed) {
        const reason = `Generated plugin failed isolated acceptance tests: ${acceptance.failedCases.join('; ')}`;
        logger.error({ toolId: tool.id, toolName: tool.name, sourceCode: parsed.sourceCode.slice(0, 2_000), testContract, failedCases: acceptance.failedCases }, 'Plugin generation failed isolated acceptance tests');
        await reportBrainComplaint(data.requestId, reason, missionId);
        return await repairRejectedPlugin(reason);
      }
      tool.manifest.validation = {
        method: 'isolated-contract-tests',
        passed: true,
        testCount: testContract.cases.length,
        testNames: testContract.cases.map((testCase) => testCase.name),
        passedAt: new Date().toISOString(),
      };

      logger.info({ toolId: tool.id, toolName: tool.name }, 'Plugin generation completed');
      return { success: true, tool };
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      logger.error({ error: errorMessage }, 'Plugin generation failed');
      return { success: false, error: errorMessage };
    }
  }

  async deploy(tool: Tool): Promise<{ success: boolean; deployPath?: string; error?: string }> {
    return deploy(tool, this.registry);
  }

  static listDeployed(): Array<{ id: string; name: string; deployPath: string; language: string }> {
    return listDeployed();
  }

  static loadDeployed(id: string): Tool | undefined {
    return loadDeployed(id);
  }
}
