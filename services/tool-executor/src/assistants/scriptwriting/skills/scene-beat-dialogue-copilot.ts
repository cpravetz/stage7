import { SchemaRecord } from '../../../types';
import { createDeclarativeCodeSkill, SchemaProps } from '../../../adk/code-skill-factory';
import { extractJsonObject } from '../../../adk/resilience';

const SCENE_BEAT_DIALOGUE_INPUT = {
  type: 'object',
  properties: {
    topic: SchemaProps.text({ title: 'Topic', description: 'Scene topic or premise', order: 1, hint: 'The premise the scenes must dramatize' }),
    logline: SchemaProps.text({ title: 'Logline', description: 'One-sentence story summary used to steer every scene', order: 2, hint: 'Optional but sharpens the through-line across all scenes' }),
    // Reference array (OD-24 D1): options come from the shared per-script cast store
    // (characters/<scriptId>, written by this skill on save). The character name is
    // both the submitted value and the label, so dialogue cues match what was picked.
    characters: SchemaProps.referenceArray('scriptwriting-characters', {
      title: 'Characters',
      description: 'Character names that appear in the generated scenes',
      order: 3,
      hint: 'Pick from the cast saved for this script, or type names for a new one',
      'x-referenceValueField': 'name',
      // OD-25 D6: the picker narrows options to the cast of the script this form
      // is for — the sibling field whose value filters the reference source.
      'x-referenceFilterField': 'scriptId',
    }),
    scriptId: SchemaProps.text({ title: 'Script ID', description: 'Identifier of the script this cast belongs to', order: 4, default: 'default', hint: 'Characters persist under the shared per-script store (characters/<scriptId>) that every scriptwriting skill for this script reads' }),
    setting: SchemaProps.text({ title: 'Setting', description: 'Primary location used in the scene headings', order: 5, hint: 'e.g. the loading dock, the archive basement' }),
    sceneCount: SchemaProps.number({ title: 'Scene Count', description: 'Number of scenes to outline, from 1 to 20', order: 6, minimum: 1, maximum: 20, hint: 'Defaults to a proportion of the target runtime' }),
    format: SchemaProps.select(['script', 'film', 'video', 'podcast', 'presentation'], { title: 'Format', description: 'Deliverable format', order: 7, default: 'script', hint: 'Drives the screenplay slug convention' }),
    genre: SchemaProps.text({ title: 'Genre', description: 'Genre (e.g. drama, comedy, thriller, documentary)', order: 8, hint: 'Genre shapes pacing and cast defaults' }),
    audience: SchemaProps.text({ title: 'Audience', description: 'Intended audience', order: 9, hint: 'Recorded on the outline for submission review' }),
    targetDuration: SchemaProps.number({ title: 'Target Runtime', description: 'Target runtime in minutes', order: 10, minimum: 1, default: 5, hint: 'Used to derive scene count and page budget when sceneCount is not set' }),
    save: SchemaProps.boolean({ title: 'Save', description: 'Persist the generated scene outline', order: 11, default: true, hint: 'Writes to ASSISTANT_HOME/scene-beat-dialogue.json and the shared characters/<scriptId> cast store when true' }),
  },
  required: ['topic'],
};

const SCENE_BEAT_DIALOGUE_OUTPUT = {
  type: 'object',
  properties: {
    success: { type: 'boolean', description: 'Whether the scene outline was generated' },
    data: { type: 'object', description: 'Scene outline payload' },
        present: {
      type: 'array',
      description: 'Pre-formatted, user-facing text blocks. This is how a skill controls its own layout without the renderer needing any knowledge of the skill.',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Stable identifier for the block' },
          title: { type: 'string', description: 'Optional heading shown above the block' },
          kind: { type: 'string', description: "How to interpret the body. Defaults to 'text'." },
          body: { type: 'string', description: 'Pre-formatted plain text, rendered verbatim with line breaks preserved' },
        },
        required: ['id', 'body'],
      },
    },
  error: { type: 'string', description: 'Validation or execution error message' },
  },
  required: ['success', 'present'],
};

export const SCENE_BEAT_DIALOGUE_COPILOT = createDeclarativeCodeSkill({
  id: 'scriptwriting-scene-beat-dialogue-copilot',
  name: 'Scene, Beat & Dialogue Copilot',
  description: 'Generates a distinct scene-by-scene outline with story-function beats, screenplay slug lines, action and character dialogue, plus a formatted screenplay and act/page breakdown. Each scene advances a different story beat rather than repeating one template.',
  persistenceEnvVar: 'ASSISTANT_HOME',
  inputSchema: SCENE_BEAT_DIALOGUE_INPUT,
  outputSchema: SCENE_BEAT_DIALOGUE_OUTPUT,
  triggers: [
    { kind: 'user', phrase_examples: ['Generate a scene', 'Write dialogue for', 'Outline beats for'] },
  ],
  domainKnowledge: 'Screenwriting craft, scene structure, dialogue writing, beat sheets',
  isSkill: true,
  manifest: {
    lowerOrderTools: ['scriptwriting-scene-beat-generator'],
    actionLabel: 'Generate scene & beat outline',
  },
  handler: async function handler(input, ctx) {
    const topic = String(input.topic || 'Untitled scene').trim();
    const format = String(input.format || 'script');
    const genre = String(input.genre || 'drama').toLowerCase();
    const audience = String(input.audience || 'general');
    const targetDuration = Number(input.targetDuration || 5);
    const logline = String(input.logline || '').trim();
    const setting = String(input.setting || '').trim();
    const save = input.save !== false;
    // The shared per-script cast store's key (OD-24 D2): every scriptwriting skill
    // for this script reads the same characters/<scriptId> roster.
    const scriptId = String(input.scriptId || 'default').trim() || 'default';

    const requestedScenes = Number(input.sceneCount || 0);
    const sceneCount = requestedScenes > 0
      ? Math.max(1, Math.min(20, Math.floor(requestedScenes)))
      : Math.max(3, Math.min(8, Math.round(targetDuration)));

    let cast = Array.isArray(input.characters) ? input.characters.filter(Boolean).map(function (c: any) { return String(c).trim().toUpperCase(); }) : [];
    // Provenance (OD-25 D6): whether the cast came from the user. The genre
    // fallback below exists to steer generation, never to seed a roster — a
    // model-less save persists only names the user actually typed.
    const castFromInput = cast.length > 0;
    if (!cast.length) {
      cast = genre === 'comedy' ? ['PROTAGONIST', 'SIDEKICK'] : ['PROTAGONIST', 'ANTAGONIST', 'ALLY'];
    }
    const place = setting.trim() || 'Interior';

    const NL = '\n';

    function payload(success: boolean, status: string, data: any, error: string | null, present: any) {
      return { success: success, status: status, data: data || null, error: error || null, present: present || [] };
    }

    function emitAndExit(success: boolean, status: string, data: any, error: string, present: any) {
      const out = JSON.stringify(payload(success, status, data, error, present));
      process.stdout.write(out + '\n', function () { process.exit(0); });
    }

    const NOT_CONNECTED_BODY = [{ id: 'error', title: 'Not Connected', kind: 'text', body: 'Scene and beat generation requires a configured assistant model. Contact your administrator to set brainEndpoint in this Skill\'s configuration and verify model availability.' }];
    const NOT_CONNECTED_ERROR = 'Scene and beat guidance are unavailable; set brainEndpoint in this Skill configuration and ensure the assistant model is reachable';

    // Decision 5 (OD-25): the save path is detached from generation. The user's
    // own submission — the scene request and the cast they named — is persisted
    // whether or not a model was available, so a fresh deployment can seed a
    // cast before any brain is configured. `castNames` is what enters the
    // roster: the full cast for a generated save, only user-typed names for a
    // model-less one.
    function persistSubmission(record: Record<string, unknown>, castNames: string[]): string | null {
      const store = ctx.store.load('scene-beat-dialogue', []);
      store.push(record);
      ctx.store.save('scene-beat-dialogue', store);
      record.storePath = ctx.store.getFilePath('scene-beat-dialogue');

      let rosterPath: string | null = null;
      if (castNames.length) {
        // The shared per-script cast store (OD-24 D2): records keyed by
        // normalized name so a re-run updates a character instead of
        // duplicating it.
        const existingCast: Array<Record<string, unknown>> = ctx.store.load('characters/' + scriptId, []);
        const byName: Record<string, Record<string, unknown>> = {};
        for (const entry of existingCast) {
          if (entry && entry.name) byName[String(entry.name)] = entry;
        }
        for (const name of castNames) {
          const key = String(name).trim().toUpperCase();
          if (!key) continue;
          byName[key] = byName[key] || { id: 'char_' + key.toLowerCase().replace(/[^a-z0-9]+/g, '-') };
          byName[key].name = key;
        }
        ctx.store.save('characters/' + scriptId, Object.keys(byName).sort().map(function (k) { return byName[k]; }));
        rosterPath = ctx.store.getFilePath('characters/' + scriptId);
      }
      return rosterPath;
    }

    function unwrapDelegated(res: any) {
      if (!res || typeof res !== 'object') return null;
      if (res.status === 'failed') return null;
      if (res.success === false) return null;
      if (res.success === true) {
        const data = res.data;
        if (data && typeof data === 'object') return data;
        return data != null ? { summary: data } : null;
      }
      if (res.status === 'completed') {
        const out = res.output;
        if (out && typeof out === 'object') {
          if (out.success === false) return null;
          return (out.data && typeof out.data === 'object') ? out.data : out;
        }
        if (typeof out === 'string' && out.trim()) return { summary: out };
      }
      return null;
    }

    function delegatedText(payload: any) {
      if (!payload) return null;
      if (typeof payload === 'string') return cleanDelegatedText(payload);
      if (typeof payload !== 'object') return null;
      if (typeof payload.summary === 'string' && payload.summary.trim()) return cleanDelegatedText(payload.summary);
      if (typeof payload._raw === 'string' && payload._raw.trim()) return cleanDelegatedText(payload._raw);
      return null;
    }

    function cleanDelegatedText(text: string) {
      if (!text) return null;
      let body = text;
      const thinkingIdx = body.indexOf('Thinking Process:');
      if (thinkingIdx >= 0) {
        const nextSection = body.indexOf('\n\n', thinkingIdx);
        if (nextSection < 0) return null;
        body = body.slice(nextSection + 2);
      }
      const selfCheckIdx = body.indexOf('Self-Check:');
      if (selfCheckIdx >= 0) body = body.slice(0, selfCheckIdx);
      const hallucinationIdx = body.indexOf('Hallucination');
      if (hallucinationIdx >= 0 && /hallucinat/i.test(body.slice(hallucinationIdx))) {
        body = body.slice(0, hallucinationIdx);
      }
      body = body.trim();
      return body ? body : null;
    }

    function withDeadline(promise: any, ms: number) {
      return new Promise(function (resolve) {
        let done = false;
        const timer = setTimeout(function () { if (!done) { done = true; resolve(null); } }, ms);
        Promise.resolve(promise).then(
          function (v) { if (!done) { done = true; clearTimeout(timer); resolve(v); } },
          function () { if (!done) { done = true; clearTimeout(timer); resolve(null); } }
        );
      });
    }

    function brainBaseUrl() {
      return String(ctx.config?.brainEndpoint || 'http://brain:3100').trim();
    }

    async function callBrain(prompt: string) {
      const base = brainBaseUrl();
      if (!base) return null;
      try {
        const res = await fetch(base + '/api/brain/complete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            systemPrompt: 'You are an expert screenwriter. Return only the finished deliverable.',
            prompt: prompt,
            options: { temperature: 0.7, maxTokens: 4096 },
          }),
        });
        if (!res.ok) return null;
        const data: any = await res.json();
        return data.content || data.summary || null;
      } catch (e) {
        return null;
      }
    }

    function scenesFromPayload(payload: any) {
      if (!payload || typeof payload !== 'object') return null;
      if (Array.isArray(payload.scenes) && payload.scenes.length > 0) return payload.scenes;
      const text = delegatedText(payload);
      if (!text) return null;
      const parsed = extractJsonObject(text);
      return parsed && Array.isArray(parsed.scenes) && parsed.scenes.length > 0 ? parsed.scenes : null;
    }

    const SKILL_BUDGET_MS = Number(ctx.config?.skillBudgetMs) > 0
      ? Number(ctx.config?.skillBudgetMs)
      : 930000;
    const DELEGATED_TIMEOUT_MS = Number(ctx.config?.delegatedTimeoutMs) > 0
      ? Number(ctx.config?.delegatedTimeoutMs)
      : 24000;

    const work = (async function () {
      const delegatedTo: string[] = [];
      const missing: string[] = [];
      const brainBacked: string[] = [];

      const toolInput = {
        topic: topic,
        logline: logline,
        characters: cast,
        setting: place,
        sceneCount: sceneCount,
        format: format,
        genre: genre,
        audience: audience,
        targetDuration: targetDuration,
      };

      const brainPrompt =
        'Generate a scene-by-scene screenplay outline for: ' + topic
        + (logline ? '. Logline: ' + logline : '')
        + '. Setting: ' + place + '. Cast: ' + cast.join(', ')
        + '. Genre: ' + genre + '. Audience: ' + audience + '. Target runtime: ' + targetDuration + ' minutes. Approximate scene count: ' + sceneCount + '.\n\n'
        + 'Return ONLY a JSON object with this exact shape: { scenes: [ { number, act, storyBeat, purpose, slug, beats: string[], action: string, dialogue: [ { character: string, parenthetical?: string, line: string } ], pacing: string, transition: string } ] }.\n\n'
        + 'Each scene must advance a different story beat; never repeat one template. storyBeat must be one of: opening, inciting, first-turn, rising, midpoint, complication, crisis, climax, resolution. Scenes run in dramatic order (Act 1 -> Act 2 -> Act 3). Include slug lines (INT./EXT. LOCATION - DAY/NIGHT), action description, and dialogue with character cues and optional parentheticals.\n\n'
        + 'Output only that JSON: no preamble, no analysis of the request, no markdown fences, and no closing remarks about your own answer.';

      let scenes: any = null;
      try {
        const raw = await withDeadline(ctx.delegate('scriptwriting-scene-beat-generator', toolInput), DELEGATED_TIMEOUT_MS);
        const payload = unwrapDelegated(raw);
        scenes = scenesFromPayload(payload);
        if (scenes) delegatedTo.push('scriptwriting-scene-beat-generator');
      } catch (e) {
        scenes = null;
      }

      if (!scenes || !scenes.length) {
        const direct = await callBrain(brainPrompt);
        scenes = scenesFromPayload({ summary: direct });
        if (scenes) brainBacked.push('scene-beat-generator');
      }

      if (!scenes || !scenes.length) {
        // Model-less save (OD-25 D6, spec Decision 5): the run succeeded in what
        // the user asked it to persist — their own input — while generation
        // was unavailable. The run reports success when it saved, and the
        // card states plainly what was saved and what to configure to get
        // generation. No new tool is added (spec Decision 4).
        let data: Record<string, unknown> | null = null;
        if (save) {
          const saved: Record<string, unknown> = {
            id: 'sbd_' + Date.now(),
            topic: topic,
            logline: logline,
            format: format,
            genre: genre,
            audience: audience,
            targetDuration: targetDuration,
            setting: place,
            scriptId: scriptId,
            cast: cast,
            scenes: [],
            savedWithoutGeneration: true,
            generatedAt: new Date().toISOString(),
          };
          saved.castRosterPath = persistSubmission(saved, castFromInput ? cast : []);
          data = saved;
        }
        const present = save
          ? [{ id: 'saved', title: 'Saved — generation not connected', kind: 'text', body: 'Your scene request and cast for script "' + scriptId + '" were saved. Scene and beat generation needs a configured assistant model: set brainEndpoint in this Skill\'s configuration and verify model availability, then run again to generate the outline.' }]
          : NOT_CONNECTED_BODY;
        // Spec Decision 5 (OD-25 D5 fix 3): a save that persisted is a successful
        // run — the actionable configuration message travels in `present` (and
        // `status`/`notice`), never as `error`. The executor classifies any
        // error-carrying result as failed, so an `error` here reported a saved
        // cast as an HTTP 500 failure even though the persistence landed.
        // A save that was NOT requested stays a failure: nothing was done, and
        // generation without a model must fail clearly, naming what to configure.
        if (save) {
          return { success: true, status: 'saved-not-connected', notice: NOT_CONNECTED_ERROR, data: data, present: present };
        }
        return { success: false, status: 'not-connected', data: data, error: NOT_CONNECTED_ERROR, present: present };
      }

      if (brainBacked.length) {
        missing.push('Generated via direct brain call (' + brainBacked.join(', ') + ').');
      }

      function renderScreenplay(list: any) {
        return list.map(function (scene: any) {
          const parts = [scene.slug || '', '', scene.action || '', ''];
          (scene.dialogue || []).forEach(function (d: any) {
            if (d.parenthetical) {
              parts.push(d.parenthetical);
              parts.push(d.line);
            } else {
              parts.push(d.character || '');
              parts.push(d.line);
            }
            parts.push('');
          });
          if (scene.transition) {
            parts.push(scene.transition);
            parts.push('');
          }
          return parts.join('\n');
        }).join('\n');
      }

      const formattedScreenplay = renderScreenplay(scenes);

      function outlineText(list: any) {
        const lines: string[] = [];
        lines.push('Topic: ' + topic);
        if (logline) lines.push('Logline: ' + logline);
        lines.push('Setting: ' + place + '   Cast: ' + cast.join(', '));
        lines.push('Scenes: ' + list.length);
        lines.push('');
        list.forEach(function (scene: any) {
          lines.push('SCENE ' + scene.number + ' - Act ' + scene.act + ' - ' + String(scene.storyBeat || '').toUpperCase() + ' - ' + (scene.pacing || ''));
          lines.push('  ' + (scene.slug || ''));
          lines.push('  Purpose: ' + (scene.purpose || ''));
          lines.push('  Beats:');
          (scene.beats || []).forEach(function (b: any, i: number) { lines.push('    ' + (i + 1) + '. ' + b); });
          lines.push('  Dialogue:');
          (scene.dialogue || []).forEach(function (d: any) {
            lines.push('    ' + (d.character || '') + (d.parenthetical ? ' ' + d.parenthetical : ''));
            lines.push('      ' + d.line);
          });
          lines.push('  ' + (scene.transition || ''));
          lines.push('');
        });
        return lines.join('\n');
      }
      const outlineBody = outlineText(scenes);

      const totalWords = scenes.reduce(function (sum: number, s: any) {
        const words = (s.action || '').split(/\s+/).filter(Boolean).length
          + (s.dialogue || []).reduce(function (s2: number, d: any) { return s2 + (d.line || '').split(/\s+/).filter(Boolean).length; }, 0);
        return sum + words;
      }, 0);
      const estimatedPages = Math.round((totalWords / 180) * 100) / 100;
      const estimatedRuntime = Math.round(estimatedPages * 8 * 10) / 10;

      const actBreakdown = [1, 2, 3].map(function (act: number) {
        const inAct = scenes.filter(function (s: any) { return s.act === act; });
        return {
          act: act,
          sceneNumbers: inAct.map(function (s: any) { return s.number; }),
          sceneCount: inAct.length,
          pageShare: estimatedPages > 0
            ? Math.round((inAct.reduce(function (sum: number, s: any) { return sum + ((s.action || '').length / 180); }, 0) / estimatedPages) * 100)
            : 0,
        };
      }).filter(function (a: any) { return a.sceneCount > 0; });

      function actBreakdownText(acts: any) {
        const lines: string[] = [];
        lines.push('Act breakdown across ' + scenes.length + ' scenes (~' + estimatedPages + ' pages, ~' + estimatedRuntime + ' min runtime):');
        lines.push('');
        acts.forEach(function (a: any) {
          lines.push('Act ' + a.act + ': scenes ' + a.sceneNumbers.join(', ') + ' (' + a.sceneCount + ' scenes, ' + a.pageShare + '% of pages)');
        });
        return lines.join('\n');
      }

      const notes: string[] = [];
      if (!logline) {
        notes.push('No logline supplied; scenes were generated from the topic alone. Provide a logline for a tighter ' + place + ' through-line.');
      }
      notes.push('Scene count ' + scenes.length + ' covers the nine-beat skeleton; raise sceneCount above 9 for a longer outline.');

      // 'any' because `storePath` is attached after the store save below.
      const result: any = {
        id: 'sbd_' + Date.now(),
        topic: topic,
        logline: logline,
        format: format,
        genre: genre,
        audience: audience,
        targetDuration: targetDuration,
        setting: place,
        scriptId: scriptId,
        cast: cast,
        sceneCount: scenes.length,
        totalWords: totalWords,
        estimatedPages: estimatedPages,
        estimatedRuntimeMinutes: estimatedRuntime,
        actBreakdown: actBreakdown,
        scenes: scenes,
        notes: notes,
        delegatedTo: delegatedTo,
        missing: missing,
        generatedAt: new Date().toISOString(),
      };

      if (save) {
        result.castRosterPath = persistSubmission(result, cast);
      }

      const present = [];
      present.push({ id: 'screenplay', title: 'Formatted Screenplay', kind: 'text', body: formattedScreenplay || '(No screenplay available.)' });
      present.push({ id: 'scene-outline', title: 'Scene & Beat Outline', kind: 'text', body: outlineBody || '(No outline available.)' });
      present.push({ id: 'act-breakdown', title: 'Act Breakdown', kind: 'text', body: actBreakdownText(actBreakdown) || '(No act breakdown available.)' });

      return { success: true, status: 'ok', data: result, error: null, present: present };
    })();

    let budgetTimer: any = null;
    const budget = new Promise(function (resolve) {
      budgetTimer = setTimeout(function () { resolve('budget-exhausted'); }, SKILL_BUDGET_MS);
    });

    const outcome = await Promise.race([work, budget]);
    clearTimeout(budgetTimer);

    if (outcome === 'budget-exhausted') {
      emitAndExit(false, 'not-connected', null, 'Scene and beat generation did not complete within the ' + Math.round(SKILL_BUDGET_MS / 1000) + 's deadline of this skill. The assistant model (brain) may still be processing the request; retry, and check the Brain activity log for the matching entries', NOT_CONNECTED_BODY);
    }
    return outcome;
  }
});
SCENE_BEAT_DIALOGUE_COPILOT.configSchema = {};
