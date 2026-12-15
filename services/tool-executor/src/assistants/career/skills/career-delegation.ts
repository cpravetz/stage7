/**
 * Pure delegation helpers shared by the career skill handlers. Serialized into
 * the sandbox preamble (see career-delegation-preamble.ts) so handlers don't
 * re-declare them. Every helper references only its arguments.
 */

export function unwrapDelegated(res: any): any {
  if (!res || typeof res !== "object") return null;
  if (res.status === "failed") return null;
  if (res.success === false) return null;
  if (res.success === true) {
    const data = res.data;
    if (data && typeof data === "object") return data;
    return data != null ? { summary: data } : null;
  }
  if (res.status === "completed") {
    const out = res.output;
    if (out && typeof out === "object") {
      if (out.success === false) return null;
      return out.data && typeof out.data === "object" ? out.data : out;
    }
    if (typeof out === "string" && out.trim()) return { summary: out };
  }
  return null;
}

/**
 * Drops the reasoning trace a cached answer can carry: the leading
 * "Thinking Process:" block, and a trailing hallucination self-check. Returns null
 * when nothing displayable is left.
 */
export function cleanDelegatedText(text: any): string | null {
  if (!text) return null;
  let body = text;
  const thinkingIdx = body.indexOf("Thinking Process:");
  if (thinkingIdx >= 0) {
    const nextSection = body.indexOf("\n\n", thinkingIdx);
    if (nextSection < 0) return null;
    body = body.slice(nextSection + 2);
  }
  const selfCheckIdx = body.indexOf("Self-Check:");
  if (selfCheckIdx >= 0) body = body.slice(0, selfCheckIdx);
  const hallucinationIdx = body.indexOf("Hallucination");
  if (
    hallucinationIdx >= 0 &&
    /hallucinat/i.test(body.slice(hallucinationIdx))
  ) {
    body = body.slice(0, hallucinationIdx);
  }
  body = body.trim();
  return body ? body : null;
}

export function delegatedText(payload: any): string | null {
  if (!payload) return null;
  if (typeof payload === "string") return cleanDelegatedText(payload);
  if (typeof payload !== "object") return null;
  if (typeof payload.summary === "string" && payload.summary.trim())
    return cleanDelegatedText(payload.summary);
  if (typeof payload._raw === "string" && payload._raw.trim())
    return cleanDelegatedText(payload._raw);
  return null;
}

/** Caps how long a step is waited on without cancelling it. */
export function withDeadline(promise: any, ms: any): Promise<any> {
  return new Promise(function (resolve) {
    let done = false;
    const timer = setTimeout(function () {
      if (!done) {
        done = true;
        resolve(null);
      }
    }, ms);
    Promise.resolve(promise).then(
      function (v) {
        if (!done) {
          done = true;
          clearTimeout(timer);
          resolve(v);
        }
      },
      function () {
        if (!done) {
          done = true;
          clearTimeout(timer);
          resolve(null);
        }
      },
    );
  });
}

/**
 * Caps a whole async task at `ms` ms. Resolves with `{ timedOut }` or the task
 * result; the budget timer is always cleared on the normal path.
 */
export async function withBudget<T>(
  task: Promise<T>,
  ms: number,
): Promise<{ timedOut: true } | { timedOut: false; value: T }> {
  let budgetTimer: any = null;
  const budget = new Promise<{ timedOut: true }>(function (resolve) {
    budgetTimer = setTimeout(function () {
      resolve({ timedOut: true });
    }, ms);
  });
  const outcome = await Promise.race([
    task.then((value): { timedOut: false; value: T } => ({
      timedOut: false,
      value,
    })),
    budget,
  ]);
  clearTimeout(budgetTimer);
  return outcome;
}
