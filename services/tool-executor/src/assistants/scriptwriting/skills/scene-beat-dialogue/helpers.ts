/**
 * Helpers for scene-beat-dialogue-copilot. They are pure functions over the
 * delegated/brain payloads and the generated scene list, serialized into the
 * sandbox preamble (see preamble.ts) so the handler body stays readable.
 */

export interface OutlineContext {
  topic: string;
  logline: string;
  place: string;
  cast: string[];
}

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

export function cleanDelegatedText(text: string): string | null {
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

export function withDeadline(promise: any, ms: number): Promise<any> {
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

export function scenesFromPayload(
  payload: any,
  extractJsonObject: (text: string) => any,
): any {
  if (!payload || typeof payload !== "object") return null;
  if (Array.isArray(payload.scenes) && payload.scenes.length > 0)
    return payload.scenes;
  const text = delegatedText(payload);
  if (!text) return null;
  const parsed = extractJsonObject(text);
  return parsed && Array.isArray(parsed.scenes) && parsed.scenes.length > 0
    ? parsed.scenes
    : null;
}

export function renderScreenplay(list: any[]): string {
  return list
    .map(function (scene: any) {
      const parts = [scene.slug || "", "", scene.action || "", ""];
      (scene.dialogue || []).forEach(function (d: any) {
        if (d.parenthetical) {
          parts.push(d.parenthetical);
          parts.push(d.line);
        } else {
          parts.push(d.character || "");
          parts.push(d.line);
        }
        parts.push("");
      });
      if (scene.transition) {
        parts.push(scene.transition);
        parts.push("");
      }
      return parts.join("\n");
    })
    .join("\n");
}

export function outlineText(list: any[], ctx: OutlineContext): string {
  const lines: string[] = [];
  lines.push("Topic: " + ctx.topic);
  if (ctx.logline) lines.push("Logline: " + ctx.logline);
  lines.push("Setting: " + ctx.place + "   Cast: " + ctx.cast.join(", "));
  lines.push("Scenes: " + list.length);
  lines.push("");
  list.forEach(function (scene: any) {
    lines.push(
      "SCENE " +
        scene.number +
        " - Act " +
        scene.act +
        " - " +
        String(scene.storyBeat || "").toUpperCase() +
        " - " +
        (scene.pacing || ""),
    );
    lines.push("  " + (scene.slug || ""));
    lines.push("  Purpose: " + (scene.purpose || ""));
    lines.push("  Beats:");
    (scene.beats || []).forEach(function (b: any, i: number) {
      lines.push("    " + (i + 1) + ". " + b);
    });
    lines.push("  Dialogue:");
    (scene.dialogue || []).forEach(function (d: any) {
      lines.push(
        "    " +
          (d.character || "") +
          (d.parenthetical ? " " + d.parenthetical : ""),
      );
      lines.push("      " + d.line);
    });
    lines.push("  " + (scene.transition || ""));
    lines.push("");
  });
  return lines.join("\n");
}

export function countSceneWords(scenes: any[]): number {
  return scenes.reduce(function (sum: number, s: any) {
    const words =
      (s.action || "").split(/\s+/).filter(Boolean).length +
      (s.dialogue || []).reduce(function (s2: number, d: any) {
        return s2 + (d.line || "").split(/\s+/).filter(Boolean).length;
      }, 0);
    return sum + words;
  }, 0);
}

export function buildActBreakdown(
  scenes: any[],
  estimatedPages: number,
): any[] {
  return [1, 2, 3]
    .map(function (act: number) {
      const inAct = scenes.filter(function (s: any) {
        return s.act === act;
      });
      return {
        act: act,
        sceneNumbers: inAct.map(function (s: any) {
          return s.number;
        }),
        sceneCount: inAct.length,
        pageShare:
          estimatedPages > 0
            ? Math.round(
                (inAct.reduce(function (sum: number, s: any) {
                  return sum + (s.action || "").length / 180;
                }, 0) /
                  estimatedPages) *
                  100,
              )
            : 0,
      };
    })
    .filter(function (a: any) {
      return a.sceneCount > 0;
    });
}

export function actBreakdownText(
  acts: any[],
  sceneCount: number,
  estimatedPages: number,
  estimatedRuntime: number,
): string {
  const lines: string[] = [];
  lines.push(
    "Act breakdown across " +
      sceneCount +
      " scenes (~" +
      estimatedPages +
      " pages, ~" +
      estimatedRuntime +
      " min runtime):",
  );
  lines.push("");
  acts.forEach(function (a: any) {
    lines.push(
      "Act " +
        a.act +
        ": scenes " +
        a.sceneNumbers.join(", ") +
        " (" +
        a.sceneCount +
        " scenes, " +
        a.pageShare +
        "% of pages)",
    );
  });
  return lines.join("\n");
}
