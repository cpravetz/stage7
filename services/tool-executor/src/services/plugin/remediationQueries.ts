import { PLUGIN_JSON_SHAPE_JSON } from './pluginTypes';

export function missionScope(context: Record<string, unknown> | undefined): string {
  const goal = typeof context?.missionGoal === 'string' ? context.missionGoal.trim() : '';
  const task = typeof context?.taskObjective === 'string' ? context.taskObjective.trim() : '';
  if (!goal) return '';
  return `Original mission goal (authoritative scope): ${goal}\n${task ? `Assigned task: ${task}\n` : ''}The capability must directly support the goal. Do not substitute another operation or medium.\n\n`;
}
export function truncatedExcerpt(content: string | undefined, max = 4000): string {
  const trimmed = (content || '').slice(0, max);
  return trimmed ? `\n\nYour previous response (truncated to ${max} chars):\n${trimmed}` : '';
}
export function buildPluginTruncatedCompletionQuery(previousContent: string): string {
  const prefix = previousContent.slice(0, 8000);
  return `Your previous response was cut off before the JSON object closed. Continue it from exactly where it stopped.\n\nPrefix produced so far:\n${prefix}\n\nOutput ONLY the remainder of the JSON so that prefix + your output together form one complete, valid JSON object. Do not repeat the prefix and do not add prose or markdown fences.`;
}

// Not-JSON / prose-only / unparseable: focused envelope query. Keeps the
// capability + contract (needed to regenerate) but drops requirements + context.
export function buildPluginContentRepairQuery(params: {
  description: string;
  testContract: unknown;
  reason: string;
  previousContent?: string;
}): string {
  const { description, testContract, reason, previousContent } = params;
  return `Your previous response could not be used as the plugin JSON object.\nReason: ${reason}${truncatedExcerpt(previousContent)}\n\nGenerate the plugin again for this capability:\n${description}\n\nIndependent acceptance contract to implement exactly:\n${JSON.stringify(testContract)}\n\nReturn ONLY one JSON object with exactly this shape and nothing else (no prose, no markdown fences):\n${PLUGIN_JSON_SHAPE_JSON}`;
}

// Schema-invalid: name the offending fields, no need to restate the capability
// when the previous object was structurally close; include it as a fallback.
export function buildPluginSchemaRepairQuery(params: {
  reason: string;
  description?: string;
  testContract?: unknown;
  previousContent?: string;
}): string {
  const { reason, description, testContract, previousContent } = params;
  const regen = description
    ? `\n\nCapability: ${description}\nAcceptance contract to implement exactly:\n${JSON.stringify(testContract)}`
    : '';
  return `Your previous plugin JSON failed validation.\nReason: ${reason}${truncatedExcerpt(previousContent)}${regen}\n\nReturn ONLY one JSON object with exactly this shape and nothing else (no prose, no markdown fences):\n${PLUGIN_JSON_SHAPE_JSON}`;
}

// Registry conflict: narrow defect — keep the code, only change the id.
export function buildPluginRegistryRepairQuery(id: string): string {
  return `The plugin id '${id}' is already registered. Return the same plugin JSON you just produced but with a new, unique, lowercase id (keep every other field identical).\n\nReturn ONLY one JSON object with exactly this shape and nothing else (no prose, no markdown fences):\n${PLUGIN_JSON_SHAPE_JSON}`;
}

// Test failure: fix only the code against the specific failing cases.
export function buildPluginTestFailureRepairQuery(params: {
  description: string;
  testContract: unknown;
  sourceCode: string;
  failedCases: string[];
}): string {
  const { description, testContract, sourceCode, failedCases } = params;
  return `Your tool's code failed its isolated acceptance tests. Fix ONLY the code so the cases below pass; do not change the acceptance contract.\n\nCapability: ${description}\nAcceptance contract:\n${JSON.stringify(testContract)}\n\nFailing cases:\n${failedCases.map((c) => `- ${c}`).join('\n')}\n\nCurrent sourceCode:\n${sourceCode}\n\nWhen a case reports a credential or output mismatch, do not weaken or mock the real provider call. Align the implementation with the contract: read credentials through __get_credential using the configSchema logical keys the contract supplies, call the real provider endpoint the fixture stands in for, and return exactly the JSON keys and values the case expects. Never make the tool report success without performing the provider request.\n\nReturn ONLY one JSON object with exactly this shape and nothing else (no prose, no markdown fences):\n${PLUGIN_JSON_SHAPE_JSON}`;
}

// Acceptance-contract defect: focused query about the contract only.
export function buildContractRepairQuery(params: {
  description: string;
  requirements: string[];
  reason: string;
  previousContent?: string;
}): string {
  const { description, requirements, reason } = params;
  const readableReason = reason
    .replace(/\bcases\.(\d+)/g, (_match, index: string) => `test case ${Number(index) + 1}`)
    .replace(/\bhttpMocks\.(\d+)/g, (_match, index: string) => `HTTP fixture ${Number(index) + 1}`)
    .replace(/Invalid input: expected record, received \w+/gi, 'must be a JSON object')
    .replace(/Invalid input: expected string, received \w+/gi, 'must be a string');
  return `Create deterministic tests for: ${description}${requirements.length ? `\nRequirements: ${requirements.join('; ')}` : ''}\nCorrect these problems: ${readableReason}\nReturn the test data itself as one JSON object, not a plan or instructions.`;
}

