import { useEffect, useState } from 'react';
import { formatDuration } from '../utils/missionRoomHelpers';

export function MissionDuration({
  startedAt,
  completedAt,
  active,
  precise = false,
}: {
  startedAt: string | number;
  completedAt?: string | number;
  active: boolean;
  precise?: boolean;
}) {
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    if (!active || completedAt) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active, completedAt]);

  const startMs = typeof startedAt === 'number' ? startedAt : new Date(startedAt).getTime();
  if (!Number.isFinite(startMs)) return null;
  const endMs = completedAt !== undefined
    ? (typeof completedAt === 'number' ? completedAt : new Date(completedAt).getTime())
    : now;
  const elapsed = Math.max(0, (Number.isFinite(endMs) ? endMs : now) - startMs);
  let label = formatDuration(elapsed);
  if (precise) {
    const seconds = Math.floor(elapsed / 1000);
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor(seconds / 60) % 60;
    const remainingSeconds = seconds % 60;
    label = hours > 0
      ? `${hours}h ${minutes}m ${remainingSeconds}s`
      : minutes > 0
        ? `${minutes}m ${remainingSeconds}s`
        : `${remainingSeconds}s`;
  }

  return (
    <span>
      <strong>Duration:</strong> {label}
    </span>
  );
}

export default MissionDuration;
