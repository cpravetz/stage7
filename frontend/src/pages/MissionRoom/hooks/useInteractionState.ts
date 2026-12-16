import { useEffect, useState } from 'react';
import { fetchJSON } from '../../../utils/api';
import type { PendingInteraction } from '../utils/missionRoomHelpers';

export function useInteractionState(pendingInteraction: PendingInteraction | undefined) {
  const [interactionSubmitting, setInteractionSubmitting] = useState(false);
  const [interactionConfigurationReady, setInteractionConfigurationReady] = useState(false);
  const [interactionCredentials, setInteractionCredentials] = useState<Record<string, string>>({});
  const [interactionResponse, setInteractionResponse] = useState('');
  const [dismissedInteractionKey, setDismissedInteractionKey] = useState<string | null>(null);
  const [permissionScope, setPermissionScope] = useState('');
  const [tools, setTools] = useState<Array<{ id: string; name: string }>>([]);
  const [toolsLoaded, setToolsLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const data = await fetchJSON<{ tools: Array<{ id: string; name: string }> }>('/api/tool-executor/tools');
        if (!cancelled) setTools((data.tools || []).filter((t) => !t.id.startsWith('skill-')));
      } catch {
        if (!cancelled) setTools([]);
      } finally {
        if (!cancelled) setToolsLoaded(true);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const pendingInteractionKey = pendingInteraction
    ? `${pendingInteraction.phaseId || ''}:${pendingInteraction.taskId || ''}:${pendingInteraction.requestId || ''}:${pendingInteraction.question || ''}`
    : null;

  useEffect(() => {
    setInteractionConfigurationReady(false);
    setInteractionCredentials({});
    setInteractionResponse('');
  }, [pendingInteraction?.taskId, pendingInteraction?.question, pendingInteraction?.requestId]);

  return {
    interactionSubmitting,
    setInteractionSubmitting,
    interactionConfigurationReady,
    setInteractionConfigurationReady,
    interactionCredentials,
    setInteractionCredentials,
    interactionResponse,
    setInteractionResponse,
    dismissedInteractionKey,
    setDismissedInteractionKey,
    permissionScope,
    setPermissionScope,
    tools,
    toolsLoaded,
    pendingInteractionKey,
  };
}
