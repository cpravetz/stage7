import type { Dispatch, SetStateAction } from 'react';
import type { FeedEvent } from '../../../stores/feedStore';
import type { Plan, Tab } from '../utils/missionRoomHelpers';

export interface MissionTabsProps {
  tab: Tab;
  setTab: Dispatch<SetStateAction<Tab>>;
  artifactCount: number;
  plan: Plan | null;
  conversationEvents: FeedEvent[];
  timelineEvents: FeedEvent[];
}

export function MissionTabs({
  tab,
  setTab,
  artifactCount,
  plan,
  conversationEvents,
  timelineEvents,
}: MissionTabsProps) {
  return (
      <div className="entity-tabs">
        {(['conversation', 'timeline', 'plan', 'artifacts', 'agents'] as Tab[]).map((t) => (
          <button
            key={t}
            className={tab === t ? 'tab active' : 'tab'}
            onClick={() => setTab(t)}
          >
            {t.charAt(0).toUpperCase() + t.slice(1)}
            {t === 'artifacts' && artifactCount > 0
              ? ` (${artifactCount})`
              : ''}
            {t === 'plan' && plan?.phases.length
              ? ` (${plan.phases.length})`
              : ''}
            {t === 'conversation' && conversationEvents.length
              ? ` (${conversationEvents.length})`
              : ''}
            {t === 'timeline' && timelineEvents.length
              ? ` (${timelineEvents.length})`
              : ''}
          </button>
        ))}
      </div>
  );
}

export default MissionTabs;
