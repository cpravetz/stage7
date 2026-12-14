import { LLMProvider } from '../../providers/Provider';
import { CircuitBreaker } from '../../utils/circuitBreaker';

export class CircuitBreakerManager {
  private circuitBreakers: Map<string, CircuitBreaker> = new Map();
  private defaultThreshold: number;
  private defaultCooldown: number;

  constructor(providers: LLMProvider[], defaultThreshold: number, defaultCooldown: number) {
    this.defaultThreshold = defaultThreshold;
    this.defaultCooldown = defaultCooldown;
    for (const provider of providers) {
      this.getOrCreateBreaker(provider.id);
    }
  }

  getCircuitBreaker(providerId: string): CircuitBreaker | undefined {
    return this.circuitBreakers.get(providerId);
  }

  getOrCreateBreaker(providerId: string, threshold?: number, cooldown?: number): CircuitBreaker {
    let breaker = this.circuitBreakers.get(providerId);
    if (breaker === undefined) {
      breaker = new CircuitBreaker(
        threshold !== undefined ? threshold : this.defaultThreshold,
        cooldown !== undefined ? cooldown : this.defaultCooldown,
      );
      this.circuitBreakers.set(providerId, breaker);
    }
    return breaker;
  }

  recordSuccess(providerId: string): void {
    this.getCircuitBreaker(providerId)?.recordSuccess();
  }

  recordFailure(providerId: string): void {
    this.getCircuitBreaker(providerId)?.recordFailure();
  }

  resetAll(): void {
    for (const breaker of this.circuitBreakers.values()) {
      breaker.reset();
    }
  }

  getStats(): Array<{ provider: string; state: string; failures: number }> {
    const stats: Array<{ provider: string; state: string; failures: number }> = [];
    for (const [provider, breaker] of this.circuitBreakers) {
      stats.push({
        provider,
        state: breaker.getState(),
        failures: breaker.getFailureCount(),
      });
    }
    return stats;
  }

  trip(providerId: string): void {
    this.getOrCreateBreaker(providerId).trip();
  }
}
