import { useEffect, useRef, useState } from "react";
import { putJSON } from "../../../utils/api";
import { ToolBinding } from "../../../types/workspace";
import type { AvailableSkill } from "./useWorkspaceCatalog";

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

/**
 * Owns the editable configuration of an assistant workspace: system prompt,
 * knowledge entries, transaction guidance, metadata, memory context, tool
 * bindings, and the conservative debounced autosave that persists them.
 */
export function useWorkspaceConfig(args: WorkspaceConfigArgs) {
  const { entity, toolBindings, availableSkills, fetchEntity, initial } = args;
  const [editingSystemPrompt, setEditingSystemPrompt] = useState(
    initial?.systemPrompt || "",
  );
  const [knowledgeEntries, setKnowledgeEntries] = useState(
    initial?.knowledge || [],
  );
  const [knowledgeTitle, setKnowledgeTitle] = useState("");
  const [knowledgeContent, setKnowledgeContent] = useState("");
  const [knowledgeSource, setKnowledgeSource] = useState("");
  const [transactionGuidanceEntries, setTransactionGuidanceEntries] = useState(
    initial?.transactionGuidance || [],
  );
  const [transactionInput, setTransactionInput] = useState("");
  const [metadataConfig, setMetadataConfig] = useState<Record<string, unknown>>(
    initial?.metadata || {},
  );
  const [memoryContext, setMemoryContext] = useState<Record<string, unknown>>(
    initial?.memory || {},
  );
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const saveTimerRef = useRef<number | null>(null);

  /** Re-seeds the editable fields whenever the selected entity changes. */
  const syncFromEntity = (next: WorkspaceConfigInitial) => {
    setEditingSystemPrompt(next.systemPrompt || "");
    setKnowledgeEntries(next.knowledge || []);
    setTransactionGuidanceEntries(next.transactionGuidance || []);
    setMetadataConfig(next.metadata || {});
    setMemoryContext(next.memory || {});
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
    setKnowledgeTitle("");
    setKnowledgeContent("");
    setKnowledgeSource("");
  };

  const removeKnowledgeEntry = (idx: number) => {
    setKnowledgeEntries((prev) => prev.filter((_, i) => i !== idx));
  };

  const addTransactionGuidance = () => {
    if (!transactionInput.trim()) return;
    setTransactionGuidanceEntries((prev) => [...prev, transactionInput.trim()]);
    setTransactionInput("");
  };

  const removeTransactionGuidance = (idx: number) => {
    setTransactionGuidanceEntries((prev) => prev.filter((_, i) => i !== idx));
  };

  const saveConfigurationWithBindings = async (
    bindings?: ToolBinding[],
    options?: { force?: boolean; memoryOverride?: Record<string, unknown> },
  ) => {
    if (!entity) return;
    const tbs = bindings || toolBindings;
    setSaving(true);
    setSaveError(null);

    // If the client couldn't discover any skills (availableSkills empty) and
    // this is not a forced/manual save, skip the autosave to avoid persisting an
    // empty tools array that would overwrite a correct persisted state.
    if (!options?.force && availableSkills.length === 0) {
      setSaveError(
        "Autosave skipped: no skills discovered (transient tool registry failure)",
      );
      setSaving(false);
      return;
    }

    try {
      const computedTools = tbs
        .filter((t) => t.enabled)
        .map((t) => ({
          name: t.name,
          displayName: t.displayName,
          description: t.description,
          inputSchema: t.inputSchema || { type: "object", properties: {} },
          config: t.config || {},
          configSchema: t.configSchema,
        }));

      // If computedTools is empty but the persisted assistant already has tools
      // (and this is not a forced/manual save), do not overwrite the persisted
      // tools list with an empty one. This prevents the autosave corruption
      // observed in production.
      if (
        !options?.force &&
        computedTools.length === 0 &&
        Array.isArray(entity.tools) &&
        entity.tools.length > 0
      ) {
        setSaveError(
          "Autosave skipped: would overwrite existing persisted tools with an empty list",
        );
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
      await putJSON(
        `/api/workers/assistants/${encodeURIComponent(entity.id)}`,
        updates,
      );
      setSaveError(null);
      await fetchEntity(entity.id);
    } catch (err) {
      setSaveError(
        err instanceof Error ? err.message : "Failed to save configuration",
      );
    } finally {
      setSaving(false);
    }
  };

  // Manual save (explicit user action) should force persistence even if the
  // client currently has no discovered skills.
  const saveConfiguration = async () =>
    saveConfigurationWithBindings(undefined, { force: true });

  // Debounced save helper: schedule save for updated bindings.
  const scheduleSave = (
    bindings?: ToolBinding[],
    memoryOverride?: Record<string, unknown>,
  ) => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
    }
    saveTimerRef.current = window.setTimeout(() => {
      // Autosave should be conservative; do not force.
      saveConfigurationWithBindings(bindings, {
        force: false,
        memoryOverride,
      }).catch(() => {});
      saveTimerRef.current = null;
    }, 700) as unknown as number;
  };

  // Memory panel edits have no other save trigger: bind the state update to the
  // debounced autosave so the edit persists. The freshest value rides along.
  const updateMemoryContext = (value: Record<string, unknown>) => {
    setMemoryContext(value);
    scheduleSave(undefined, value);
  };

  // Cancel a pending autosave when the hook unmounts.
  useEffect(
    () => () => {
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    },
    [],
  );

  return {
    syncFromEntity,
    editingSystemPrompt,
    setEditingSystemPrompt,
    knowledgeEntries,
    knowledgeTitle,
    setKnowledgeTitle,
    knowledgeContent,
    setKnowledgeContent,
    knowledgeSource,
    setKnowledgeSource,
    addKnowledgeEntry,
    removeKnowledgeEntry,
    transactionGuidanceEntries,
    transactionInput,
    setTransactionInput,
    addTransactionGuidance,
    removeTransactionGuidance,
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
