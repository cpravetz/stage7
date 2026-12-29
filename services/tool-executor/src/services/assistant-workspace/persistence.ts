import { httpRequest, interServiceTimeoutMs } from '@stage7/shared';
import logger from '../../utils/logger';
import type { AssistantWorkspace, WorkspaceRevision } from '../../types';

// Runtime persistence goes through the MongoDB-backed Artifacts service, not
// local JSON. Local JSON was tied to a single process's CWD, was lost on
// restart, and was never shared across replicas, so workspace state vanished
// whenever the service was restarted or a request hit a different instance.
// The artifacts service already owns assistant runtime config and mission
// state in MongoDB; workspace state belongs there too. When ARTIFACTS_URL is
// not set (e.g. some local dev setups) the manager degrades to in-memory only,
// exactly like the old behaviour without the fragile JSON file.
export const ARTIFACTS_URL = process.env.ARTIFACTS_URL || '';
export const WORKSPACE_COLLECTION = 'assistant-workspaces';
export const REVISIONS_COLLECTION = 'assistant-workspace-revisions';

export async function artifactsFetch(path: string, init?: { method?: string; body?: string }): Promise<any | null> {
  if (!ARTIFACTS_URL) return null;
  try {
    const res = await httpRequest(`${ARTIFACTS_URL}/api/artifacts/documents${path}`, {
      headers: { 'Content-Type': 'application/json' },
      timeoutMs: interServiceTimeoutMs(),
      ...init,
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err), path }, 'Artifacts persistence unavailable');
    return null;
  }
}

export async function persistDocument(collection: string, id: string, data: Record<string, unknown>): Promise<void> {
  const existing = await artifactsFetch(`/${encodeURIComponent(id)}`);
  if (existing) {
    await artifactsFetch(`/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify({ data }) });
  } else {
    await artifactsFetch('/', {
      method: 'POST',
      body: JSON.stringify({ id, tenantId: 'default', collection, data }),
    });
  }
}

export async function deleteDocument(id: string): Promise<void> {
  await artifactsFetch(`/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/**
 * Persist a single workspace and its revision history.
 *
 * This is what a mutation touches: writing only the changed workspace keeps a
 * scheduled trigger (which fires every minute or few) from rewriting the whole
 * in-memory workspace set — thousands of documents — to MongoDB per run.
 */
export async function persistWorkspace(
  workspaces: Map<string, AssistantWorkspace>,
  revisions: Map<string, WorkspaceRevision[]>,
  id: string,
): Promise<void> {
  if (!ARTIFACTS_URL) return;
  try {
    const ws = workspaces.get(id);
    if (ws) {
      await persistDocument(WORKSPACE_COLLECTION, id, ws as unknown as Record<string, unknown>);
    }
    const revs = revisions.get(id);
    if (revs) {
      await persistDocument(REVISIONS_COLLECTION, `revisions-${id}`, { workspaceId: id, revisions: revs });
    }
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err), workspaceId: id }, 'Failed to persist workspace to artifacts');
  }
}

export async function saveWorkspaces(
  workspaces: Map<string, AssistantWorkspace>,
  revisions: Map<string, WorkspaceRevision[]>,
  ids?: Iterable<string>,
): Promise<void> {
  if (!ARTIFACTS_URL) return;
  try {
    const targets = ids ? Array.from(ids) : Array.from(workspaces.keys());
    for (const id of targets) {
      const ws = workspaces.get(id);
      if (!ws) continue;
      await persistDocument(WORKSPACE_COLLECTION, id, ws as unknown as Record<string, unknown>);
      const revs = revisions.get(id);
      if (revs) {
        await persistDocument(REVISIONS_COLLECTION, `revisions-${id}`, { workspaceId: id, revisions: revs });
      }
    }
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'Failed to persist workspaces to artifacts');
  }
}

export async function loadWorkspaces(
  workspaces: Map<string, AssistantWorkspace>,
  revisions: Map<string, WorkspaceRevision[]>,
): Promise<void> {
  if (!ARTIFACTS_URL) return;
  try {
    const res = await artifactsFetch('/search', {
      method: 'POST',
      body: JSON.stringify({ collection: WORKSPACE_COLLECTION, limit: 500 }),
    });
    const docs: any[] = res?.documents || [];
    for (const doc of docs) {
      const ws = doc.data as AssistantWorkspace;
      if (ws && ws.workspaceId) {
        if (ws.createdAt && typeof ws.createdAt === 'string') ws.createdAt = new Date(ws.createdAt);
        if (ws.updatedAt && typeof ws.updatedAt === 'string') ws.updatedAt = new Date(ws.updatedAt);
        workspaces.set(ws.workspaceId, ws);
      }
    }
    const revRes = await artifactsFetch('/search', {
      method: 'POST',
      body: JSON.stringify({ collection: REVISIONS_COLLECTION, limit: 500 }),
    });
    const revDocs: any[] = revRes?.documents || [];
    for (const doc of revDocs) {
      const data = doc.data as { workspaceId: string; revisions: WorkspaceRevision[] };
      if (data?.workspaceId && Array.isArray(data.revisions)) {
        revisions.set(data.workspaceId, data.revisions);
      }
    }
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'Failed to load workspaces from artifacts');
  }
}
