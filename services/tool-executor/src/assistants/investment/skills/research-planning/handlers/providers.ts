export async function getAnalystEstimates(params: any) {
  return { symbol: params.symbol || null, estimates: null, consensus: null, targetPrice: null, source: 'not-connected', notice: 'No analyst-data provider is connected; no estimates were returned.' };
}

export async function getEarningsCalendar(params: any) {
  return { calendar: [], source: 'not-connected', notice: 'No earnings-calendar provider is connected; no calendar events were returned.' };
}

export async function getEsgScores(params: any) {
  return { symbol: params.symbol || null, environmental: null, social: null, governance: null, overall: null, percentile: null, source: 'not-connected', notice: 'No ESG-data provider is connected; no scores were returned.' };
}

export async function monitorAlerts(params: any) {
  return { alerts: [], source: 'not-connected', notice: 'No alert provider is connected; no alerts were returned.' };
}
