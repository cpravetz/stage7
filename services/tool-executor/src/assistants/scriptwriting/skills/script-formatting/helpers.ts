/**
 * Pure helpers for script-formatting-submission-manager: screenplay element
 * detection/parsing, Fountain + standard rendering, format verification and
 * report building. Serialized into the sandbox preamble (see preamble.ts).
 */

export const FORMAT_WORDS_PER_PAGE = 180;
const FORMAT_CHARS_PER_LINE = 58;
export const FORMAT_LINES_PER_PAGE = 55;

export function isSlugLine(text: string): boolean {
  return Boolean(text.match(/^(INT|EXT|EST|INT\.?\/EXT|I\/E)[.\s]/i));
}

export function isTransitionLine(text: string): boolean {
  return (
    /(TO:|CUT TO:|BACK TO:)$/.test(text) ||
    /^(FADE (IN|OUT|TO)|CUT TO|DISSOLVE TO|SMASH CUT TO|MATCH CUT TO|WIPE TO|JUMP CUT TO)$/i.test(
      text,
    )
  );
}

export function isAllCapsLine(text: string): boolean {
  return text === text.toUpperCase() && /[A-Z]/.test(text);
}

export function isParentheticalLine(text: string): boolean {
  return /^\(.*\)$/.test(text) && text.length <= 70;
}

export function isCharacterCueLine(text: string): boolean {
  if (text.length > 45) return false;
  if (isTransitionLine(text)) return false;
  return isAllCapsLine(text) && /[A-Z]{2,}/.test(text) && !/[.!?]/.test(text);
}

export function stripExtensionTag(text: string): string {
  return text.replace(/\((?:V\.?O\.?|O\.?S\.?|C\.?O\.?)\)/gi, "").trim();
}

export function normalizedSlug(text: string, style: string): string {
  if (style === "master") return text.toUpperCase();
  // "smart" keeps the case the writer used but guarantees INT./EXT. and a time-of-day token.
  let out = text.replace(/^INT\.?\s*\/\s*EXT\.?/i, "INT./EXT.");
  if (
    !/\b(DAY|NIGHT|DAWN|DUSK|MORNING|EVENING|CONTINUOUS|LATER|MOMENTS LATER)\b/i.test(
      out,
    )
  ) {
    out = out + " - DAY";
  }
  return out;
}

/** Parses raw script text into screenplay elements (slug/action/dialogue/transition). */
export function parseScreenplayElements(
  script: string,
  sceneHeadingStyle: string,
): any[] {
  const lines = script.split(/\r?\n/);
  const elements: any[] = [];
  let i = 0;
  const nextNonEmpty = (from: number): string | null => {
    for (let k = from; k < lines.length; k++) {
      if (lines[k].trim()) return lines[k].trim();
    }
    return null;
  };

  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      i++;
      continue;
    }

    if (isSlugLine(trimmed)) {
      elements.push({
        type: "slug",
        text: normalizedSlug(trimmed, sceneHeadingStyle),
      });
      i++;
      continue;
    }
    if (isTransitionLine(trimmed)) {
      elements.push({ type: "transition", text: trimmed.toUpperCase() });
      i++;
      continue;
    }
    const lookAhead = nextNonEmpty(i + 1);
    if (
      isCharacterCueLine(trimmed) &&
      lookAhead &&
      !isAllCapsLine(lookAhead) &&
      !isSlugLine(lookAhead) &&
      !isTransitionLine(lookAhead)
    ) {
      const character = stripExtensionTag(trimmed).toUpperCase();
      let parenthetical: string | null = null;
      let cursor = i + 1;
      if (isParentheticalLine(lines[cursor] ? lines[cursor].trim() : "")) {
        parenthetical = lines[cursor].trim();
        cursor++;
      }
      const spoken: string[] = [];
      while (cursor < lines.length && lines[cursor].trim()) {
        const line = lines[cursor].trim();
        if (
          isSlugLine(line) ||
          isTransitionLine(line) ||
          isParentheticalLine(line)
        )
          break;
        spoken.push(line);
        cursor++;
      }
      elements.push({
        type: "dialogue",
        character,
        parenthetical,
        lines: spoken,
      });
      i = cursor;
      continue;
    }
    const actionRun: string[] = [];
    while (i < lines.length && lines[i].trim()) {
      const line = lines[i].trim();
      if (isSlugLine(line) || isTransitionLine(line)) break;
      if (
        isCharacterCueLine(line) &&
        isParentheticalLine(lines[i + 1] ? lines[i + 1].trim() : "")
      )
        break;
      actionRun.push(line);
      i++;
    }
    elements.push({ type: "action", text: actionRun.join(" ") });
  }
  return elements;
}

function pad(n: number): string {
  return " ".repeat(n);
}

function wrapLine(text: string, width: number, indent: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  let line = "";
  words.forEach(function (w) {
    if (!line.length) {
      line = indent + w;
      return;
    }
    if (line.length - indent + 1 + w.length <= width) {
      line += " " + w;
      return;
    }
    out.push(line);
    line = indent + w;
  });
  if (line.length) out.push(line);
  return out;
}

export function renderStandardLayout(elements: any[]): string[] {
  const out: string[] = [];
  elements.forEach(function (el: any, idx: number) {
    if (idx > 0) out.push("");
    if (el.type === "slug") {
      out.push(el.text.toUpperCase());
      return;
    }
    if (el.type === "action") {
      wrapLine(el.text, FORMAT_CHARS_PER_LINE, 0).forEach(function (l) {
        out.push(l);
      });
      return;
    }
    if (el.type === "transition") {
      out.push(pad(34) + el.text);
      return;
    }
    if (el.type === "dialogue") {
      out.push(pad(22) + el.character);
      if (el.parenthetical) out.push(pad(16) + el.parenthetical);
      el.lines.forEach(function (l: string) {
        wrapLine(l, 35, 10).forEach(function (x) {
          out.push(x);
        });
      });
      return;
    }
  });
  return out;
}

export function renderFountainLayout(elements: any[]): string[] {
  const out: string[] = [];
  let previous: any = null;
  elements.forEach(function (el: any) {
    if (el.type === "slug") {
      out.push(el.text.toUpperCase());
    } else if (el.type === "transition") {
      out.push("> " + el.text.replace(/:+$/, ":"));
    } else if (el.type === "dialogue") {
      if (previous && previous !== "action") out.push("");
      out.push(el.character);
      if (el.parenthetical) out.push(el.parenthetical);
      el.lines.forEach(function (l: string) {
        out.push(l);
      });
    } else if (el.type === "action") {
      if (previous && previous !== "action") out.push("");
      out.push(el.text);
    }
    previous = el.type === "dialogue" ? "dialogue" : el.type;
  });
  return out;
}
