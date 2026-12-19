import type { AssistantSurface } from '@stage7/shared';
import { useSurfaceEmbed } from '../pages/EntityWorkspace/hooks/useSurfaceEmbed';

interface ExternalSurfacePanelProps {
  surfaceId: string;
  surface: AssistantSurface | undefined;
}

/**
 * Generic external-surface panel (OD-46 Part 2): renders any declarative
 * surface from an assistant's `surfaces` block — probe → iframe → informative
 * placeholder on failure (never a blank frame) → retry, plus a pop-out when
 * the surface declares one. No assistant ids, no Haux names: everything on
 * screen comes from the surface's configuration.
 */
const ExternalSurfacePanel = ({ surfaceId, surface }: ExternalSurfacePanelProps) => {
  const { status, embedUrl, standaloneUrl, detail, recheck } = useSurfaceEmbed(surface);

  if (!surface) {
    return (
      <div className="card">
        <h3>{surfaceId}</h3>
        <p className="hint">This surface is not configured.</p>
      </div>
    );
  }

  const title = surface.title || surfaceId;

  return (
    <div className="card surface-panel" data-testid={`surface-panel-${surfaceId}`}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <h3>{title}</h3>
        {status === 'available' && standaloneUrl && surface.popout && (
          <a href={standaloneUrl} target="_blank" rel="noopener noreferrer" data-testid={`surface-popout-${surfaceId}`}>
            Open {title} in a new tab ↗
          </a>
        )}
      </div>

      {status === 'loading' && <p className="hint">Checking {title} availability…</p>}

      {status === 'unavailable' && (
        <div
          className="surface-degraded"
          data-testid={`surface-degraded-${surfaceId}`}
          style={{ padding: '1rem', background: 'rgba(255, 0, 0, 0.06)', borderRadius: 6 }}
        >
          <p>
            <strong>{title} is unavailable — external surface offline.</strong>
          </p>
          <p className="hint">
            This panel cannot reach the external surface right now.
            {detail ? ` (${detail})` : null}
          </p>
          <button onClick={recheck} data-testid={`surface-retry-${surfaceId}`}>Retry</button>
        </div>
      )}

      {status === 'available' && embedUrl && (
        <iframe
          src={embedUrl}
          title={`${title} view`}
          data-testid={`surface-iframe-${surfaceId}`}
          style={{ width: '100%', height: '72vh', border: '1px solid rgba(128,128,128,0.35)', borderRadius: 6, background: '#fff' }}
        />
      )}
    </div>
  );
};

export default ExternalSurfacePanel;
