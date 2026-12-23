import { resolveHauxOrigin } from '../lib/hauxOrigin';

/**
 * The global "Open Haux" entry point — app chrome, outside any assistant's
 * page. Opens the Haux Watch in a new tab at the configured origin; there is
 * no per-assistant embed anymore (OD-53 D5). When no origin is configured,
 * the item renders muted with the fix named, never as a dead link.
 */
const OpenHauxNavItem = () => {
  const { origin, watchUrl } = resolveHauxOrigin(import.meta.env.HAUX_ORIGIN as string | undefined);

  if (!watchUrl) {
    return (
      <span className="nav-item nav-item-disabled" title="Set HAUX_ORIGIN and rebuild to enable (docs/HAUX_INTEGRATION.md)">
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
