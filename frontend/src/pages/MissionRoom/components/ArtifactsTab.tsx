import { useState } from 'react';
import type { FeedEvent } from '../../../stores/feedStore';
import type { MissionDetail } from '../../../stores/missionsStore';
import { postFormData, postJSON } from '../../../utils/api';
import { userFacingTaskTitle } from '../../../utils/missionEvents';
import MissionArtifactContent from '../../../components/MissionArtifactContent';
import {
  getArtifactMediaCategory,
  getArtifactPurpose,
  groupMissionArtifactVersions,
} from '../../../types/missionArtifact';
import {
  buildMissionArtifactItems,
  type PhaseOutput,
  type Plan,
} from '../utils/missionRoomHelpers';

export interface ArtifactsTabProps {
  missionId: string;
  plan: Plan | null;
  phaseOutputs: PhaseOutput[];
  missionEvents: FeedEvent[];
  detail: MissionDetail | undefined;
  refreshDetail: (workflowId: string) => Promise<void>;
  workflowId: string;
}

export function ArtifactsTab({
  missionId,
  plan,
  phaseOutputs,
  missionEvents,
  detail,
  refreshDetail,
  workflowId,
}: ArtifactsTabProps) {
  return (
        <div className="card">
          <h3>Artifacts</h3>
          <div style={{ marginBottom: 8 }}>
            <label style={{ fontSize: 13 }}>
              Upload artifact for mission: <input type="file" onChange={async (e) => {
                const file = e.target.files?.[0];
                if (!file) return;
                try {
                  const text = await file.text();
                  await postJSON(`/api/artifacts/missions/${encodeURIComponent(missionId)}/artifacts`, {
                    name: file.name,
                    content: text,
                    type: file.type || 'text/plain',
                  });
                  // refresh mission detail to show new artifact
                  await refreshDetail(workflowId);
                } catch (err) {
                  window.alert(err instanceof Error ? err.message : 'Upload failed');
                }
              }} />
            </label>
          </div>
          <ArtifactsView
            missionId={missionId}
            plan={plan ?? null}
            phaseOutputs={phaseOutputs}
            events={missionEvents}
            storedArtifacts={detail?.artifacts || []}
            loadError={detail?.artifactLoadError}
            onRefresh={() => refreshDetail(workflowId)}
          />
        </div>
  );
}

export interface ArtifactsViewProps {
  missionId: string;
  plan: Plan | null;
  phaseOutputs: PhaseOutput[];
  events: FeedEvent[];
  storedArtifacts: unknown[];
  loadError?: string;
  onRefresh: () => void;
}

export const ArtifactsView = ({ missionId, plan, phaseOutputs, events, storedArtifacts, loadError, onRefresh }: ArtifactsViewProps) => {
  const items = buildMissionArtifactItems(plan, phaseOutputs, events, storedArtifacts);
  const [purposeFilter, setPurposeFilter] = useState<'all' | 'deliverable' | 'workproduct' | 'execution-outcome'>('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [typeFilter, setTypeFilter] = useState<'all' | 'document' | 'pdf' | 'image' | 'audio' | 'video' | 'other'>('all');
  const [showVersionHistory, setShowVersionHistory] = useState(false);
  const producedGroups = groupMissionArtifactVersions(items.filter((item) => item.kind === 'produced'))
    .filter((group) => {
      const versions = showVersionHistory ? group.artifacts : [group.latest];
      return versions.some((artifact) =>
        (purposeFilter === 'all' || getArtifactPurpose(artifact) === purposeFilter)
        && (statusFilter === 'all' || artifact.status === statusFilter)
        && (typeFilter === 'all' || getArtifactMediaCategory(artifact) === typeFilter),
      );
    });
  const expectedItems = items.filter((item) => item.kind === 'expected')
    .filter((item) =>
      (purposeFilter === 'all' || purposeFilter === 'deliverable')
      && (statusFilter === 'all' || statusFilter === 'expected')
      && (typeFilter === 'all' || getArtifactMediaCategory(item) === typeFilter),
    );

  if (items.length === 0) {
    return (
      <>
        {loadError && <div className="error-banner">Could not load persisted artifacts: {loadError}</div>}
        <div className="empty-state">No artifacts produced or expected for this mission.</div>
      </>
    );
  }

  return (
    <>
      {loadError && <div className="error-banner">Could not load persisted artifacts: {loadError}</div>}
      <div className="mission-start-collapsed" style={{ marginBottom: 12 }}>
        <label>
          Purpose
          <select value={purposeFilter} onChange={(event) => setPurposeFilter(event.target.value as typeof purposeFilter)}>
            <option value="all">All artifacts</option>
            <option value="deliverable">Deliverables</option>
            <option value="workproduct">Workproducts</option>
            <option value="execution-outcome">Execution outcomes</option>
          </select>
        </label>
        <label>
          Status
          <select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)}>
            <option value="all">All statuses</option>
            <option value="expected">Expected</option>
            <option value="draft">Draft</option>
            <option value="in_review">Ready for review</option>
            <option value="approved">Approved</option>
            <option value="completed">Completed</option>
            <option value="blocked">Blocked</option>
            <option value="failed">Failed</option>
          </select>
        </label>
        <label>
          File type
          <select value={typeFilter} onChange={(event) => setTypeFilter(event.target.value as typeof typeFilter)}>
            <option value="all">All file types</option>
            <option value="document">Documents & structured data</option>
            <option value="pdf">PDF</option>
            <option value="image">Images</option>
            <option value="audio">Audio</option>
            <option value="video">Video</option>
            <option value="other">Other files</option>
          </select>
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <input
            type="checkbox"
            checked={showVersionHistory}
            onChange={(event) => setShowVersionHistory(event.target.checked)}
          />
          Show all versions
        </label>
        <span className="muted">Latest versions are shown first; older revisions stay available in history.</span>
      </div>
      <ul className="artifact-list">
        {expectedItems.map((a) => (
          <li key={a.id} className={`artifact-item ${a.kind}`}>
            <div className="artifact-header">
              <strong>{a.name}</strong>
              <span className="badge expected">Expected deliverable</span>
              {a.phaseId && <span className="muted" title={a.phaseId}>phase: {a.phaseId.slice(-8)}</span>}
              {a.taskId && <span className="muted" title={a.taskId}>task: {a.taskId.slice(-8)}</span>}
            </div>
          </li>
        ))}
        {producedGroups.map((group) => (
          <li key={group.key} className={`artifact-item ${getArtifactPurpose(group.latest)}`}>
            <div className="artifact-header">
              <strong>{group.latest.name}</strong>
              <span className={`badge ${getArtifactPurpose(group.latest)}`}>
                {getArtifactPurpose(group.latest) === 'execution-outcome' ? 'Execution outcome' : getArtifactPurpose(group.latest)}
              </span>
              {group.latest.status && <span className={`badge ${group.latest.status}`}>{group.latest.status.replace('_', ' ')}</span>}
              {group.latest.version !== undefined && <span className="badge">Version {group.latest.version}</span>}
              {group.latest.phaseName && <span className="muted">Phase: {group.latest.phaseName}</span>}
              {group.latest.taskTitle && <span className="muted">Task: {userFacingTaskTitle(group.latest.taskTitle, group.latest.taskId)}</span>}
              {group.latest.createdAt && <time className="muted">{new Date(group.latest.createdAt).toLocaleString()}</time>}
            </div>
            <MissionArtifactContent artifact={group.latest} />
            {group.artifacts.length > 1 && (
              showVersionHistory ? (
                group.artifacts.filter((artifact) => artifact !== group.latest).map((artifact, index) => (
                  <article key={artifact.id || `${artifact.name}-${index}`} style={{ marginTop: 12, paddingTop: 8, borderTop: '1px solid #334155' }}>
                    <div className="artifact-header">
                  <strong>{artifact.name}</strong>
                  <span className="badge">{artifact.version !== undefined ? `Version ${artifact.version}` : `Revision ${index + 1}`}</span>
                  {artifact.status && <span className={`badge ${artifact.status}`}>{artifact.status.replace('_', ' ')}</span>}
                    </div>
                    <MissionArtifactContent artifact={artifact} />
                  </article>
                ))
              ) : (
                <details style={{ marginTop: 8 }}>
                  <summary style={{ cursor: 'pointer' }}>
                    {group.artifacts.length - 1} previous version{group.artifacts.length === 2 ? '' : 's'}
                  </summary>
                  {group.artifacts.filter((artifact) => artifact !== group.latest).map((artifact, index) => (
                    <article key={artifact.id || `${artifact.name}-${index}`} style={{ padding: '8px 0', borderTop: '1px solid #334155' }}>
                  <div className="artifact-header">
                    <strong>{artifact.name}</strong>
                    <span className="badge">{artifact.version !== undefined ? `Version ${artifact.version}` : `Revision ${index + 1}`}</span>
                    {artifact.status && <span className={`badge ${artifact.status}`}>{artifact.status.replace('_', ' ')}</span>}
                  </div>
                  <MissionArtifactContent artifact={artifact} />
                    </article>
                  ))}
                </details>
              )
            )}
            {getArtifactPurpose(group.latest) !== 'execution-outcome' && (
              <div style={{ marginTop: 8 }}>
                <label style={{ fontSize: 13 }}>
                  Upload new version: <input type="file" onChange={async (e) => {
                  const file = e.target.files?.[0];
                  if (!file) return;
                  try {
                    const body = new FormData();
                    body.append('file', file);
                    const purpose = getArtifactPurpose(group.latest);
                    body.append('purpose', purpose);
                    body.append('isDeliverable', String(group.latest.isDeliverable === true));
                    body.append('status', 'draft');
                    const lineageId = group.latest.artifactId || group.latest.logicalId || group.latest.lineageId || group.latest.id;
                    if (lineageId) body.append('artifactId', lineageId);
                    if (group.latest.id) body.append('versionOf', group.latest.id);
                    if (group.latest.version !== undefined && Number.isFinite(Number(group.latest.version))) {
                  body.append('version', String(Number(group.latest.version) + 1));
                    }
                    if (group.latest.phaseId) body.append('phaseId', group.latest.phaseId);
                    if (group.latest.taskId) body.append('taskId', group.latest.taskId);
                    await postFormData(`/api/artifacts/missions/${encodeURIComponent(missionId)}/artifacts`, body);
                    onRefresh();
                  } catch (err) {
                    window.alert(err instanceof Error ? err.message : 'Upload failed');
                  }
                }} /></label>
              </div>
            )}
          </li>
        ))}
      </ul>
      {expectedItems.length === 0 && producedGroups.length === 0 && (
        <div className="empty-state">No artifacts match this view. Try a different purpose filter.</div>
      )}
    </>
  );
};

export default ArtifactsTab;
