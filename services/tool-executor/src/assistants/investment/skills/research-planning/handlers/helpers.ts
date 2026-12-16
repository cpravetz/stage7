export function finiteNumber(value: any): number | null {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function fmtMoney(v: any): string {
  return v == null ? 'N/A' : '$' + Number(v).toFixed(2);
}

export function fmtPct(v: any): string {
  return v == null ? 'N/A' : (v * 100).toFixed(1) + '%';
}

export function fmtNum(v: any, d?: any): string {
  return v == null ? 'N/A' : Number(v).toFixed(d || 2);
}
