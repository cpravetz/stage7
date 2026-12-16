export { providerTimeoutMs } from '../../../utils/providerFetch';

export function providerAttemptTimeoutMs(): number {
  const configured = Number(process.env.BRAIN_PROVIDER_ATTEMPT_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : 310000;
}

export async function withProviderTimeout<T>(operation: Promise<T>): Promise<T> {
  let timeout: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => reject(new Error(`Provider attempt timed out after ${providerAttemptTimeoutMs()}ms`)), providerAttemptTimeoutMs());
  });
  try {
    return await Promise.race([operation, deadline]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}
