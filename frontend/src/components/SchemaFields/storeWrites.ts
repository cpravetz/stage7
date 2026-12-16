/**
 * True when a run's write log shows at least one store write the server accepted.
 * The write log is the run's own honest record (`storeWrites[].ok`), so a run that
 * claimed success but wrote nothing leaves the cache — and the pickers — alone.
 */
export const sfRunLandedStoreWrites = (storeWrites: unknown): boolean =>
  Array.isArray(storeWrites) &&
  storeWrites.some((entry) => Boolean(entry && typeof entry === 'object' && (entry as { ok?: unknown }).ok === true));

/**
 * Parse a worker-pool tool-run response body and report whether the run landed
 * at least one accepted store write. The entity Overview panel receives the run
 * result as raw text in the MCP content envelope
 * (`{ content: [{ type: 'text', text: <json with storeWrites> }] }`), unlike
 * the Tools page which reads the tool-executor body directly. A body that does
 * not match the envelope — an error string, malformed JSON — reports false: no
 * write log means nothing to invalidate, so the pickers keep their cache.
 */
export const sfRunTextLandedStoreWrites = (body: string): boolean => {
  try {
    const parsed = JSON.parse(body) as { content?: Array<{ type?: string; text?: string }> };
    const text = parsed.content?.find((part) => part.type === 'text' && typeof part.text === 'string')?.text;
    if (!text) return false;
    const output = JSON.parse(text) as { storeWrites?: unknown };
    return sfRunLandedStoreWrites(output.storeWrites);
  } catch {
    return false;
  }
};
