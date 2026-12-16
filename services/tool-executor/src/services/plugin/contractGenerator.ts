import { httpRequest, llmCallTimeoutMs } from '@stage7/shared';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { pluginTestContractSchema } from '../AcceptanceTestRunner';
import { extractFirstJsonObject, looksTruncated } from './jsonUtils';
import { missionScope } from './remediationQueries';
import { resolveRemediationQuery } from './remediationEngine';
import {
  MAX_PLUGIN_GENERATION_ATTEMPTS,
  MAX_TEST_CONTRACT_BYTES,
  TEST_CONTRACT_SYSTEM_PROMPT,
  remediationOptions,
} from './pluginTypes';

export interface AcceptanceContractInput {
  description: string;
  requirements: string[];
  context: Record<string, unknown>;
  brainUrl: string;
  missionId?: string;
  reportComplaint: (requestId: unknown, reason: string, missionId?: string) => Promise<void>;
}

export interface AcceptanceContractResult {
  testContract?: z.infer<typeof pluginTestContractSchema>;
  error?: string;
  requestId?: unknown;
}

export async function generateAcceptanceContract(input: AcceptanceContractInput): Promise<AcceptanceContractResult> {
  const { description, requirements, context, brainUrl, missionId } = input;
  const reportComplaint = input.reportComplaint;
  const contractRoutingSessionId = `contract-gen:${missionId || 'tool'}:${randomUUID()}`;
  const contractNonce = `contract-gen-${Date.now()}`;
  const scope = missionScope(context);
  const contractResponse = await httpRequest(`${brainUrl}/api/brain/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      prompt: `${scope}Create deterministic input/output tests for: ${description}\nRequirements: ${(requirements || []).join('; ')}\nRetry nonce: ${contractNonce}`,
      systemPrompt: TEST_CONTRACT_SYSTEM_PROMPT,
      options: remediationOptions({ attempt: 1, routingSessionId: contractRoutingSessionId, maxTokens: 4096, baseTemperature: 0.1 }),
      missionId,
    }),
    timeoutMs: llmCallTimeoutMs(),
  });
  if (!contractResponse.ok) {
    const text = await contractResponse.text();
    return { error: `Acceptance contract request failed with ${contractResponse.status}: ${text.slice(0, 200)}` };
  }
  let contractData: { content?: unknown; requestId?: unknown } = await contractResponse.json() as { content?: unknown; requestId?: unknown };
  let testContract: z.infer<typeof pluginTestContractSchema> | undefined;
  let contractRepairFeedback = '';
  for (let contractAttempt = 1; contractAttempt <= MAX_PLUGIN_GENERATION_ATTEMPTS; contractAttempt++) {
    if (typeof contractData.content !== 'string'
      || Buffer.byteLength(contractData.content, 'utf8') > MAX_TEST_CONTRACT_BYTES) {
      contractRepairFeedback = 'Acceptance contract is missing or exceeds the test contract size limit';
    } else {
      const rawContract = extractFirstJsonObject(contractData.content);
      if (rawContract === undefined) {
        contractRepairFeedback = looksTruncated(contractData.content)
          ? 'Acceptance contract was truncated before the JSON object completed (unbalanced braces or unterminated string). Return a complete, self-contained JSON object and nothing else; reduce the number or size of test cases if needed so it fits within the limit.'
          : 'Acceptance contract must be a single JSON object: response did not contain a JSON object';
      } else {
        const validation = pluginTestContractSchema.safeParse(rawContract);
        if (validation.success) {
          testContract = validation.data;
          break;
        }
        contractRepairFeedback = `Acceptance contract failed validation: ${validation.error.issues.map((issue) => `${issue.path.join('.') || 'contract'} ${issue.message}`).join('; ')}`;
      }
    }
    await reportComplaint(contractData.requestId, contractRepairFeedback, missionId);
    if (contractAttempt < MAX_PLUGIN_GENERATION_ATTEMPTS) {
      const retryNonce = `contract-retry-${contractAttempt}-${Date.now()}`;
      // Focused query about the contract defect only, not a full re-send.
      const retryPrompt = resolveRemediationQuery({
        kind: 'contract',
        description,
        requirements: requirements || [],
        reason: contractRepairFeedback,
      }).focusedQuery;
      const retryResponse = await httpRequest(`${brainUrl}/api/brain/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: `${scope}${retryPrompt}\nRetry nonce: ${retryNonce}`,
          systemPrompt: TEST_CONTRACT_SYSTEM_PROMPT,
          options: remediationOptions({ attempt: contractAttempt + 1, routingSessionId: contractRoutingSessionId, maxTokens: 4096, baseTemperature: 0.1 }),
          missionId,
        }),
        timeoutMs: llmCallTimeoutMs(),
      });
      if (!retryResponse.ok) {
        const text = await retryResponse.text();
        return { error: `Acceptance contract retry failed with ${retryResponse.status}: ${text.slice(0, 200)}` };
      }
      contractData = await retryResponse.json() as { content?: unknown; requestId?: unknown };
    }
  }
  if (!testContract) return { error: contractRepairFeedback };
  if (Buffer.byteLength(JSON.stringify(testContract), 'utf8') > MAX_TEST_CONTRACT_BYTES) {
    const error = `Acceptance contract exceeds the ${MAX_TEST_CONTRACT_BYTES}-byte limit`;
    await reportComplaint(contractData.requestId, error, missionId);
    return { error };
  }
  if (testContract.cases.length === 0) {
    const error = 'Acceptance contract contains no deterministic test cases; generated tools require at least one passing contract test';
    await reportComplaint(contractData.requestId, error, missionId);
    return { error };
  }
  return { testContract, requestId: contractData.requestId };
}
