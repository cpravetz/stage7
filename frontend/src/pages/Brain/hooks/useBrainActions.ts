import { useCallback } from 'react';
import { postJSON } from '../../../utils/api';
import { useSpendLimitStore } from '../../../stores/spendLimitStore';
import { useAuthStore } from '../../../stores/authStore';
import { tokenUserId } from '../../../utils/tokenUserId';

export interface UseBrainActionsOptions {
  setResult: (result: string | null) => void;
  setLoading: (loading: boolean) => void;
  loadServiceLogs: () => void;
}

export const useBrainActions = ({
  setResult,
  setLoading,
  loadServiceLogs,
}: UseBrainActionsOptions) => {
  const recordSpendRefusal = useSpendLimitStore((s) => s.recordRefusalFromError);
  const clearSpendRefusal = useSpendLimitStore((s) => s.clearRefusal);
  const token = useAuthStore((s) => s.token);
  const userId = useAuthStore((s) => s.user?.id ?? tokenUserId(s.token));

  const handleComplete = useCallback(
    async (e: React.FormEvent, prompt: string) => {
      e.preventDefault();
      setLoading(true);
      setResult(null);
      try {
        const data = await postJSON<{ content: string; model: string; cached: boolean }>(
          '/api/brain/complete',
          userId ? { prompt, userId } : { prompt },
          token ? { headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` } } : undefined,
        );
        clearSpendRefusal();
        setResult(data.content || '');
        loadServiceLogs();
      } catch (err: unknown) {
        recordSpendRefusal(err);
        setResult(`Error: ${err instanceof Error ? err.message : String(err)}`);
        loadServiceLogs();
      } finally {
        setLoading(false);
      }
    },
    [userId, token, setLoading, setResult, clearSpendRefusal, recordSpendRefusal, loadServiceLogs]
  );

  return { handleComplete };
};
