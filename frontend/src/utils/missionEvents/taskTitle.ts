export function userFacingTaskTitle(title: string | undefined, taskId?: string): string {
  // A title that is only the task's own internal id carries no human meaning;
  // fall through to the generic label rather than echoing an identifier.
  const rawTitle = (title || '').trim();
  const isBareIdentifier = Boolean(taskId) && (rawTitle === taskId || rawTitle === '');
  const cleaned = isBareIdentifier ? '' : rawTitle;
  if (
    /(?:resolve mission completion gaps|resolve phase gap|address phase gap|address remaining phase requirement|phase|mission-recovery|amendment|attempt\s+\d+)/i.test(cleaned)
  ) {
    return 'Complete the remaining mission requirement';
  }
  const withoutInternalIds = cleaned
    .replace(/\b(?:Biz[A-Za-z0-9_-]+:)?(?:phase|task|mission-recovery|amendment)-[A-Za-z0-9:_.-]+\b/gi, '')
    .replace(/\b(?:phase|task|attempt|review)-?\d+(?:-[A-Za-z0-9_-]+)?\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[:;\-\s]+|[:;\-\s]+$/g, '')
    .trim();
  if (withoutInternalIds) return withoutInternalIds.slice(0, 120);
  return 'Complete the remaining mission work';
}
