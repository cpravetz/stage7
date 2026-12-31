import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuthStore } from '../stores/authStore';
import stage7Logo from '../assets/stage7_logo.svg';
import { useHauxBackendAuth } from '../lib/hauxBackendAuth';

/** True when this document lives inside another browsing context (Haux frames
 * the backend sign-in page). window.top access can throw for a cross-origin
 * parent; treat that as framed. */
function isFramed(): boolean {
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

const Login = () => {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [signedIn, setSignedIn] = useState(false);
  const login = useAuthStore((s) => s.login);
  const navigate = useNavigate();
  const framed = isFramed();
  const haux = useHauxBackendAuth('session');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      await login(email, password);
      if (framed) {
        // Stay on the dedicated sign-in page inside the frame and offer the
        // app in a new tab. Navigating the frame into the app shell is not a
        // sign-in surface and can run into the backend's framing/CSP.
        setSignedIn(true);
      } else {
        navigate('/');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Login failed');
    } finally {
      setLoading(false);
    }
  };

  if (signedIn) {
    return (
      <div className="page login-page">
        <div className="login-card">
          <img src={stage7Logo} alt="Stage7" className="login-logo" />
          <h1>Signed in to stage7</h1>
          <p className="login-subtitle">You can open stage7 now. This window stays on the sign-in page until you choose to open it.</p>
          {haux.error && <div className="error-banner" role="alert">{haux.error}</div>}
          <button
            type="button"
            className="action-button"
            onClick={() => { window.location.href = '/'; }}
          >
            Open stage7
          </button>
          <p className="login-footer">
            <Link to={{ pathname: '/logout', search: haux.search }}>Sign out</Link>
            {' · '}
            <a href="/" target="_blank" rel="noopener">Open in a new tab</a>
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="page login-page">
      <div className="login-card">
        <img src={stage7Logo} alt="Stage7" className="login-logo" />
        <h1>stage7</h1>
        <p className="login-subtitle">Entity-Centric Agent Platform</p>
        {error && <div className="error-banner" role="alert">{error}</div>}
        {haux.error && <div className="error-banner" role="alert">{haux.error}</div>}
        <form onSubmit={handleSubmit} className="form">
          <input
            type="email"
            placeholder="Email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
          />
          <input
            type="password"
            placeholder="Password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
          <button type="submit" disabled={loading}>
            {loading ? 'Signing in...' : 'Sign In'}
          </button>
        </form>
        <p className="login-footer">
          Don't have an account? <Link to="/register">Sign up</Link>
        </p>
      </div>
    </div>
  );
};

export default Login;
