import { useEffect, useState } from 'react';
import { deleteResource, postJSON, withAuthHeaders } from '../utils/api';

/**
 * The tenant's Haux connection card (OD-54 D2).
 *
 * Register / rotate / remove the tenant's connection on the hosted Haux
 * deployment with no shell and no env access: registration calls Haux with
 * the tenant's registration credential (a `hauxr_` token a Haux operator
 * mints), shows the minted hook secret exactly once, and stores everything
 * server-side (secrets in the vault, config in the tenant settings document).
 * Rotation notes Haux's grace window; removal revokes the connection so the
 * backend leaves the Watch, then clears the card.
 *
 * The tenant's own connection is the only source of push configuration:
 * a tenant that never configures one has emission disabled (no env fallback,
 * no deployment-wide default) — this card is where the connection comes
 * from.
 */

interface HauxConnectionState {
  configured: boolean;
  connectionId?: string;
  hookUrl?: string;
  hauxOrigin?: string;
}

const CONNECTION_PATH = '/api/tool-executor/haux/connection';

const labelStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 4,
};

const labelTextStyle: React.CSSProperties = {
  fontSize: 12,
  color: '#94a3b8',
  textTransform: 'uppercase',
  letterSpacing: '0.05em',
};

export default function HauxConnectionCard() {
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [connection, setConnection] = useState<HauxConnectionState | null>(null);
  const [registrationToken, setRegistrationToken] = useState('');
  const [hauxOrigin, setHauxOrigin] = useState('');
  const [displayName, setDisplayName] = useState('stage7');
  /** The minted secret, shown exactly once — never fetched again. */
  const [shownSecret, setShownSecret] = useState<string | null>(null);

  useEffect(() => {
    loadConnection();
  }, []);

  const loadConnection = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchJSONState();
      setConnection(res);
      if (res?.hauxOrigin) setHauxOrigin(res.hauxOrigin);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load the Haux connection');
    } finally {
      setLoading(false);
    }
  };

  const handleRegister = async () => {
    setBusy('register');
    setError(null);
    setNotice(null);
    setShownSecret(null);
    try {
      const res = await postJSON<{ connectionId: string; hookUrl: string; secret?: string } & Record<string, unknown>>(
        CONNECTION_PATH,
        {
          registrationToken: registrationToken.trim(),
          hauxOrigin: hauxOrigin.trim(),
          displayName: displayName.trim() || 'stage7',
        },
      );
      // The route returns the minted secret once; the card shows it until
      // dismissal and never re-fetches it.
      if (typeof res.secret === 'string') setShownSecret(res.secret);
      setRegistrationToken('');
      await loadConnection();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Registration failed');
    } finally {
      setBusy(null);
    }
  };

  const handleRotate = async () => {
    setBusy('rotate');
    setError(null);
    setNotice(null);
    setShownSecret(null);
    try {
      const res = await postJSON<{ secret?: string }>(`${CONNECTION_PATH}/rotate`, {});
      if (typeof res.secret === 'string') setShownSecret(res.secret);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Rotation failed');
    } finally {
      setBusy(null);
    }
  };

  const handleRepublish = async () => {
    setBusy('republish');
    setError(null);
    setNotice(null);
    try {
      await postJSON(`${CONNECTION_PATH}/declaration`, {});
      setNotice('Skills and their configuration were republished to Haux.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Declaration refresh failed');
    } finally {
      setBusy(null);
    }
  };

  const handleRemove = async () => {
    setBusy('remove');
    setError(null);
    setNotice(null);
    try {
      await deleteResource(CONNECTION_PATH);
      setConnection({ configured: false });
      setShownSecret(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Removal failed');
    } finally {
      setBusy(null);
    }
  };

  if (loading) {
    return (
      <div className="card">
        <h3>Haux Connection</h3>
        <p className="loading">Loading connection...</p>
      </div>
    );
  }

  return (
    <div className="card">
      <h3>Haux Connection</h3>
      <p style={{ color: '#94a3b8', fontSize: 13 }}>
        Connect this workspace to your Haux deployment so run activity appears on its
        Watch. Registration uses a registration credential a Haux operator mints for
        your tenant — no shell, no environment variables. Without a connection here,
        the deployment-level environment configuration applies, if any.
      </p>

      {error && <div className="error-banner">{error}</div>}
      {notice && <p role="status">{notice}</p>}

      {shownSecret && (
        <div
          style={{
            background: '#f59e0b22',
            color: '#f59e0b',
            border: '1px solid #f59e0b',
            borderRadius: 6,
            padding: '10px 12px',
            marginBottom: 16,
            fontSize: 13,
            wordBreak: 'break-all',
          }}
        >
          <strong>New connection secret (shown once — copy it now):</strong>
          <div style={{ marginTop: 6, fontFamily: 'monospace' }}>{shownSecret}</div>
          <div style={{ marginTop: 6, fontSize: 12 }}>
            Haux keeps accepting the previous secret for a short grace window during
            rotation; pushes need no reconfiguration.
          </div>
          <button style={{ marginTop: 8 }} onClick={() => setShownSecret(null)}>I&apos;ve saved it</button>
        </div>
      )}

      {connection?.configured ? (
        <>
          <div style={{ fontSize: 13, color: '#94a3b8', marginBottom: 12 }}>
            <div><strong style={{ color: '#e2e8f0' }}>Connection</strong> {connection.connectionId}</div>
            <div style={{ wordBreak: 'break-all' }}>
              <strong style={{ color: '#e2e8f0' }}>Hook URL</strong> {connection.hookUrl}
            </div>
            {connection.hauxOrigin && (
              <div><strong style={{ color: '#e2e8f0' }}>Haux origin</strong> {connection.hauxOrigin}</div>
            )}
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button onClick={handleRepublish} disabled={busy !== null}>
              {busy === 'republish' ? 'Republishing...' : 'Republish skills'}
            </button>
            <button onClick={handleRotate} disabled={busy !== null}>
              {busy === 'rotate' ? 'Rotating...' : 'Rotate secret'}
            </button>
            <button onClick={handleRemove} disabled={busy !== null} className="danger">
              {busy === 'remove' ? 'Removing...' : 'Remove connection'}
            </button>
          </div>
          <p style={{ color: '#94a3b8', fontSize: 12, marginTop: 8 }}>
            Republish after upgrading stage7 to refresh skill names, inputs and configuration in Haux without rotating the connection secret.
          </p>
          <p style={{ color: '#94a3b8', fontSize: 12, marginTop: 8 }}>
            Removing revokes the connection&apos;s key on Haux: pushes stop and the backend
            leaves the Watch immediately. The connection&apos;s record stays on Haux so its
            past events stay attributable.
          </p>
        </>
      ) : (
        <form className="form" onSubmit={(e) => { e.preventDefault(); handleRegister(); }}>
          <label style={{ ...labelStyle, marginTop: 8 }}>
            <span style={labelTextStyle}>Registration credential (hauxr_…)</span>
            <input
              type="password"
              placeholder="Minted by a Haux operator for this tenant"
              value={registrationToken}
              onChange={(e) => setRegistrationToken(e.target.value)}
              autoComplete="off"
            />
          </label>
          <label style={{ ...labelStyle, marginTop: 8 }}>
            <span style={labelTextStyle}>Haux origin</span>
            <input
              type="text"
              placeholder="https://haux.example.com"
              value={hauxOrigin}
              onChange={(e) => setHauxOrigin(e.target.value)}
            />
          </label>
          <label style={{ ...labelStyle, marginTop: 8 }}>
            <span style={labelTextStyle}>Display name</span>
            <input
              type="text"
              placeholder="stage7"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
            />
          </label>
          <div style={{ marginTop: 12 }}>
            <button type="submit" disabled={busy !== null || !registrationToken.trim() || !hauxOrigin.trim()}>
              {busy === 'register' ? 'Registering...' : 'Register connection'}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

/** The GET shape; a failed read renders as unconfigured with the error shown. */
async function fetchJSONState(): Promise<HauxConnectionState> {
  const res = await fetch(CONNECTION_PATH, withAuthHeaders({ cache: 'no-store' }));
  if (!res.ok) throw new Error(`API error: ${res.status} for ${CONNECTION_PATH}`);
  return (await res.json()) as HauxConnectionState;
}
