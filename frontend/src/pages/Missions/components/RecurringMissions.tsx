import { Link } from 'react-router-dom';
import type { MissionScheduleRow } from '../../../stores/missionsStore';
import { describeMissionSchedule } from '../../../utils/missionSchedule';
import { formatTime } from '../utils/missionHelpers';

interface RecurringMissionsProps {
  recurringSchedules: MissionScheduleRow[];
  onRefresh: () => Promise<void>;
  onStop: (scheduleId: string) => Promise<void>;
}

export function RecurringMissions({ recurringSchedules, onRefresh, onStop }: RecurringMissionsProps) {
  return (
    <section className="card">
      <div className="mission-start-collapsed">
        <h2 style={{ margin: 0 }}>Recurring Missions</h2>
        <button className="secondary" onClick={() => void onRefresh()}>Refresh schedules</button>
      </div>
      {recurringSchedules.length === 0 ? (
        <p>No recurring missions are scheduled.</p>
      ) : (
        <div className="mission-schedule-list">
          {recurringSchedules.map((schedule) => (
            <div className="mission-schedule-row" key={schedule.scheduleId}>
              <div>
                <Link to={`/missions/${encodeURIComponent(`mission-${schedule.missionId}`)}`}>
                  {schedule.missionId}
                </Link>
                <div className="hint">
                  {describeMissionSchedule(schedule.cronSchedule)}
                  {schedule.assistantId ? ` · Assistant ${schedule.assistantId}` : ' · General mission'}
                  {` · Next: ${formatTime(schedule.nextRunAt)}`}
                </div>
              </div>
              <button className="danger small" onClick={() => void onStop(schedule.scheduleId)}>
                Stop schedule
              </button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
