import type { FeedEvent } from '../../../stores/feedStore';
import { iconForType } from '../utils/missionRoomHelpers';

export interface TimelineTabProps {
  timelineEvents: FeedEvent[];
}

export function TimelineTab({ timelineEvents }: TimelineTabProps) {
  return (
        <div className="card" style={{ display: 'flex', gap: 12 }}>
          <div style={{ flex: 1 }}>
            <h3>Mission Timeline</h3>
            <p className="muted" style={{ fontSize: '12px', marginBottom: '12px' }}>
              Lifecycle milestones: mission start/complete, phase approvals, and task outcomes.
            </p>
            {timelineEvents.length === 0 ? (
              <div className="empty-state">No lifecycle events recorded yet.</div>
            ) : (
              <ul className="timeline">
                {timelineEvents.map((evt) => (
                  <li key={evt.id} className={`timeline-item ${evt.type}`}>
                    <span className="timeline-icon">{iconForType(String(evt.type))}</span>
                    <div className="timeline-body">
                      <div className="timeline-meta">
                        <strong>{String(evt.type)}</strong>
                        <span className="muted">
                          {evt.timestamp
                            ? new Date(evt.timestamp).toLocaleString()
                            : ''}
                        </span>
                      </div>
                      <div>{evt.message}</div>
                       {evt.metadata && Object.keys(evt.metadata).length > 0 && (
                         <div className="muted" style={{ fontSize: '11px', marginTop: '4px' }}>
                           {Object.entries(evt.metadata)
                             .filter(([k, v]) => v !== null && v !== undefined && !k.startsWith('_'))
                             .map(([k, v]) => {
                               const label = k.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ');
                               const val = typeof v === 'string' ? v : JSON.stringify(v);
                               const displayVal = val.length > 80 ? `${val.slice(0, 79)}…` : val;
                               return <span key={k} style={{ marginRight: '12px' }}>{label}: {displayVal}</span>;
                             })}
                         </div>
                       )}
                    </div>
                  </li>
                ))}
              </ul>
)}
          </div>
        </div>
  );
}

export default TimelineTab;
