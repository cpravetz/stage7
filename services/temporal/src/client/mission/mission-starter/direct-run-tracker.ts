export function hasDirectMissionRun(directMissionRuns: Set<string>, missionId: string): boolean {
  return directMissionRuns.has(missionId);
}

export function clearDirectMissionRun(directMissionRuns: Set<string>, missionId: string): void {
  directMissionRuns.delete(missionId);
}
