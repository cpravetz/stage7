import { randomUUID } from 'node:crypto';
import type { AssistantWorkspace, WorkspaceRevision } from '../../types';

export const MAX_REVISIONS_PER_WORKSPACE = 100;

export function appendRevision(
  workspaces: Map<string, AssistantWorkspace>,
  revisions: Map<string, WorkspaceRevision[]>,
  workspaceId: string,
  trigger: WorkspaceRevision['trigger'],
  metadata?: Record<string, unknown>,
): void {
  const ws = workspaces.get(workspaceId);
  if (!ws) return;
  const revision: WorkspaceRevision = {
    revisionId: `rev_${randomUUID()}`,
    workspaceId,
    trigger,
    workspace: { ...ws },
    timestamp: new Date(),
    metadata,
  };
  const revs = revisions.get(workspaceId) || [];
  revs.push(revision);
  if (revs.length > MAX_REVISIONS_PER_WORKSPACE) revs.shift();
  revisions.set(workspaceId, revs);
}

export function touchWorkspace(
  workspaces: Map<string, AssistantWorkspace>,
  revisions: Map<string, WorkspaceRevision[]>,
  ws: AssistantWorkspace,
  trigger: WorkspaceRevision['trigger'],
  metadata?: Record<string, unknown>,
  persist?: () => void,
): void {
  ws.updatedAt = new Date();
  appendRevision(workspaces, revisions, ws.workspaceId, trigger, metadata);
  persist?.();
}
