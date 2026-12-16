// @ts-nocheck

export function buildRecommendations(pacingFlags, explicitActMarker, arc, sceneCount) {
  const recommendations = [];
  if (pacingFlags.length === 0) {
    recommendations.push('No structural or pacing problems were detected in this pass: scene boundaries parse cleanly, act positions follow page proportion, and scene lengths sit inside the 0.4-3 page band.');
  }
  pacingFlags.filter(function (f) { return f.severity === 'warn'; }).forEach(function (f) {
    recommendations.push(f.message);
  });
  pacingFlags.filter(function (f) { return f.severity === 'info'; }).slice(0, 4).forEach(function (f) {
    recommendations.push(f.message);
  });
  if (!explicitActMarker) {
    recommendations.push('Beat positions are page-proportion estimates because the script carries no ACT headings. Add ACT ONE/TWO/THREE breaks to make the structure explicit.');
  }
  if (arc.midpoint.basis === 'positional') {
    recommendations.push('The midpoint was placed at 50% of page count rather than detected. Verify it coincides with a reversal in the story.');
  }
  return recommendations;
}
