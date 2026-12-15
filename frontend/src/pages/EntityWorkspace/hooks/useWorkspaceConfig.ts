import { useState } from "react";
import { ToolBinding } from "../../../types/workspace";
import type { AvailableSkill } from "./useWorkspaceCatalog";
import {
  useKnowledgeState,
  useTransactionGuidanceState,
} from "./useWorkspaceConfigState";
import {
  useSaveConfigurationWithBindings,
  useScheduleSave,
  useUpdateMemoryContext,
} from "./useWorkspaceConfigSave";

export interface WorkspaceConfigTarget {
  id: string;
  tools?: unknown[];
}

export interface WorkspaceConfigInitial {
  systemPrompt?: string;
  knowledge?: Array<{ id: string; title: string; content: string; source?: string }>;
  transactionGuidance?: string[];
  metadata?: Record<string, unknown>;
  memory?: Record<string, unknown>;
}

export interface WorkspaceConfigArgs {
  entity: WorkspaceConfigTarget | null;
  toolBindings: ToolBinding[];
  availableSkills: AvailableSkill[];
  fetchEntity: (id: string) => Promise<unknown> | unknown;
  initial?: WorkspaceConfigInitial;
}

export function useWorkspaceConfig(args: WorkspaceConfigArgs) {
  const { entity, toolBindings, availableSkills, fetchEntity, initial } = args;
  const [editingSystemPrompt, setEditingSystemPrompt] = useState(
    initial?.systemPrompt || "",
  );
  const [metadataConfig, setMetadataConfig] = useState<Record<string, unknown>>(
    initial?.metadata || {},
  );
  const [memoryContext, setMemoryContext] = useState<Record<string, unknown>>(
    initial?.memory || {},
  );
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const knowledgeState = useKnowledgeState(initial?.knowledge || []);
  const transactionState = useTransactionGuidanceState(initial?.transactionGuidance || []);

  const refs = {
    entity,
    toolBindings,
    availableSkills,
    fetchEntity,
    editingSystemPrompt: () => editingSystemPrompt,
    knowledgeEntries: () => knowledgeState.knowledgeEntries,
    transactionGuidanceEntries: () => transactionState.transactionGuidanceEntries,
    metadataConfig: () => metadataConfig,
    memoryContext: () => memoryContext,
    setSaving,
    setSaveError,
  };

  const saveConfigurationWithBindings = useSaveConfigurationWithBindings(refs);
  const scheduleSave = useScheduleSave(saveConfigurationWithBindings);
  const updateMemoryContext = useUpdateMemoryContext(setMemoryContext, scheduleSave);

  const syncFromEntity = (next: WorkspaceConfigInitial) => {
    setEditingSystemPrompt(next.systemPrompt || "");
    knowledgeState.setKnowledgeEntries(next.knowledge || []);
    transactionState.setTransactionGuidanceEntries(next.transactionGuidance || []);
    setMetadataConfig(next.metadata || {});
    setMemoryContext(next.memory || {});
  };

  const saveConfiguration = async () =>
    saveConfigurationWithBindings(undefined, { force: true });

  return {
    syncFromEntity,
    editingSystemPrompt,
    setEditingSystemPrompt,
    ...knowledgeState,
    ...transactionState,
    metadataConfig,
    setMetadataConfig,
    memoryContext,
    setMemoryContext,
    saving,
    saveError,
    saveConfiguration,
    saveConfigurationWithBindings,
    scheduleSave,
    updateMemoryContext,
  };
}