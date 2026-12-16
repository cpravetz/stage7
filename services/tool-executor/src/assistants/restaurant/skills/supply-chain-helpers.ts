export const SAFETY_BOUNDARY = "food safety / allergen protocol";
export const NL = "\n";

export function buildFailResponse(status: string, message: string, title: string) {
  return {
    success: false,
    status,
    error: message,
    data: null,
    present: [{ id: 'notice', title, kind: 'text', body: message + NL + NL + SAFETY_BOUNDARY }],
  };
}

export function buildPresentNotice(title: string, body: string) {
  return {
    success: false,
    status: 'not-connected',
    connected: false,
    data: null,
    error: null,
    present: [{ id: 'notice', title, kind: 'text', body: body + NL + NL + SAFETY_BOUNDARY }],
  };
}

export function resolveUpstreamEnvelope(input: any) {
  let envelope = input && input.upstreamData;
  if (!envelope || typeof envelope !== 'object') return null;
  if (typeof envelope.output === 'string') {
    try { envelope = JSON.parse(envelope.output); } catch { return null; }
  }
  return envelope && typeof envelope === 'object' ? envelope : null;
}

export function extractInputData(input: any, upstreamData: any) {
  const items = Array.isArray(input.items) && input.items.length ? input.items : (Array.isArray(upstreamData.items) ? upstreamData.items : []);
  const reorderPoints = input.reorderPoints || upstreamData.reorderPoints || {};
  const safetyStock = input.safetyStock || upstreamData.safetyStock || {};
  const leadTimes = input.leadTimes || upstreamData.leadTimes || {};
  const unitCosts = input.unitCosts || upstreamData.unitCosts || {};
  return { items, reorderPoints, safetyStock, leadTimes, unitCosts };
}

export function computeReorders(items: any[], reorderPoints: any, safetyStock: any, leadTimes: any, unitCosts: any) {
  return items.map(item => {
    const name = typeof item === 'string' ? item : (item.name || '');
    const currentQty = typeof item === 'object' ? (item.quantity || 0) : 0;
    const rop = Number(reorderPoints[name] || 20);
    const ss = Number(safetyStock[name] || 5);
    const lt = Number(leadTimes[name] || 2);
    const cost = Number(unitCosts[name] || 0);
    const leadTimeDemand = Math.ceil(rop * lt);
    const orderQty = currentQty < rop ? Math.max(ss, leadTimeDemand - currentQty) : 0;
    return { name, currentQty, reorderPoint: rop, safetyStock: ss, leadTime: lt, leadTimeDemand, orderQty, unitCost: cost, totalCost: Math.round(orderQty * cost * 100) / 100, needsReorder: currentQty < rop };
  });
}

export function computeSummary(reorders: any[]) {
  const totalOrderQty = reorders.reduce((s, r) => s + r.orderQty, 0);
  const totalCost = reorders.reduce((s, r) => s + r.totalCost, 0);
  return { items: reorders.length, totalOrderQty, totalCost };
}

export function buildReport(reorders: any[], summary: any, dryRun: boolean, confirmBeforeSend: boolean) {
  const lines = [];
  lines.push('Inventory reorder analysis:');
  lines.push('');
  if (reorders.length > 0) {
    lines.push('Per-item reorder analysis:');
    reorders.forEach(function (r) {
      lines.push('  ' + r.name + ': on-hand=' + r.currentQty + ', reorder-point=' + r.reorderPoint + ', safety-stock=' + r.safetyStock + ', lead-time=' + r.leadTime + 'd, lead-time-demand=' + r.leadTimeDemand + ', order=' + r.orderQty + ' (unit cost ' + r.unitCost + ', total ' + r.totalCost + '), needs-reorder=' + r.needsReorder);
    });
  } else {
    lines.push('No inventory items were supplied.');
  }
  lines.push('');
  lines.push('Summary: items=' + reorders.length + ', total order qty=' + summary.totalOrderQty + ', total cost=' + Math.round(summary.totalCost * 100) / 100);
  lines.push('');
  if (dryRun) {
    lines.push('Mode: dry-run — no live reorder was placed.');
  } else if (confirmBeforeSend) {
    lines.push('A live reorder was requested but explicit confirmation was not received. No order was placed.');
  }
  lines.push('');
  lines.push(SAFETY_BOUNDARY);
  return lines;
}

export function buildResultData(reorders: any[], summary: any) {
  return { reorders, summary };
}

export function storeReorderRequest(ctx: any, reorders: any[], summary: any, upstream: any) {
  if (reorders.length > 0) {
    const requests = ctx.store.load('reorder_requests', []);
    const list = Array.isArray(requests) ? requests : [];
    list.unshift({
      id: 'reorder_' + Date.now(),
      createdAt: new Date().toISOString(),
      source: upstream ? 'event' : 'manual',
      reorders: reorders,
      summary: summary,
    });
    ctx.store.save('reorder_requests', list.slice(0, 30));
  }
}

export function buildSuccessResponse(data: any, lines: string[]) {
  return { success: true, data, present: [{ id: 'report', title: 'Supply Chain Analysis', kind: 'text', body: lines.join(NL) }] };
}