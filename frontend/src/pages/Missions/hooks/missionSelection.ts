import type { MissionRow } from '../../../stores/missionsStore';

export function pruneSelected(
  prev: Set<string>,
  missions: MissionRow[],
): Set<string> {
  const known = new Set(missions.map((m) => m.workflowId));
  const next = new Set(Array.from(prev).filter((id) => known.has(id)));
  return next.size === prev.size ? prev : next;
}

export function toggleSelected(prev: Set<string>, workflowId: string): Set<string> {
  const next = new Set(prev);
  if (next.has(workflowId)) next.delete(workflowId);
  else next.add(workflowId);
  return next;
}

export function toggleAllSelected(
  prev: Set<string>,
  visibleIds: string[],
  allVisibleSelected: boolean,
): Set<string> {
  const next = new Set(prev);
  if (allVisibleSelected) visibleIds.forEach((id) => next.delete(id));
  else visibleIds.forEach((id) => next.add(id));
  return next;
}

export function isAllVisibleSelected(
  selected: Set<string>,
  visibleIds: string[],
): boolean {
  return visibleIds.length > 0 && visibleIds.every((id) => selected.has(id));
}

export async function deleteSelectedMissions(args: {
  selected: Set<string>;
  deleteMissions: (ids: string[]) => Promise<void>;
  setBatchDeleting: (value: boolean) => void;
  setSelected: (value: Set<string>) => void;
}): Promise<void> {
  const ids = Array.from(args.selected);
  if (ids.length === 0) return;
  const label = ids.length === 1 ? 'mission' : 'missions';
  if (
    !window.confirm(
      `Delete ${ids.length} ${label}? Their live feed events and artifacts are removed as well.`,
    )
  ) {
    return;
  }
  args.setBatchDeleting(true);
  try {
    await args.deleteMissions(ids);
    args.setSelected(new Set());
  } finally {
    args.setBatchDeleting(false);
  }
}
