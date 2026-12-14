// @ts-nocheck

export function buildPacing(scenes, totalPages, targetPages, estimatedRuntime, totalWords, targetDuration, dialogueRatio, actBreakdown) {
  return {
    totalScenes: scenes.length,
    totalPages: totalPages,
    targetPages: targetPages,
    estimatedRuntimeMinutes: estimatedRuntime,
    targetDurationMinutes: targetDuration || null,
    wordsPerMinuteOfRuntime: estimatedRuntime > 0 ? Math.round(totalWords / estimatedRuntime) : 0,
    scenesPerTenMinutes: estimatedRuntime > 0 ? Math.round((scenes.length / estimatedRuntime) * 100) / 100 : 0,
    longestScene: scenes.reduce(function (a, b) { return b.pages > a.pages ? b : a; }, scenes[0]),
    shortestScene: scenes.reduce(function (a, b) { return b.pages < a.pages ? b : a; }, scenes[0]),
    dialogueRatio: dialogueRatio,
    actBreakdown: actBreakdown,
  };
}
