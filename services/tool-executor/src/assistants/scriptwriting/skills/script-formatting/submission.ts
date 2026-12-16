import { FORMAT_WORDS_PER_PAGE, FORMAT_LINES_PER_PAGE } from './helpers';

export function countScreenplayWords(elements: any[]): number {
  return elements.reduce(function (sum: number, el: any) {
    if (el.type === "action")
      return sum + el.text.split(/\s+/).filter(Boolean).length;
    if (el.type === "dialogue")
      return sum + el.lines.join(" ").split(/\s+/).filter(Boolean).length;
    return sum;
  }, 0);
}

export function estimateScreenplayPages(wordCount: number): number {
  return Math.max(
    1,
    Math.round((wordCount / FORMAT_WORDS_PER_PAGE) * 100) / 100,
  );
}

/** Joins output lines, inserting page markers for the `pdf` target format. */
export function assembleFormattedBody(
  outputLines: string[],
  targetFormat: string,
): string {
  if (targetFormat !== "pdf") return outputLines.join("\n");
  const withBreaks: string[] = [];
  outputLines.forEach(function (l) {
    withBreaks.push(l);
    if (withBreaks.length % FORMAT_LINES_PER_PAGE === 0) {
      withBreaks.push("");
      withBreaks.push(
        "[[PAGE " + withBreaks.length / FORMAT_LINES_PER_PAGE + "]]",
      );
      withBreaks.push("");
    }
  });
  return withBreaks.join("\n");
}

export function countScreenplayElements(elements: any[]): {
  slug: number;
  action: number;
  character: number;
  parenthetical: number;
  dialogue: number;
  transition: number;
} {
  const counts = {
    slug: 0,
    action: 0,
    character: 0,
    parenthetical: 0,
    dialogue: 0,
    transition: 0,
  };
  elements.forEach(function (el: any) {
    if (el.type === "slug") counts.slug++;
    else if (el.type === "action") counts.action++;
    else if (el.type === "transition") counts.transition++;
    else if (el.type === "dialogue") {
      counts.character++;
      counts.dialogue++;
      if (el.parenthetical) counts.parenthetical++;
    }
  });
  return counts;
}

export function buildFormatChecks(
  elements: any[],
  counts: Record<string, number>,
): any[] {
  const formatChecks: any[] = [];
  if (counts.slug === 0) {
    formatChecks.push({
      severity: "error",
      code: "no-slug",
      message:
        "No INT./EXT. scene headings were found, so the script has no scene boundaries in standard format.",
    });
  }
  if (counts.slug === 1 && counts.character > 0) {
    formatChecks.push({
      severity: "warn",
      code: "single-scene",
      message:
        "Only one scene heading was found. Confirm the rest of the script is a single scene and not missing its headings.",
    });
  }
  if (counts.character === 0 && counts.action > 0) {
    formatChecks.push({
      severity: "warn",
      code: "no-dialogue",
      message: "No dialogue was detected. Everything was treated as action.",
    });
  }
  elements.forEach(function (el: any) {
    if (el.type === "dialogue" && !el.lines.length) {
      formatChecks.push({
        severity: "warn",
        code: "empty-dialogue",
        message:
          'Character cue "' + el.character + '" has no dialogue after it.',
      });
    }
  });
  if (counts.slug > 0 && counts.character > 0) {
    formatChecks.push({
      severity: "ok",
      code: "elements-resolved",
      message:
        "Resolved " +
        counts.slug +
        " scene heading(s), " +
        counts.character +
        " character cue(s), " +
        counts.parenthetical +
        " parenthetical(s) and " +
        counts.transition +
        " transition(s).",
    });
  }
  return formatChecks;
}

/**
 * Decides and (only when configured, non-dry-run and confirmed) performs the
 * submission. Returns the honest status/message/response triple.
 */
export async function dispatchScriptSubmission(args: {
  submitTo: string[];
  endpoint: string;
  apiKey: string;
  dryRun: boolean;
  confirmed: boolean;
  artifact: Record<string, unknown>;
}): Promise<{ status: string; message: string; response: any }> {
  const { submitTo, endpoint, apiKey, dryRun, confirmed, artifact } = args;
  if (submitTo.length === 0) {
    return {
      status: "not-requested",
      message:
        "No submission platforms were selected; the formatted script was produced and staged locally only.",
      response: null,
    };
  }
  if (!endpoint) {
    return {
      status: "blocked-not-connected",
      message:
        "Platforms were selected but no submission endpoint is configured, so nothing was sent to " +
        submitTo.join(", ") +
        ". Set submissionEndpointUrl (in Skill configuration) to enable dispatch.",
      response: null,
    };
  }
  if (dryRun) {
    return {
      status: "dry-run",
      message:
        "Submission to " +
        submitTo.join(", ") +
        " was staged as a dry run against " +
        endpoint +
        ". No request was sent. Re-run with dryRun false and confirmation true to submit.",
      response: null,
    };
  }
  if (!confirmed) {
    return {
      status: "awaiting-confirmation",
      message:
        "Submission to " +
        submitTo.join(", ") +
        " requires explicit confirmation. Re-run with confirmation true to send.",
      response: null,
    };
  }
  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (apiKey) headers["X-API-Key"] = apiKey;
    const res = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(artifact),
    });
    const text = await res.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch (_) {
      data = { text };
    }
    return {
      status: res.ok ? "submitted" : "failed",
      message: res.ok
        ? "Submitted to " +
          submitTo.join(", ") +
          " and accepted with HTTP " +
          res.status +
          "."
        : "Endpoint " +
          endpoint +
          " rejected the submission with HTTP " +
          res.status +
          ". The formatted script remains available locally.",
      response: { status: res.status, data },
    };
  } catch (error: any) {
    return {
      status: "failed",
      message:
        "Submission to " +
        endpoint +
        " failed: " +
        (error && error.message ? error.message : String(error)) +
        ". The formatted script remains available locally.",
      response: { status: null, data: null },
    };
  }
}

export function buildFormattingReport(args: {
  format: string;
  targetFormat: string;
  pageSize: string;
  title: string;
  counts: Record<string, number>;
  wordCount: number;
  estimatedPages: number;
  formatChecks: any[];
  submitTo: string[];
  endpoint: string;
  submissionStatus: string;
  submissionMessage: string;
  submissionResponse: any;
  body: string;
}): string[] {
  const {
    format,
    targetFormat,
    pageSize,
    title,
    counts,
    wordCount,
    estimatedPages,
    formatChecks,
    submitTo,
    endpoint,
    submissionStatus,
    submissionMessage,
    submissionResponse,
    body,
  } = args;
  const reportLines: string[] = [];
  reportLines.push(
    "Input format: " +
      format +
      "   Target format: " +
      targetFormat +
      "   Page size: " +
      pageSize,
  );
  reportLines.push("Title: " + title);
  reportLines.push("");
  reportLines.push("ELEMENTS RESOLVED");
  reportLines.push("  Scene headings : " + counts.slug);
  reportLines.push("  Action blocks  : " + counts.action);
  reportLines.push("  Character cues : " + counts.character);
  reportLines.push("  Parentheticals : " + counts.parenthetical);
  reportLines.push("  Dialogue lines : " + counts.dialogue);
  reportLines.push("  Transitions    : " + counts.transition);
  reportLines.push(
    "  Words          : " + wordCount + "   Estimated pages: " + estimatedPages,
  );
  reportLines.push("");
  reportLines.push("FORMAT CHECKS");
  if (formatChecks.length === 0) {
    reportLines.push("  No issues raised.");
  } else {
    formatChecks.forEach(function (c) {
      reportLines.push("  [" + c.severity.toUpperCase() + "] " + c.message);
    });
  }
  reportLines.push("");
  reportLines.push("SUBMISSION");
  reportLines.push(
    "  Platforms requested: " +
      (submitTo.length ? submitTo.join(", ") : "none"),
  );
  reportLines.push("  Endpoint: " + (endpoint || "not configured"));
  reportLines.push("  Status: " + submissionStatus);
  reportLines.push("  " + submissionMessage);
  if (submissionResponse) {
    reportLines.push("  Response: HTTP " + submissionResponse.status);
  }
  reportLines.push("");
  reportLines.push("FORMATTED SCRIPT (" + targetFormat.toUpperCase() + ")");
  reportLines.push("-------------------------------------");
  reportLines.push(body);
  return reportLines;
}
