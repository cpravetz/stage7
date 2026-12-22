export const EMBED_PROTOCOL = '1' as const;
export const EMBED_TARGETS = ['actorId', 'engagementId', 'artifactId', 'anchorId', 'proposalId', 'checkpointId', 'threadId'] as const;
export type EmbedTarget = Partial<Record<(typeof EMBED_TARGETS)[number], string>>;
export type EmbedPlace = 'watch' | 'situation' | 'needs-you' | 'record';
export type EmbedScope = { place?: EmbedPlace; targets?: EmbedTarget; allowScope?: boolean; allowTheme?: boolean };
export const EMBED_THEME_KEYS = ['background', 'surface', 'text', 'muted', 'accent', 'attention', 'collision', 'success', 'fontFamily', 'density', 'logo'] as const;
export type EmbedTheme = Partial<Record<'background' | 'surface' | 'text' | 'muted' | 'accent' | 'attention' | 'collision' | 'success', string> & { fontFamily?: string; density?: 'comfortable' | 'compact'; logo?: string }>;
export const EMBED_TYPES = ['haux:ready', 'haux:resize', 'haux:navigate', 'haux:attention', 'haux:handoff', 'haux:set-target', 'haux:set-scope', 'haux:set-theme'] as const;

function record(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }
export function validOrigin(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  return /^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(value) || /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(value);
}
export function safeTargets(value: unknown): EmbedTarget | null {
  if (!record(value)) return null;
  const out: EmbedTarget = {};
  for (const [key, item] of Object.entries(value)) {
    if (!(EMBED_TARGETS as readonly string[]).includes(key) || typeof item !== 'string' || item.length === 0 || item.length > 256) return null;
    out[key as keyof EmbedTarget] = item;
  }
  return out;
}
export function targetAllowed(scope: EmbedScope | undefined, target: EmbedTarget): boolean {
  if (!scope?.targets || Object.keys(scope.targets).length === 0) return Object.keys(target).length === 0;
  return Object.entries(target).every(([key, value]) => scope.targets?.[key as keyof EmbedTarget] === value);
}
export function placeAllowed(scope: EmbedScope | undefined, place: EmbedPlace): boolean {
  return scope?.place === undefined || scope.place === place;
}
export function parseEmbedMessage(value: unknown): { type: (typeof EMBED_TYPES)[number]; version: '1'; payload?: unknown } | null {
  if (!record(value) || value.version !== EMBED_PROTOCOL || typeof value.type !== 'string' || !(EMBED_TYPES as readonly string[]).includes(value.type)) return null;
  const type = value.type as (typeof EMBED_TYPES)[number];
  if (type === 'haux:set-target' && (!record(value.payload) || !safeTargets(value.payload))) return null;
  if (type === 'haux:set-scope' && (!record(value.payload) || !safeTargets(value.payload.targets ?? {}) || value.payload.place !== undefined && !['watch', 'situation', 'needs-you', 'record'].includes(String(value.payload.place)))) return null;
  if (type === 'haux:set-theme' && !record(value.payload)) return null;
  return { type, version: '1', ...(value.payload !== undefined ? { payload: value.payload } : {}) };
}

const COLOR_KEYS = ['background', 'surface', 'text', 'muted', 'accent', 'attention', 'collision', 'success'] as const;
const HEX = /^#[0-9a-f]{6}$/i;
function rgb(value: string): number[] { return [1, 3, 5].map((i) => parseInt(value.slice(i, i + 2), 16) / 255).map((n) => n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4); }
function luminance(value: string): number { return rgb(value).reduce((sum, n, i) => sum + n * [.2126, .7152, .0722][i]!, 0); }
export function contrast(a: string, b: string): number { const x = luminance(a), y = luminance(b); return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); }
export function validateEmbedTheme(value: unknown): { ok: true; theme: EmbedTheme } | { ok: false; detail: string } {
  if (!record(value)) return { ok: false, detail: 'theme must be an object' };
  const theme: EmbedTheme = {};
  for (const [key, item] of Object.entries(value)) {
    if (!(EMBED_THEME_KEYS as readonly string[]).includes(key)) return { ok: false, detail: `locked semantic token: ${key}` };
    if ((COLOR_KEYS as readonly string[]).includes(key)) {
      if (typeof item !== 'string' || !HEX.test(item)) return { ok: false, detail: `${key} must be a six-digit hex color` };
      theme[key as (typeof COLOR_KEYS)[number]] = item;
    } else if (key === 'density') {
      if (item !== 'comfortable' && item !== 'compact') return { ok: false, detail: 'density must be comfortable or compact' };
      theme.density = item;
    } else if (key === 'fontFamily') {
      if (typeof item !== 'string' || !/^[A-Za-z0-9 ,'"-]{1,100}$/.test(item)) return { ok: false, detail: 'invalid font family' };
      theme.fontFamily = item;
    } else if (key === 'logo') {
      if (typeof item !== 'string' || !/^https:\/\/[^ ]+$/.test(item)) return { ok: false, detail: 'logo must be an HTTPS URL' };
      theme.logo = item;
    }
  }
  const colors = { background: '#faf9f6', surface: '#ffffff', text: '#0f172a', muted: '#475569', accent: '#2459d3', attention: '#92400e', collision: '#9f2442', success: '#126b59', ...theme };
  for (const [a, b, bar] of [['text', 'surface', 4.5], ['text', 'background', 4.5], ['muted', 'surface', 4.5], ['accent', 'surface', 3], ['attention', 'surface', 3], ['collision', 'surface', 3], ['success', 'surface', 3]] as const) {
    if (contrast(colors[a], colors[b]) < bar) return { ok: false, detail: `${a}/${b} does not meet WCAG AA (${bar}:1)` };
  }
  for (const [a, b] of [['attention', 'collision'], ['attention', 'success'], ['collision', 'success']] as const) {
    if (value[a] !== undefined && value[b] !== undefined && contrast(colors[a], colors[b]) < 1.5) return { ok: false, detail: `${a} and ${b} are indistinguishable` };
  }
  return { ok: true, theme };
}
