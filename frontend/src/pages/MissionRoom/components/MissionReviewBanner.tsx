import type { MissionDetail } from '../../../stores/missionsStore';
import { missionReviewMessage } from '../../../utils/missionEvents';
import type { PendingInteraction, Plan } from '../utils/missionRoomHelpers';

export interface MissionReviewBannerProps {
  detail: MissionDetail | undefined;
  plan: Plan | null;
  pendingInteraction: PendingInteraction | undefined;
}

export function MissionReviewBanner({ detail, plan, pendingInteraction }: MissionReviewBannerProps) {
  if (!detail || detail.status !== 'awaiting_review' || pendingInteraction || (detail.output?.outputs?.status === 'awaiting_clarification' && plan?.requiresClarification)) {
    return null;
  }
  return (
          <section className="warning-banner" aria-label="Mission review">
            <p style={{ whiteSpace: 'pre-wrap' }}>
              {missionReviewMessage({
                gaps: detail.output?.outputs?.gaps,
                reason: detail.output?.outputs?.reason,
                reviewStatus: detail.output?.outputs?.status,
              })}
            </p>
          </section>
  );
}

export default MissionReviewBanner;
