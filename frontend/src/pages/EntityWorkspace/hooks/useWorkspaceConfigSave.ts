import { useRef, useCallback, useEffect } from "react";
import { putJSON } from "../../../utils/api";
import { ToolBinding } from "../../../types/workspace";
import type { WorkspaceConfigTarget } from "./useWorkspaceConfig";

export interface AvailableSkill {
  id: string;
  name: string;
  [key: string]: unknown;
}

interface SaveConfigOptions {
  force?: boolean;
  memoryOverride?: Record<string, unknown>;
}

interface SaveConfigRefs {
  entity: WorkspaceConfigTarget | null;
  toolBindings: ToolBinding[];
  availableSkills: AvailableSkill[];
  fetchEntity: (id: string) => Promise<unknown> | unknown;
  editingSystemPrompt: () => string;
  knowledgeEntries: () => Array<{ id: string; title: string; content: string; source?: string }>;
  transactionGuidanceEntries: () => string[];
  metadataConfig: () => Record<string, unknown>;
  memoryContext: () => Record<string, unknown>;
  setSaving: (value: boolean) => void;
  setSaveError: (value: string | null) => void;
}

function computeTools(bindings: ToolBinding[]) {
  return bindings
    .filter((t) => t.enabled)
    .map((t) => ({
      name: t.name,
      displayName: t.displayName,
      description: t.description,
      inputSchema: t.inputSchema || { type: "object", properties: {} },
      config: t.config || {},
      configSchema: t.configSchema,
    }));
}

function shouldSkipAutosave(
  options: SaveConfigOptions | undefined,
  availableSkills: AvailableSkill[],
  computedTools: ReturnType<typeof computeTools>,
  entity: WorkspaceConfigTarget | null,
): { skip: boolean; error: string } | null {
  if (!options?.force && availableSkills.length === 0) {
    return {
      skip: true,
      error: "Autosave skipped: no skills discovered (transient tool registry failure)",
    };
  }
  if (
    !options?.force &&
    computedTools.length === 0 &&
    Array.isArray(entity?.tools) &&
    entity.tools.length > 0
  ) {
    return {
      skip: true,
      error: "Autosave skipped: would overwrite existing persisted tools with an empty list",
    };
  }
  return null;
}

export function useSaveConfigurationWithBindings(refs: SaveConfigRefs) {
  return useCallback(
    async (bindings?: ToolBinding[], options?: SaveConfigOptions) => {
      const { entity, toolBindings, availableSkills, fetchEntity } = refs;
      if (!entity) return;
      const tbs = bindings || toolBindings;
      refs.setSaving(true);
      refs.setSaveError(null);

      const computedTools = computeTools(tbs);
      const skipCheck = shouldSkipAutosave(options, availableSkills, computedTools, entity);
      if (skipCheck) {
        refs.setSaveError(skipCheck.error);
        refs.setSaving(false);
        return;
      }

      try {
        const updates = {
          systemPrompt: refs.editingSystemPrompt(),
          knowledge: refs.knowledgeEntries(),
          transactionGuidance: refs.transactionGuidanceEntries(),
          tools: computedTools,
          metadata: refs.metadataConfig(),
          memory: options?.memoryOverride ?? refs.memoryContext(),
        };
        await putJSON(
          `/api/workers/assistants/${encodeURIComponent(entity.id)}`,
          updates,
        );
        refs.setSaveError(null);
        await fetchEntity(entity.id);
      } catch (err) {
        refs.setSaveError(
          err instanceof Error ? err.message : "Failed to save configuration",
        );
      } finally {
        refs.setSaving(false);
      }
    },
    [refs],
  );
}

export function useScheduleSave(
  saveConfigurationWithBindings: ReturnType<typeof useSaveConfigurationWithBindings>,
) {
  const saveTimerRef = useRef<number | null>(null);

  const scheduleSave = useCallback(
    (bindings?: ToolBinding[], memoryOverride?: Record<string, unknown>) => {
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
      }
      saveTimerRef.current = window.setTimeout(() => {
        saveConfigurationWithBindings(bindings, {
          force: false,
          memoryOverride,
        }).catch(() => {});
        saveTimerRef.current = null;
      }, 700) as unknown as number;
    },
    [saveConfigurationWithBindings],
  );

  useEffect(() => {
    return () => {
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    };
  }, []);

  return scheduleSave;
}

export function useUpdateMemoryContext(
  setMemoryContext: (value: Record<string, unknown>) => void,
  scheduleSave: ReturnType<typeof useScheduleSave>,
) {
  return useCallback(
    (value: Record<string, unknown>) => {
      setMemoryContext(value);
      scheduleSave(undefined, value);
    },
    [setMemoryContext, scheduleSave],
  );
}