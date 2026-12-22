import { useHauxEmbed } from './useHauxEmbed';

/**
 * EntityWorkspace "Haux" tab: embeds the Haux Watch client (EMBED protocol v1)
 * in an iframe. Every state is explicit — unconfigured, unavailable (with a
 * link-out), connecting, connected — never a blank frame or a console-only
 * failure. Embed auth is phase 1 (Haux's own sign-in state renders in-frame);
 * the RS256 token exchange is future work.
 */
export const HauxPanel = () => {
  const { status, origin, iframeSrc, embedHeight, retry, iframeRef } = useHauxEmbed();

  return (
    <div className="card">
      <h3>Haux</h3>
      {status === 'unconfigured' && (
        <div>
          <p className="muted">
            Haux integration is not configured on this deployment, so the Watch view
            cannot be embedded here.
          </p>
          <p className="muted">
            Set <code>VITE_HAUX_ORIGIN</code> to your Haux deployment&rsquo;s origin
            (for example <code>http://localhost:5173</code>) and restart the frontend.
            See <code>docs/HAUX_INTEGRATION.md</code>.
          </p>
        </div>
      )}
      {status === 'unavailable' && origin && (
        <div>
          <p className="muted">
            Haux isn&rsquo;t reachable at <code>{origin}</code> — the Watch view did not
            load. It may be down; you can open it directly instead.
          </p>
          <div className="button-row">
            <a href={origin} target="_blank" rel="noreferrer" className="button-as-link">
              Open Haux in a new tab
            </a>
            <button className="secondary" onClick={retry}>
              Retry
            </button>
          </div>
        </div>
      )}
      {status === 'connecting' && (
        <p className="muted">Connecting to Haux Watch at {origin}…</p>
      )}
      {status === 'connected' && (
        <p className="muted">Connected to Haux Watch{origin ? ` at ${origin}` : ''}.</p>
      )}
      {iframeSrc && status !== 'unavailable' && (
        <iframe
          ref={iframeRef}
          src={iframeSrc}
          title="Haux Watch"
          style={{
            width: '100%',
            height: embedHeight ? `${embedHeight}px` : 600,
            border: '1px solid var(--border, #ddd)',
            borderRadius: 4,
            marginTop: 8,
          }}
        />
      )}
    </div>
  );
};
