import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuthStore } from '../stores/authStore';
import stage7Logo from '../assets/stage7_logo.svg';
import { useHauxBackendAuth } from '../lib/hauxBackendAuth';

/**
 * The backend-owned sign-out surface Haux may frame. It clears only the stage7
 * session in this browser; it never touches Haux or another backend and never
 * redirects to Haux's origin. The explicit action avoids signing the user out
 * from a bare top-level navigation.
 */
const Logout = () => {
  const [signedOut, setSignedOut] = useState(false);
  const [error, setError] = useState<string>();
  const token = useAuthStore((s) => s.token);
  const logout = useAuthStore((s) => s.logout);
  const haux = useHauxBackendAuth('logout');

  const handleSignOut = async () => {
    setError(undefined);
    try {
      await haux.logout();
      logout();
      setSignedOut(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update Haux sign-in status. Please retry.');
    }
  };

  const alreadySignedOut = signedOut || !token;

  return (
    <div className="page login-page">
      <div className="login-card">
        <img src={stage7Logo} alt="Stage7" className="login-logo" />
        {(error || haux.error) && <div className="error-banner" role="alert">{error || haux.error}</div>}
        {alreadySignedOut ? (
          <>
            <h1>Signed out</h1>
            <p className="login-subtitle">The stage7 session in this browser is cleared.</p>
            <Link className="action-button" to={{ pathname: '/login', search: haux.search }}>Sign in again</Link>
          </>
        ) : (
          <>
            <h1>Sign out of stage7</h1>
            <p className="login-subtitle">
              This clears the stage7 session in this browser. It does not sign you out of Haux or any other service.
            </p>
            <form
              className="form"
              onSubmit={(e) => {
                e.preventDefault();
                handleSignOut();
              }}
            >
              <button type="submit" className="action-button">Sign out</button>
            </form>
          </>
        )}
      </div>
    </div>
  );
};

export default Logout;