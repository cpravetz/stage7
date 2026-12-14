export function sanitizeActionReceipts(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  const sanitized: Record<string, unknown>[] = [];
  for (const receipt of value) {
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) continue;
    const r = receipt as Record<string, unknown>;
    if (typeof r.toolId !== 'string' || !r.toolId.trim()) continue;
    if (typeof r.isError !== 'boolean') continue;
    if (typeof r.content !== 'string') continue;
    if (r.actionKey !== undefined && (typeof r.actionKey !== 'string' || !/^[a-f0-9]{64}$/i.test(r.actionKey))) continue;
    if (r.fallbackForToolId !== undefined && (typeof r.fallbackForToolId !== 'string' || !r.fallbackForToolId.trim())) continue;
    if (r.resolvedToolId !== undefined && (typeof r.resolvedToolId !== 'string' || !r.resolvedToolId.trim())) continue;
    if (r.executionId !== undefined && (typeof r.executionId !== 'string' || !r.executionId.trim())) continue;
    if (r.operation !== undefined && (typeof r.operation !== 'string' || !r.operation.trim())) continue;
    if (r.providerRequestId !== undefined && (typeof r.providerRequestId !== 'string' || !r.providerRequestId.trim())) continue;
    if (r.outcomeKnown !== undefined && typeof r.outcomeKnown !== 'boolean') continue;
    if (r.reconciliation !== undefined && (typeof r.reconciliation !== 'object' || !r.reconciliation || Array.isArray(r.reconciliation))) continue;
    if (r.binding !== undefined && (typeof r.binding !== 'object' || !r.binding || Array.isArray(r.binding))) continue;
    if (r.classified !== undefined && (typeof r.classified !== 'object' || !r.classified || Array.isArray(r.classified))) continue;
    if (r.outcome !== undefined && !['success', 'failure', 'denied', 'question_asked', 'permission_required'].includes(String(r.outcome))) continue;
    sanitized.push(r);
  }
  return sanitized;
}

export type SanitizeActionReceiptsFn = typeof sanitizeActionReceipts;
