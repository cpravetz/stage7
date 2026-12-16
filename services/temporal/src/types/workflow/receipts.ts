import {
  MissionArtifact,
  Task,
  extractReceiptBinding,
  type ActionReceiptLike,
} from '@stage7/shared';

export const NON_ACTION_RECEIPT_TOOL_IDS = new Set([
  '__list_tools',
  '__create_tool',
  '__delegate',
]);

export function isActionReceiptLike(value: unknown): value is ActionReceiptLike {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const receipt = value as Record<string, unknown>;
  return typeof receipt.toolId === 'string' && typeof receipt.outcome === 'string';
}

export function receiptChannelAlignsWithTask(receipt: ActionReceiptLike, plannedTask: Task): boolean {
  const binding = extractReceiptBinding(receipt);
  const op = (binding.operation || receipt.toolId || '').toLowerCase();
  const taskText = `${plannedTask.title}\n${plannedTask.description}`.toLowerCase();
  const taskEmail = /\bemail\b/.test(taskText);
  const taskSms = /\b(sms|text message|\btext\b)\b/.test(taskText);
  const receiptEmail = /email/.test(op) || /email/.test(receipt.toolId.toLowerCase());
  const receiptSms = /sms|twilio|text/.test(op) || /sms|twilio|text/.test(receipt.toolId.toLowerCase());
  if (taskEmail && !taskSms) return receiptEmail && !receiptSms;
  if (taskSms && !taskEmail) return receiptSms && !receiptEmail;
  return true; // non-comm or ambiguous: rely on explicit binding matching
}

export function receiptHasSpecificExternalBinding(receipt: ActionReceiptLike, plannedTask: Task): boolean {
  const binding = extractReceiptBinding(receipt);
  const hasRecipient = !!(binding.recipients && binding.recipients.length > 0);
  const hasMessage = !!(binding.subject || binding.body || binding.message);
  const hasProviderOrExecution = !!(binding.providerRequestId || binding.executionId);
  const op = (binding.operation || '').toLowerCase();
  const hasOperation = /(send|deliver|transmit|publish|post|submit|execute|email|sms|text|message)/.test(op);
  const taskText = `${plannedTask.title}\n${plannedTask.description}`.toLowerCase();
  const isCommunicationTask = /\b(email|sms|text message|text)\b/.test(taskText) || ['email','sms'].includes(op) || /email|sms|text/.test(receipt.toolId.toLowerCase());
  if (isCommunicationTask) {
    // Communication evidence must bind operation + destination/message + authoritative provider/execution signal.
    return hasOperation && hasRecipient && hasMessage && hasProviderOrExecution && receiptChannelAlignsWithTask(receipt, plannedTask);
  }
  return hasOperation && (hasRecipient || hasMessage || hasProviderOrExecution);
}

export function receiptsFromArtifact(artifact?: MissionArtifact): ActionReceiptLike[] {
  if (typeof artifact?.content !== 'string') return [];
  try {
    const parsed: unknown = JSON.parse(artifact.content);
    return Array.isArray(parsed) ? parsed.filter(isActionReceiptLike) : [];
  } catch {
    return [];
  }
}
