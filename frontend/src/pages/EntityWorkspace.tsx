import { useEffect, useState, useRef, useMemo } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useEntityStore, Entity } from '../stores/entityStore';
import { useFeedStore } from '../stores/feedStore';
import { useMissionsStore } from '../stores/missionsStore';
import { useAssistantViewStore, type TabKey } from '../stores/assistantViewStore';
import { fetchJSON, postJSON, putJSON } from '../utils/api';
import { OverviewPanel } from '../panels/OverviewPanel';
import { ToolsPanel } from '../panels/ToolsPanel';
import { ConfigurationPanel } from '../panels/ConfigurationPanel';
import { MemoryPanel } from '../panels/MemoryPanel';
import { MissionsPanel } from '../panels/MissionsPanel';
import { HITLPanel } from '../panels/HITLPanel';
import { LiveFeedPanel } from '../components/LiveFeedPanel';
import { ToolBinding, HITLApproval, ToolCatalogEntry, EntityToolWithManifest } from '../types/workspace';
import { getToolInputSchema, getInitialInputValues } from '../utils/workspaceHelpers';
import type { MissionRecurrence } from '../components/MissionRecurrenceOptions';

const EntityWorkspace = () => {
  const { id: entityId } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { entities, selectedEntity, fetchEntity, selectEntity } = useEntityStore();
  const events = useFeedStore((s) => s.events);
  const connected = useFeedStore((s) => s.connected);

  const entity: Entity | null = selectedEntity || entities.find((e) => e.id === entityId) || null;
  // Declared before the state hooks so the lazy initializer below can read it.

  // Global view state store
  const viewModel = useAssistantViewStore((s) => s.getOrCreate(entityId || ''));
  const setViewModelField = useAssistantViewStore((s) => s.setField);
  const activeTab = viewModel.activeTab ?? 'overview';
  const setActiveTab = (tab: TabKey) => setViewModelField(entityId || '', 'activeTab', tab);


  const [missionInput, setMissionInput] = useState('');
  const [missionRecurrence, setMissionRecurrence] = useState<MissionRecurrence | null>(null);
  const [running, setRunning] = useState(false);
  const [optimisticMissions, setOptimisticMissions] = useState<Array<{ missionId: string; status: string; timestamp: string; output?: string }>>([]);
  const missions = useMissionsStore((s) => s.missions);
  const missionsLoaded = useMissionsStore((s) => s.missionsLoaded);
  const fetchMissions = useMissionsStore((s) => s.fetchMissions);
  const recurringSchedules = useMissionsStore((s) => s.recurringSchedules);
  const fetchRecurringSchedules = useMissionsStore((s) => s.fetchRecurringSchedules);
  const [toolBindings, setToolBindings] = useState<ToolBinding[]>([]);
  const [availableSkills, setAvailableSkills] = useState<Array<{ id: string; key?: string; name: string; description: string; inputSchema?: Record<string, unknown>; configSchema?: Record<string, unknown>; manifest?: Record<string, unknown>; triggers?: Array<Record<string, unknown>>; outputSchema?: Record<string, unknown> }>>([]);
  const [availableTools, setAvailableTools] = useState<Array<{ id: string; name: string; description: string }>>([]);
  const [hitlApprovals, setHitlApprovals] = useState<HITLApproval[]>([]);
  const [loadingApprovals, setLoadingApprovals] = useState(false);
  const [hitlActionError, setHitlActionError] = useState<string | null>(null);
  // Initialized from the entity (declared above the hooks) so the Overview
  // count and Memory panel agree on first render, before the selectedEntity
  // effect runs — no transient zero-count state.
  const [memoryContext, setMemoryContext] = useState<Record<string, unknown>>(() =>
    entity?.memory || {});
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const [editingSystemPrompt, setEditingSystemPrompt] = useState('');
  const [knowledgeEntries, setKnowledgeEntries] = useState<Array<{ id: string; title: string; content: string; source?: string }>>([]);
  const [knowledgeTitle, setKnowledgeTitle] = useState('');
  const [knowledgeContent, setKnowledgeContent] = useState('');
  const [knowledgeSource, setKnowledgeSource] = useState('');
  const [transactionGuidanceEntries, setTransactionGuidanceEntries] = useState<string[]>([]);
  const [transactionInput, setTransactionInput] = useState('');
  const [metadataConfig, setMetadataConfig] = useState<Record<string, unknown>>({});

  const runInputs = viewModel.runInputs || {};
  const setRunInputs = (updater: ((prev: Record<string, Record<string, unknown>>) => Record<string, Record<string, unknown>>) | Record<string, Record<string, unknown>>) => {
    const next = typeof updater === 'function' ? updater(runInputs) : updater;
    setViewModelField(entityId || '', 'runInputs', next);
  };

  useEffect(() => {
    if (entityId) {
      const found = entities.find((e) => e.id === entityId);
      if (found) {
        selectEntity(found);
      } else {
        fetchEntity(entityId);
      }
    }
  }, [entityId, entities, fetchEntity, selectEntity]);

  useEffect(() => {
    if (selectedEntity) {
      setToolBindings(
        (selectedEntity.tools || []).map((t) => {
          const tool = typeof t === 'string'
            ? null
            : (t as EntityToolWithManifest);
          return {
            name: typeof t === 'string' ? t : t.name,
            displayName: tool?.displayName,
            description: typeof t === 'string' ? '' : t.description || '',
            inputSchema: typeof t === 'string' ? {} : t.inputSchema || {},
            configSchema: typeof t === 'string'
              ? undefined
              : (tool?.configSchema || tool?.manifest?.configSchema) as Record<string, unknown> | undefined,
            enabled: true,
            config: typeof t === 'string' ? {} : (t.config || {}),
          };
        })
      );
      setMemoryContext(selectedEntity.memory || { context: {}, notes: 'No memory persisted yet.' });
      setEditingSystemPrompt(selectedEntity.systemPrompt || '');
      setKnowledgeEntries(selectedEntity.knowledge || []);
      setTransactionGuidanceEntries(selectedEntity.transactionGuidance || []);
      setMetadataConfig(selectedEntity.metadata || {});
    }
  }, [selectedEntity]);

  // Hydrate the mission list so missions started via this assistant (or any other
  // source) are reflected in the assistant's Missions tab, not just in the global
  // Mission UI. The global store is the source of truth; optimisticMissions only
  // covers the instant after "Run Mission" before the next poll.
  useEffect(() => {
    if (!missionsLoaded) {
      void fetchMissions();
    }
  }, [missionsLoaded, fetchMissions]);

  useEffect(() => {
    void fetchRecurringSchedules();
  }, [entityId, fetchRecurringSchedules]);

  // Clear locally-tracked missions when navigating to a different assistant.
  useEffect(() => {
    setOptimisticMissions([]);
  }, [entityId]);

  const missionHistory = useMemo(() => {
    if (!entity) return optimisticMissions;
    const fromGlobal = (missions || [])
      .filter((m) => m.assistantId === entity.id)
      .map(
        (m): { missionId: string; status: string; timestamp: string; output?: string } => ({
          missionId: m.missionId,
          status: m.status,
          timestamp:
            m.startedAt || (m.timestamp ? new Date(m.timestamp).toISOString() : new Date().toISOString()),
        }),
      );
    const seen = new Set(fromGlobal.map((m) => m.missionId));
    const extra = optimisticMissions.filter((m) => !seen.has(m.missionId));
    return [...fromGlobal, ...extra].sort((a, b) =>
      String(b.timestamp).localeCompare(String(a.timestamp)),
    );
  }, [entity, missions, optimisticMissions]);

  useEffect(() => {
    // Load general tools and skills separately. The /tools endpoint intentionally
    // excludes isSkill === true tools, so canonical skills (with their triggers,
    // input/config schemas) must be fetched from /skills; otherwise the Overview
    // Skills panel cannot tell a user-triggered skill from an automatic one and
    // shows the "automatic tool" placeholder for every skill.
    const loadCatalog = async () => {
      let tools: ToolCatalogEntry[] = [];
      let skills: ToolCatalogEntry[] = [];
      try {
        const [toolsRes, skillsRes] = await Promise.all([
          fetchJSON<{ tools: ToolCatalogEntry[] }>('/api/tool-executor/tools'),
          fetchJSON<{ skills: ToolCatalogEntry[] }>('/api/tool-executor/skills').catch(() => ({ skills: [] as ToolCatalogEntry[] })),
        ]);
        tools = toolsRes.tools || [];
        skills = skillsRes.skills || [];
      } catch {
        setAvailableSkills([]);
        setAvailableTools([]);
        return;
      }

      const lowerOrderIds = new Set<string>();
      for (const t of [...tools, ...skills]) {
        const lower = (t.manifest?.lowerOrderTools as string[] | undefined) || [];
        for (const id of lower) if (id) lowerOrderIds.add(id);
      }

      const isSkillTool = (tool: ToolCatalogEntry): boolean => {
        if (tool.isSkill === true) return true;
        if (tool.isSkill === false) return false;
        const triggers = tool.triggers as Array<{ kind: string }> || [];
        return triggers.some((t) => t.kind === 'user') && !lowerOrderIds.has(tool.id);
      };

      // Merge skills derived from /tools (runtime tools with user triggers) with
      // the canonical skills from /skills. Canonical skills win on id collision.
      const skillMap = new Map<string, ToolCatalogEntry>();
      for (const t of tools) {
        if (isSkillTool(t)) skillMap.set(t.id, t);
      }
      for (const t of skills) {
        skillMap.set(t.id, t);
      }

      setAvailableSkills([...skillMap.values()].map((t) => ({
        id: t.id,
        key: t.id,
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
        configSchema: (t.manifest?.configSchema || t.configSchema) as Record<string, unknown> | undefined,
        manifest: t.manifest,
        triggers: t.triggers,
        outputSchema: (t.manifest?.outputSchema || (t as { outputSchema?: Record<string, unknown> }).outputSchema) as Record<string, unknown> | undefined,
      })));
      // Exclude both top-level skills and lower-order (helper) tools from the Available tools list
      setAvailableTools(tools.filter((t) => !isSkillTool(t) && !lowerOrderIds.has(t.id)).map((t) => ({ id: t.id, name: t.name, description: t.description })));
    };
    void loadCatalog();
  }, []);

  useEffect(() => {
    if (availableSkills.length === 0) return;
    setToolBindings((previous) => {
      const normalized: ToolBinding[] = [];
      let changed = false;
      for (const tool of previous) {
        const legacyName = /application\s*&\s*recruiter\s+outreach\s+manager/i.test(tool.displayName || tool.name);
        const lookupName = legacyName ? 'career-governed-application-outreach-manager' : tool.name;
        const skill = availableSkills.find((candidate) => candidate.id === lookupName || candidate.name === lookupName);
        const name = skill?.id || tool.name;
        const displayName = skill?.name || tool.displayName || '';
        const description = tool.description || skill?.description || '';
        const inputSchema = tool.inputSchema && Object.keys(getToolInputSchema(tool, availableSkills)).length > 0
          ? tool.inputSchema
          : skill?.inputSchema || tool.inputSchema || { type: 'object', properties: {} };
        const configSchema = tool.configSchema || skill?.configSchema;
        if (name !== tool.name || displayName !== tool.displayName || description !== tool.description || inputSchema !== tool.inputSchema || configSchema !== tool.configSchema) {
          changed = true;
        }
        if (!normalized.some((existing) => existing.name === name)) {
          normalized.push({ ...tool, name, displayName, description, inputSchema, configSchema });
        } else {
          changed = true;
        }
      }
      return changed ? normalized : previous;
    });
  }, [availableSkills, toolBindings]);

  useEffect(() => {
    setRunInputs((prev) => {
      const next = { ...prev };
      toolBindings.forEach((tb) => {
        if (!next[tb.name]) {
          next[tb.name] = getInitialInputValues(getToolInputSchema(tb, availableSkills));
        }
      });
      return next;
    });
  }, [toolBindings]);

  // Agents are ephemeral and mission-scoped; redirect to Missions if an agent entity is requested.
  useEffect(() => {
    if (entity && entity.type === 'agent') {
      navigate('/missions');
    }
  }, [entity, navigate]);

  const runMission = async () => {
    if (!entity || !missionInput.trim()) return;
    setRunning(true);
    setError(null);
    try {
      const missionId = `${Date.now()}`;
      const data = await postJSON<{ status: string; output?: string }>('/api/temporal/missions', {
        missionId,
        prompt: missionInput,
        tenantId: entity.tenantId,
        assistantId: entity.id,
        ...(missionRecurrence ? { recurrence: missionRecurrence } : {}),
        contextChunks: [],
        metadata: {
          toolBindings: toolBindings.filter((t) => t.enabled).map((t) => t.name),
          knowledge: knowledgeEntries,
          transactionGuidance: transactionGuidanceEntries,
        },
      });
      setOptimisticMissions((prev) => [
        { missionId, status: data.status || 'running', timestamp: new Date().toISOString(), output: data.output },
        ...prev,
      ]);
      void fetchMissions();
      setMissionInput('');
      setMissionRecurrence(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Mission failed');
    } finally {
      setRunning(false);
    }
  };

  const stopRecurringMission = async (scheduleId: string) => {
    try {
      await postJSON(`/api/temporal/missions/recurring/${encodeURIComponent(scheduleId)}/stop`, {});
      await fetchRecurringSchedules();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to stop recurring mission');
    }
  };

  const toggleToolBinding = (toolName: string) => {
    setToolBindings((prev) => {
      const nb = prev.map((t) => (t.name === toolName ? { ...t, enabled: !t.enabled } : t));
      scheduleSave(nb);
      return nb;
    });
  };

  const removeCustomTool = (toolName: string) => {
    setToolBindings((prev) => {
      const nb = prev.filter((t) => t.name !== toolName);
      scheduleSave(nb);
      return nb;
    });
  };

  const addKnowledgeEntry = () => {
    if (!knowledgeTitle.trim() || !knowledgeContent.trim()) return;
    setKnowledgeEntries((prev) => [
      ...prev,
      {
        id: `knowledge-${Date.now()}`,
        title: knowledgeTitle.trim(),
        content: knowledgeContent.trim(),
        source: knowledgeSource.trim() || undefined,
      },
    ]);
    setKnowledgeTitle('');
    setKnowledgeContent('');
    setKnowledgeSource('');
  };

  const removeKnowledgeEntry = (idx: number) => {
    setKnowledgeEntries((prev) => prev.filter((_, i) => i !== idx));
  };

  const addTransactionGuidance = () => {
    if (!transactionInput.trim()) return;
    setTransactionGuidanceEntries((prev) => [...prev, transactionInput.trim()]);
    setTransactionInput('');
  };

  const removeTransactionGuidance = (idx: number) => {
    setTransactionGuidanceEntries((prev) => prev.filter((_, i) => i !== idx));
  };

  // Manual save (explicit user action) should force persistence even if the
  // client currently has no discovered skills. Autosave/scheduled saves must be
  // more conservative to avoid overwriting a valid persisted tool list when the
  // tool registry failed to load (e.g., due to 304/cache issues).
  const saveConfiguration = async () => {
    return saveConfigurationWithBindings(undefined, { force: true });
  };

  const saveConfigurationWithBindings = async (bindings?: ToolBinding[], options?: { force?: boolean; memoryOverride?: Record<string, unknown> }) => {
    if (!entity) return;
    const tbs = bindings || toolBindings;
    setSaving(true);
    setSaveError(null);

    // If the client couldn't discover any skills (availableSkills empty) and
    // this is not a forced/manual save, skip the autosave to avoid persisting an
    // empty tools array that would overwrite a correct persisted state.
    if (!options?.force && availableSkills.length === 0) {
      setSaveError('Autosave skipped: no skills discovered (transient tool registry failure)');
      setSaving(false);
      return;
    }

    try {
      const computedTools = tbs.filter((t) => t.enabled).map((t) => ({
        name: t.name,
        displayName: t.displayName,
        description: t.description,
        inputSchema: t.inputSchema || { type: 'object', properties: {} },
        config: t.config || {},
        configSchema: t.configSchema,
      }));

      // If computedTools is empty but the persisted assistant already has tools
      // (and this is not a forced/manual save), do not overwrite the persisted
      // tools list with an empty one. This prevents the autosave corruption
      // observed in production.
      if (!options?.force && computedTools.length === 0 && Array.isArray(entity.tools) && entity.tools.length > 0) {
        setSaveError('Autosave skipped: would overwrite existing persisted tools with an empty list');
        setSaving(false);
        return;
      }

      const updates = {
        systemPrompt: editingSystemPrompt,
        knowledge: knowledgeEntries,
        transactionGuidance: transactionGuidanceEntries,
        tools: computedTools,
        metadata: metadataConfig,
        // Memory panel edits (Update Timestamp / Clear Memory) must survive
        // refetch; the blob is the wrapper shape the panels render from.
        // The debounced autosave path passes the freshest value via
        // memoryOverride because the memoryContext captured here would be
        // stale by the time the timer fires.
        memory: options?.memoryOverride ?? memoryContext,
      };
      await putJSON(`/api/workers/assistants/${encodeURIComponent(entity.id)}`, updates);
      setSaveError(null);
      await fetchEntity(entity.id);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Failed to save configuration');
    } finally {
      setSaving(false);
    }
  };

  // Debounced save helper: schedule save for updated bindings
  const saveTimerRef = useRef<number | null>(null);
  const scheduleSave = (bindings?: ToolBinding[], memoryOverride?: Record<string, unknown>) => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
    }
    saveTimerRef.current = window.setTimeout(() => {
      // Autosave should be conservative; do not force.
      saveConfigurationWithBindings(bindings, { force: false, memoryOverride }).catch(() => {});
      saveTimerRef.current = null;
    }, 700) as unknown as number;
  };

  // Memory panel edits (Update Timestamp / Clear Memory) have no other
  // save trigger: bind the state update to the debounced autosave so the
  // edit persists. The freshest value rides along as memoryOverride.
  const updateMemoryContext = (value: Record<string, unknown>) => {
    setMemoryContext(value);
    scheduleSave(undefined, value);
  };

  const handleHITLAction = async (approvalId: string, action: 'approved' | 'rejected') => {
    const approval = hitlApprovals.find((a) => a.id === approvalId);
    if (!approval) return;
    setHitlActionError(null);
    try {
      if (action === 'approved') {
        await postJSON(`/api/artifacts/missions/${encodeURIComponent(approval.missionId)}/phases/${encodeURIComponent(approval.phaseId)}/approve`, {
          approvedBy: entity?.id || 'user',
        });
      } else {
        await postJSON(`/api/artifacts/missions/${encodeURIComponent(approval.missionId)}/phases/${encodeURIComponent(approval.phaseId)}/reject`, {
          reason: 'Rejected from assistant workspace',
          rejectedBy: entity?.id || 'user',
        });
      }
      setHitlApprovals((prev) => prev.filter((a) => a.id !== approvalId));
    } catch (err) {
      console.error('Approval action failed', err);
      setHitlActionError(err instanceof Error ? err.message : 'Approval action failed');
    }
  };

  const loadApprovals = async () => {
    setLoadingApprovals(true);
    try {
      const data = await fetchJSON<{
        approvals: Array<{
          missionId: string;
          phaseId: string;
          question: string;
          phaseName?: string;
          assistantId?: string;
        }>;
      }>('/api/artifacts/missions/approvals');
      const workflowIdMap = (data.approvals || []).reduce<Record<string, string>>((acc, a) => {
        acc[a.missionId] = a.missionId; //.startsWith('mission-') ? a.missionId : `mission-${a.missionId}`;
        return acc;
      }, {});
      setHitlApprovals(
        (data.approvals || [])
          .filter((a) => !entity?.id || a.assistantId === entity.id)
          .map((a) => ({
            id: `${a.missionId}:${a.phaseId}`,
            missionId: a.missionId,
            phaseId: a.phaseId,
            action: a.question || a.phaseName || 'Approval required',
            status: 'pending' as const,
            requestedAt: new Date().toISOString(),
            assistantId: a.assistantId,
            workflowId: workflowIdMap[a.missionId],
          })),
      );
    } catch {
      setHitlApprovals([]);
    } finally {
      setLoadingApprovals(false);
    }
  };

  useEffect(() => {
    if (activeTab === 'hitl') loadApprovals();
  }, [activeTab]);

  
  if (!entity) {
    return (
      <div className="page">
        <h1>Loading assistant…</h1>
        <div className="loading">Loading entity...</div>
      </div>
    );
  }

  const entityTabs = ['overview', 'tool-settings', 'configuration', 'memory', 'missions', 'hitl'] as const;

  return (
    <div className="page entity-workspace">
      {error && (
        <div className="error-banner">
          <span>{error}</span>
          <button onClick={() => setError(null)} className="close-btn" aria-label="Dismiss error">&times;</button>
        </div>
      )}

      <div className="entity-header">
        <div>
          <h1>{entity.name}</h1>
          <span className={`badge ${entity.status}`}>{entity.status}</span>
          <span className="badge">{entity.type}</span>
          {entity.metadata && typeof (entity.metadata as Record<string, unknown>).category !== 'undefined' && (
            <span className="badge info">{String((entity.metadata as Record<string, unknown>).category)}</span>
          )}
          <span className="badge active">Active</span>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <button className="secondary" onClick={() => navigate('/')}>Back to Dashboard</button>
        </div>
      </div>

      <div className="entity-tabs">
        {entityTabs.map((tab) => (
          <button
            key={tab}
            className={activeTab === tab ? 'tab active' : 'tab'}
            onClick={() => setActiveTab(tab)}
          >
            {tab === 'hitl' ? 'Human Review' : tab === 'tool-settings' ? 'Skill Settings' : tab.charAt(0).toUpperCase() + tab.slice(1)}
          </button>
        ))}
      </div>

      <div className="entity-content">
        {activeTab === 'overview' && (
          <OverviewPanel
            entity={entity}
            toolBindings={toolBindings}
            availableSkills={availableSkills}
            knowledgeEntries={knowledgeEntries}
            transactionGuidanceEntries={transactionGuidanceEntries}
            memoryContext={memoryContext}
            missionInput={missionInput}
            setMissionInput={setMissionInput}
            recurrence={missionRecurrence}
            setRecurrence={setMissionRecurrence}
            recurringMissions={recurringSchedules.filter((schedule) => schedule.assistantId === entity.id)}
            stopRecurringMission={stopRecurringMission}
            running={running}
            runMission={runMission}
          />
        )}

        {activeTab === 'tool-settings' && (
          <ToolsPanel
            toolBindings={toolBindings}
            availableTools={availableTools}
            availableSkills={availableSkills}
            saving={saving}
            saveError={saveError}
            saveConfiguration={saveConfiguration}
            toggleToolBinding={toggleToolBinding}
            removeCustomTool={removeCustomTool}
            scheduleSave={scheduleSave}
            entity={entity}
          />
        )}

        {activeTab === 'configuration' && (
          <ConfigurationPanel
            editingSystemPrompt={editingSystemPrompt}
            setEditingSystemPrompt={setEditingSystemPrompt}
            transactionGuidanceEntries={transactionGuidanceEntries}
            transactionInput={transactionInput}
            setTransactionInput={setTransactionInput}
            addTransactionGuidance={addTransactionGuidance}
            removeTransactionGuidance={removeTransactionGuidance}
            knowledgeEntries={knowledgeEntries}
            knowledgeTitle={knowledgeTitle}
            setKnowledgeTitle={setKnowledgeTitle}
            knowledgeContent={knowledgeContent}
            setKnowledgeContent={setKnowledgeContent}
            knowledgeSource={knowledgeSource}
            setKnowledgeSource={setKnowledgeSource}
            addKnowledgeEntry={addKnowledgeEntry}
            removeKnowledgeEntry={removeKnowledgeEntry}
            metadataConfig={metadataConfig}
            setMetadataConfig={setMetadataConfig}
            saving={saving}
            saveError={saveError}
            saveConfiguration={saveConfiguration}
          />
        )}

        {activeTab === 'memory' && (
          <MemoryPanel
            memoryContext={memoryContext}
            setMemoryContext={updateMemoryContext}
          />
        )}

        {activeTab === 'missions' && (
          <MissionsPanel
            missionHistory={missionHistory}
          />
        )}

        {activeTab === 'hitl' && (
          <HITLPanel
            hitlApprovals={hitlApprovals}
            loadingApprovals={loadingApprovals}
            actionError={hitlActionError}
            entity={entity}
            handleHITLAction={handleHITLAction}
          />
        )}
      </div>

      <LiveFeedPanel
        events={events}
        connected={connected}
        entityId={entity?.id}
      />
    </div>
  );
};

export default EntityWorkspace;
