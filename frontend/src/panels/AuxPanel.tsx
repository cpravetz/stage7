import { useAuxEmbed } from '../pages/EntityWorkspace/hooks/useAuxEmbed';

/**
 * Engagement-rooted deep-link ids (OD-41 D5): each gated assistant's AUX
 * surface is addressed by its engagement id, not an artifact id. Haux
 * auto-wraps every artifact under a system engagement named
 * `eng-auto-<artifactId>` (autoEngagementIdFor), and the stage7 adapter's
 * per-assistant artifact convention is `artifact-<assistantId>` — so the
 * engagement id is deterministic: `eng-auto-artifact-<assistantId>`.
 */
export const AUX_ENGAGEMENT_IDS: Record<string, string> = {
  career: 'eng-auto-artifact-career',
  songwriter: 'eng-auto-artifact-songwriter',
};

interface AuxPanelProps {
  entityId: string | undefined;
}

/**
 * AUX Situation embed (OD-41 D5): the engagement-rooted Situation view for
 * this assistant, deep-linked via the engagement route, with a pop-out and a
 * probe-driven degraded state — probe failure shows the placeholder, never
 * a blank frame.
 *
 * Two URLs from one runtime base (Haux's embed contract, spec Decision 1/D6):
 * the iframe selects AUX's chrome-less embed mode with ?embed=1 — the host
 * window already provides the chrome — while the pop-out opens the standalone
 * URL, where a full browser tab gets the app chrome. The wiring stays thin:
 * both URLs are driven entirely by the URL parameters on AUX_BASE_URL.
 */
const AuxPanel = ({ entityId }: AuxPanelProps) => {
  const { status, auxBaseUrl, detail, recheck } = useAuxEmbed();

  if (!entityId || !AUX_ENGAGEMENT_IDS[entityId]) {
    return (
      <div className="card">
        <h3>AUX Review</h3>
        <p className="hint">AUX review is available only for the career and songwriter assistants.</p>
      </div>
    );
  }

  const engagementId = AUX_ENGAGEMENT_IDS[entityId];
  const base = auxBaseUrl ? `${auxBaseUrl.replace(/\/+$/, '')}/` : null;
  // Chrome-less embed mode for the host window; standalone for the pop-out.
  // Deep links carry the engagement id (OD-41 D5), not an artifact id.
  const embedUrl = base ? `${base}?embed=1&engagement=${encodeURIComponent(engagementId)}` : null;
  const standaloneUrl = base ? `${base}?engagement=${encodeURIComponent(engagementId)}` : null;

  return (
    <div className="card aux-panel" data-testid="aux-panel">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <h3>AUX Review</h3>
        {status === 'available' && standaloneUrl && (
          <a href={standaloneUrl} target="_blank" rel="noopener noreferrer" data-testid="aux-popout">
            Open AUX in a new tab ↗
          </a>
        )}
      </div>

      {status === 'loading' && <p className="hint">Checking AUX availability…</p>}

      {status === 'unavailable' && (
        <div className="aux-degraded" data-testid="aux-degraded" style={{ padding: '1rem', background: 'rgba(255, 0, 0, 0.06)', borderRadius: 6 }}>
          <p>
            <strong>AUX is unavailable — Situation offline.</strong>
          </p>
          <p className="hint">
            Pending tool-executor approvals cannot be reviewed right now.
            {detail ? ` (${detail})` : null}
          </p>
          <button onClick={recheck} data-testid="aux-retry">Retry</button>
        </div>
      )}

      {status === 'available' && embedUrl && (
        <iframe
          src={embedUrl}
          title="AUX Situation view"
          data-testid="aux-iframe"
          style={{ width: '100%', height: '72vh', border: '1px solid rgba(128,128,128,0.35)', borderRadius: 6, background: '#fff' }}
        />
      )}
    </div>
  );
};

export default AuxPanel;
