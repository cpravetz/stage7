import {
  unwrapDelegated,
  cleanDelegatedText,
  delegatedText,
  withDeadline,
  scenesFromPayload,
  renderScreenplay,
  outlineText,
  countSceneWords,
  buildActBreakdown,
  actBreakdownText,
} from "./helpers";

function serFn(fn: Function): string {
  const src = String(fn).trim();
  if (/^(async\s+)?function\b/.test(src)) return src;
  return "const " + fn.name + " = " + src + ";";
}

/**
 * Serialized once per createDeclarativeCodeSkill call; the helpers are pure and
 * reference only their arguments (plus extractJsonObject, which the factory
 * injects into the sandbox).
 */
export const SCENE_BEAT_PREAMBLE = [
  serFn(unwrapDelegated),
  serFn(cleanDelegatedText),
  serFn(delegatedText),
  serFn(withDeadline),
  serFn(scenesFromPayload),
  serFn(renderScreenplay),
  serFn(outlineText),
  serFn(countSceneWords),
  serFn(buildActBreakdown),
  serFn(actBreakdownText),
].join("\n");
