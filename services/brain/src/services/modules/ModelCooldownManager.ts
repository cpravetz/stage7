import { ModelDefinition } from '../ModelRouter';

export const RATE_LIMIT_COOLDOWN_MS = 60_000;
export const HARD_ERROR_COOLDOWN_MS = 300_000;
export const MODEL_COOLDOWN_MAX_MS = Number(process.env.BRAIN_MODEL_COOLDOWN_MAX_MS) > 0
  ? Number(process.env.BRAIN_MODEL_COOLDOWN_MAX_MS)
  : 24 * 60 * 60 * 1000;
export const MODEL_COOLDOWN_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_MODEL_COOLDOWN_ENTRIES = 2000;

export interface ModelCooldownEntry {
  until: number;
  reason: string;
  baseCooldownMs: number;
  consecutiveFailures: number;
}

export function normalizeCooldownError(message: string): string {
  return message
    .toLowerCase()
    .replace(/[0-9a-f]{8,}/g, '<hex>')
    .replace(/\d+(?:\.\d+)?/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

export function nextModelCooldown(
  previous: Pick<ModelCooldownEntry, 'reason' | 'consecutiveFailures'> | undefined,
  reason: string,
  baseCooldownMs: number,
  maxCooldownMs: number,
): { cooldownMs: number; consecutiveFailures: number } {
  const sameError = previous !== undefined
    && normalizeCooldownError(previous.reason) === normalizeCooldownError(reason);
  const consecutiveFailures = sameError ? previous.consecutiveFailures + 1 : 1;
  const cooldownMs = Math.min(baseCooldownMs * 2 ** (consecutiveFailures - 1), maxCooldownMs);
  return { cooldownMs, consecutiveFailures };
}

export function modelRoutingKey(model: Pick<ModelDefinition, 'id' | 'provider'>): string {
  return `${model.provider}:${model.id}`;
}

export class ModelCooldownManager {
  private modelCooldowns: Map<string, ModelCooldownEntry> = new Map();

  isModelInCooldown(routingKey: string): boolean {
    const entry = this.modelCooldowns.get(routingKey);
    return entry !== undefined && Date.now() < entry.until;
  }

  clearModelCooldown(routingKey: string): void {
    this.modelCooldowns.delete(routingKey);
  }

  recordModelCooldown(routingKey: string, reason: string, baseCooldownMs: number): void {
    const now = Date.now();
    const previous = this.modelCooldowns.get(routingKey);
    if (previous && now < previous.until) return;
    this.pruneModelCooldowns(now);
    const { cooldownMs, consecutiveFailures } = nextModelCooldown(
      previous,
      reason,
      baseCooldownMs,
      MODEL_COOLDOWN_MAX_MS,
    );
    this.modelCooldowns.set(routingKey, {
      until: now + cooldownMs,
      reason,
      baseCooldownMs,
      consecutiveFailures,
    });
  }

  pruneModelCooldowns(now: number = Date.now()): void {
    for (const [key, entry] of this.modelCooldowns) {
      if (now >= entry.until + MODEL_COOLDOWN_RETENTION_MS) {
        this.modelCooldowns.delete(key);
      }
    }
    if (this.modelCooldowns.size <= MAX_MODEL_COOLDOWN_ENTRIES) return;
    const oldest = Array.from(this.modelCooldowns.entries())
      .sort((left, right) => left[1].until - right[1].until);
    for (const [key] of oldest.slice(0, this.modelCooldowns.size - MAX_MODEL_COOLDOWN_ENTRIES)) {
      this.modelCooldowns.delete(key);
    }
  }
}
