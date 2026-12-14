// @ts-nocheck

export function computeStructureScore(scenes, pacingFlags, totalPages, targetPages) {
  let score = 0;
  const checks = [
    scenes.length >= 3,
    !scenes.some(function (s) { return s.interiorExterior === 'unspecified'; }),
    pacingFlags.filter(function (f) { return f.code === 'long-scene'; }).length === 0,
    pacingFlags.filter(function (f) { return f.code === 'no-dialogue'; }).length <= Math.floor(scenes.length / 3),
    Math.abs(totalPages - targetPages) <= 2,
  ];
  checks.forEach(function (ok) { if (ok) score += 1; });
  return { score: score, max: checks.length, rating: score >= 4 ? 'strong' : score >= 3 ? 'workable' : 'needs-revision' };
}
