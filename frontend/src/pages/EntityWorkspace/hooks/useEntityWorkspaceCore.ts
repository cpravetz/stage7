import { useEffect, useState } from "react";
import { useParams, useNavigate } from "react-router-dom";
import { useEntityStore, Entity } from "../../../stores/entityStore";
import { useFeedStore } from "../../../stores/feedStore";
import { useMissionsStore } from "../../../stores/missionsStore";
import {
  useAssistantViewStore,
  type TabKey,
} from "../../../stores/assistantViewStore";
import { ToolBinding } from "../../../types/workspace";
import { useHitlApprovals } from "./useHitlApprovals";
import {
  normalizeEntityToolBindings,
  useWorkspaceCatalog,
} from "./useWorkspaceCatalog";
import { useWorkspaceMissionRunner } from "./useWorkspaceMissionRunner";
import { useWorkspaceConfig } from "./useWorkspaceConfig";

export const useEntityWorkspaceCore = () => {
  const { id: entityId } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { entities, selectedEntity, fetchEntity, selectEntity } =
    useEntityStore();
  const events = useFeedStore((s) => s.events);
  const connected = useFeedStore((s) => s.connected);

  const entity: Entity | null =
    selectedEntity || entities.find((e) => e.id === entityId) || null;

  // Global view state store
  const viewModel = useAssistantViewStore((s) => s.getOrCreate(entityId || ""));
  const setViewModelField = useAssistantViewStore((s) => s.setField);
  const activeTab = viewModel.activeTab ?? "overview";
  const setActiveTab = (tab: TabKey) =>
    setViewModelField(entityId || "", "activeTab", tab);

  const [toolBindings, setToolBindings] = useState<ToolBinding[]>([]);
  const {
    hitlApprovals,
    loadingApprovals,
    hitlActionError,
    handleHITLAction,
    loadApprovals,
  } = useHitlApprovals(entityId);
  // Initialized from the entity so the Overview count and Memory panel agree on
  // first render, before the selectedEntity effect runs — no transient zero state.
  const [error, setError] = useState<string | null>(null);

  const missions = useMissionsStore((s) => s.missions);
  const missionsLoaded = useMissionsStore((s) => s.missionsLoaded);
  const fetchMissions = useMissionsStore((s) => s.fetchMissions);
  const recurringSchedules = useMissionsStore((s) => s.recurringSchedules);
  const fetchRecurringSchedules = useMissionsStore(
    (s) => s.fetchRecurringSchedules,
  );

  const runInputs = viewModel.runInputs || {};
  const setRunInputs = (
    updater:
      | ((
          prev: Record<string, Record<string, unknown>>,
        ) => Record<string, Record<string, unknown>>)
      | Record<string, Record<string, unknown>>,
  ) => {
    const next = typeof updater === "function" ? updater(runInputs) : updater;
    setViewModelField(entityId || "", "runInputs", next);
  };

  const { availableSkills, availableTools } = useWorkspaceCatalog(
    toolBindings,
    setToolBindings,
    setRunInputs,
  );

  const config = useWorkspaceConfig({
    entity,
    toolBindings,
    availableSkills,
    fetchEntity,
    initial: entity ?? undefined,
  });

  const {
    missionInput,
    setMissionInput,
    missionRecurrence,
    setMissionRecurrence,
    running,
    runMission,
    stopRecurringMission,
    missionHistory,
  } = useWorkspaceMissionRunner({
    entity,
    missions,
    toolBindings,
    knowledgeEntries: config.knowledgeEntries,
    transactionGuidanceEntries: config.transactionGuidanceEntries,
    fetchMissions,
    fetchRecurringSchedules,
    recurringSchedules,
    entityId,
    setError,
  });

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
      setToolBindings(normalizeEntityToolBindings(selectedEntity.tools || []));
      config.syncFromEntity(selectedEntity);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedEntity]);

  // Hydrate the mission list so missions started via this assistant (or any other
  // source) are reflected in the assistant's Missions tab, not just in the global
  // Mission UI.
  useEffect(() => {
    if (!missionsLoaded) {
      void fetchMissions();
    }
  }, [missionsLoaded, fetchMissions]);

  useEffect(() => {
    void fetchRecurringSchedules();
  }, [entityId, fetchRecurringSchedules]);

  // Agents are ephemeral and mission-scoped; redirect to Missions if requested.
  useEffect(() => {
    if (entity && entity.type === "agent") {
      navigate("/missions");
    }
  }, [entity, navigate]);

  const { scheduleSave } = config;

  const toggleToolBinding = (toolName: string) => {
    setToolBindings((prev) => {
      const nb = prev.map((t) =>
        t.name === toolName ? { ...t, enabled: !t.enabled } : t,
      );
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

  return {
    entity,
    error,
    setError,
    activeTab,
    setActiveTab,
    navigate,
    toolBindings,
    availableSkills,
    availableTools,
    knowledgeEntries: config.knowledgeEntries,
    transactionGuidanceEntries: config.transactionGuidanceEntries,
    memoryContext: config.memoryContext,
    missionInput,
    setMissionInput,
    missionRecurrence,
    setMissionRecurrence,
    running,
    runMission,
    recurringSchedules,
    stopRecurringMission,
    saving: config.saving,
    saveError: config.saveError,
    saveConfiguration: config.saveConfiguration,
    toggleToolBinding,
    removeCustomTool,
    scheduleSave,
    editingSystemPrompt: config.editingSystemPrompt,
    setEditingSystemPrompt: config.setEditingSystemPrompt,
    transactionInput: config.transactionInput,
    setTransactionInput: config.setTransactionInput,
    addTransactionGuidance: config.addTransactionGuidance,
    removeTransactionGuidance: config.removeTransactionGuidance,
    knowledgeTitle: config.knowledgeTitle,
    setKnowledgeTitle: config.setKnowledgeTitle,
    knowledgeContent: config.knowledgeContent,
    setKnowledgeContent: config.setKnowledgeContent,
    knowledgeSource: config.knowledgeSource,
    setKnowledgeSource: config.setKnowledgeSource,
    addKnowledgeEntry: config.addKnowledgeEntry,
    removeKnowledgeEntry: config.removeKnowledgeEntry,
    metadataConfig: config.metadataConfig,
    setMetadataConfig: config.setMetadataConfig,
    updateMemoryContext: config.updateMemoryContext,
    missionHistory,
    hitlApprovals,
    loadingApprovals,
    hitlActionError,
    handleHITLAction,
    loadApprovals,
    events,
    connected,
  };
};
