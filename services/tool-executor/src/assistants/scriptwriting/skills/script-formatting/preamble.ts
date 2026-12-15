import { serializePreamble } from "../../../../adk/code-skill-factory/preamble-serializer";
import {
  isSlugLine,
  isTransitionLine,
  isAllCapsLine,
  isParentheticalLine,
  isCharacterCueLine,
  stripExtensionTag,
  normalizedSlug,
  parseScreenplayElements,
  renderStandardLayout,
  renderFountainLayout,
} from "./helpers";
import {
  countScreenplayWords,
  estimateScreenplayPages,
  assembleFormattedBody,
  countScreenplayElements,
  buildFormatChecks,
  dispatchScriptSubmission,
  buildFormattingReport,
} from "./submission";

/** Preamble for the script formatting & submission manager skill. */
export const SCRIPT_FORMATTING_PREAMBLE = serializePreamble([
  isSlugLine,
  isTransitionLine,
  isAllCapsLine,
  isParentheticalLine,
  isCharacterCueLine,
  stripExtensionTag,
  normalizedSlug,
  parseScreenplayElements,
  renderStandardLayout,
  renderFountainLayout,
  countScreenplayWords,
  estimateScreenplayPages,
  assembleFormattedBody,
  countScreenplayElements,
  buildFormatChecks,
  dispatchScriptSubmission,
  buildFormattingReport,
]);
