// @ts-nocheck
import { INCITING_MARKERS, DECISIVE_MARKERS } from './constants';

export function sceneAtPageFraction(scenes, totalPages, fraction) {
  const target = totalPages * fraction;
  let best = scenes[0];
  let bestDelta = Infinity;
  scenes.forEach(function (s) {
    const delta = Math.abs(s.startPage - target);
    if (delta < bestDelta) { bestDelta = delta; best = s; }
  });
  return best;
}

export function detectBeat(scenes, markers) {
  for (let i = 0; i < scenes.length; i++) {
    const scene = scenes[i];
    const haystack = scene.openingLine + ' ' + scene.slug;
    if (markers.test(haystack)) {
      return { scene: scene, basis: 'detected' };
    }
  }
  return null;
}

export function beatRef(scene, basis, label) {
  return {
    label: label,
    sceneNumber: scene.number,
    sceneSlug: scene.slug,
    page: scene.startPage,
    basis: basis,
    evidence: scene.openingLine,
  };
}

export function buildArc(scenes, script, totalPages) {
  const explicitActMarker = script.split(/\r?\n/).some(function (l) { return /^\s*(ACT|ACT ONE|ACT TWO|ACT THREE|ACT I|ACT II|ACT III)\b/i.test(l.trim()); });

  const detectedInciting = detectBeat(scenes, INCITING_MARKERS);
  const incitingScene = detectedInciting ? detectedInciting.scene : scenes[0];
  const midpointScene = sceneAtPageFraction(scenes, totalPages, 0.5);
  const climaxDetected = (function () {
    for (let i = scenes.length - 1; i >= 0; i--) {
      const scene = scenes[i];
      if (DECISIVE_MARKERS.test(scene.openingLine + ' ' + scene.slug)) return scene;
    }
    return null;
  })();
  const climaxScene = climaxDetected || scenes[scenes.length - 1];
  const resolutionScene = scenes[scenes.length - 1];

  const arc = {
    openingImage: beatRef(scenes[0], 'positional', 'Opening image'),
    incitingIncident: beatRef(incitingScene, detectedInciting ? 'detected' : 'positional', 'Inciting incident'),
    midpoint: beatRef(midpointScene, 'positional', 'Midpoint'),
    climax: beatRef(climaxScene, climaxDetected ? 'detected' : 'positional', 'Climax'),
    resolution: beatRef(resolutionScene, 'positional', 'Resolution'),
    actBreakBasis: explicitActMarker ? 'explicit-act-headings' : 'page-proportion-25-75',
    actBreakNote: explicitActMarker
      ? 'Act breaks were read from explicit ACT headings in the script.'
      : 'No explicit ACT headings were found, so act breaks are inferred from page position (25% and 75% of the running page count).',
  };

  return { arc, explicitActMarker };
}
