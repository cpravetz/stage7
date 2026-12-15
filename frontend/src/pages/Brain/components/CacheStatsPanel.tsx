import { CacheStats } from '../hooks/useBrainData';

export interface CacheStatsPanelProps {
  cacheStats: CacheStats | null;
}

export const CacheStatsPanel = ({ cacheStats }: CacheStatsPanelProps) => {
  return (
    <div className="card">
      <h3>Response Cache</h3>
      {cacheStats ? (
        <div className="meta-grid">
          <div>
            <strong>Hits:</strong> {cacheStats.hits}
          </div>
          <div>
            <strong>Misses:</strong> {cacheStats.misses}
          </div>
        </div>
      ) : (
        <p>No cache stats available.</p>
      )}
    </div>
  );
};
