import { useAuxEmbed } from '../pages/EntityWorkspace/hooks/useAuxEmbed';

export const AUX_ARTIFACT_IDS: Record<string, string> = {
  career: 'artifact-career',
  songwriter: 'artifact-songwriter',
};

interface AuxPanelProps {
  entityId: string | undefined;
}

/**
 * AUX review canvas embed (OD-39 D1): the AUX artifact for this assistant,
 * deep-linked via the canvas's existing ?artifact= route, with a pop-out and
 * a probe-driven degraded state — probe failure shows the placeholder, never
 * a blank frame.
 */
const AuxPanel = ({ entityId }: AuxPanelProps) => {
  const { status, auxBaseUrl, detail, recheck } = useAuxEmbed();

  if (!entityId || !AUX_ARTIFACT_IDS[entityId]) {
    return (
      <div className="card">
        <h3>AUX Review</h3>
        <p className="hint">AUX review is available only for the career and songwriter assistants.</p>
      </div>
    );
  }

  const artifactId = AUX_ARTIFACT_IDS[entityId];
  const auxUrl = auxBaseUrl ? `${auxBaseUrl.replace(/\/+$/, '')}/?artifact=${encodeURIComponent(artifactId)}` : null;

  return (
    <div className="card aux-panel" data-testid="aux-panel">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <h3>AUX Review</h3>
        {status === 'available' && auxUrl && (
          <a href={auxUrl} target="_blank" rel="noopener noreferrer" data-testid="aux-popout">
            Open AUX in a new tab ↗
          </a>
        )}
      </div>

      {status === 'loading' && <p className="hint">Checking AUX availability…</p>}

      {status === 'unavailable' && (
        <div className="aux-degraded" data-testid="aux-degraded" style={{ padding: '1rem', background: 'rgba(255, 0, 0, 0.06)', borderRadius: 6 }}>
          <p>
            <strong>AUX is unavailable — review queue offline.</strong>
          </p>
          <p className="hint">
            Pending tool-executor approvals cannot be reviewed right now.
            {detail ? ` (${detail})` : null}
          </p>
          <button onClick={recheck} data-testid="aux-retry">Retry</button>
        </div>
      )}

      {status === 'available' && auxUrl && (
        <iframe
          src={auxUrl}
          title="AUX review canvas"
          data-testid="aux-iframe"
          style={{ width: '100%', height: '72vh', border: '1px solid rgba(128,128,128,0.35)', borderRadius: 6, background: '#fff' }}
        />
      )}
    </div>
  );
};

export default AuxPanel;
