import type { MissionDetail } from '../../../stores/missionsStore';
import { friendlyMissionError } from '../../../utils/missionEvents';

export interface ErrorBannersProps {
  detailError: string | null | undefined;
  detailIdentityMismatch: boolean;
  detail: MissionDetail | undefined;
}

export function ErrorBanners({ detailError, detailIdentityMismatch, detail }: ErrorBannersProps) {
  return (
    <>
      {detailError && <div className="error-banner">{detailError}</div>}
      {detailIdentityMismatch && (
        <div className="error-banner">Mission details did not match this room. Refresh the room to retry.</div>
      )}
      {detail?.eventsLoadError && (
        <div className="error-banner">Could not load mission history: {detail.eventsLoadError}</div>
      )}
      {detail?.status === 'failed' && detail?.error && (
        <div className="error-banner">Mission failed: {friendlyMissionError(detail.error)}</div>
      )}
    </>
  );
}

export default ErrorBanners;
