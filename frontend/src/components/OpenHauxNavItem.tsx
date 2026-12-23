import { resolveHauxOrigin, useHauxOrigin } from '../lib/hauxOrigin';

/**
 * The global "Open Haux" entry point — app chrome, outside any assistant's
 * page. Opens the Haux Watch in a new tab at the configured origin; there is
 * no per-assistant embed anymore (OD-53 D5). The origin is the tenant's
 * runtime config first (OD-54 D2), the build-time HAUX_ORIGIN define second;
 * when neither is configured, the item renders muted with the fix named,
 * never as a dead link.
 */
const OpenHauxNavItem = () => {
  const origin = useHauxOrigin();
  const { watchUrl } = resolveHauxOrigin(origin);

  if (!watchUrl) {
    return (
      <span className="nav-item nav-item-disabled" title="Configure a Haux connection in Settings, or set HAUX_ORIGIN and rebuild (docs/HAUX_INTEGRATION.md)">
        <span className="nav-icon">👁️</span>
        <span className="nav-label">Open Haux</span>
      </span>
    );
  }

  return (
    <a
      className="nav-item"
      href={watchUrl}
      target="_blank"
      rel="noreferrer"
      title={`Haux Watch at ${origin}`}
    >
      <span className="nav-icon">👁️</span>
      <span className="nav-label">Open Haux</span>
    </a>
  );
};

export default OpenHauxNavItem;
