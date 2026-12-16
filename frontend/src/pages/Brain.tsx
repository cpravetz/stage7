import { useState } from 'react';
import { useBrainData } from './Brain/hooks/useBrainData';
import { useBrainActions } from './Brain/hooks/useBrainActions';
import { TestPromptPanel } from './Brain/components/TestPromptPanel';
import { CacheStatsPanel } from './Brain/components/CacheStatsPanel';
import { ProviderFailuresPanel } from './Brain/components/ProviderFailuresPanel';
import { ActivityLogPanel } from './Brain/components/ActivityLogPanel';
import { LogDetailModal } from './Brain/components/LogDetailModal';

const Brain = () => {
  const [prompt, setPrompt] = useState('');
  const [result, setResult] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [page, setPage] = useState(0);
  const [modalEntry, setModalEntry] = useState<import('./Brain/utils/brainHelpers').BrainLogEntry | null>(null);

  const {
    cacheStats,
    circuitBreakers,
    serviceLogsLoading,
    combinedLogs,
    providerCallCounts,
    loadServiceLogs,
  } = useBrainData();

  const { handleComplete } = useBrainActions({
    setResult,
    setLoading,
    loadServiceLogs,
  });

  return (
    <div className="page">
      <h1>Brain / LLM Layer</h1>
      <div className="grid two-col">
        <TestPromptPanel
          prompt={prompt}
          setPrompt={setPrompt}
          loading={loading}
          result={result}
          onSubmit={handleComplete}
        />
        <>
          <CacheStatsPanel cacheStats={cacheStats} />
          <ProviderFailuresPanel
            circuitBreakers={circuitBreakers}
            providerCallCounts={providerCallCounts}
          />
        </>
      </div>
      <ActivityLogPanel
        combinedLogs={combinedLogs}
        serviceLogsLoading={serviceLogsLoading}
        onRefresh={loadServiceLogs}
        page={page}
        setPage={setPage}
        onRowClick={setModalEntry}
      />
      <LogDetailModal entry={modalEntry} onClose={() => setModalEntry(null)} />
    </div>
  );
};

export default Brain;
