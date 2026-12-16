import { useEffect, useRef, useState } from "react";
import { fetchJSON } from "../../../utils/api";
import {
  ToolBinding,
  ToolCatalogEntry,
  EntityToolWithManifest,
} from "../../../types/workspace";
import {
  getToolInputSchema,
  getInitialInputValues,
} from "../../../utils/workspaceHelpers";

export interface AvailableSkill {
  id: string;
  key?: string;
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  configSchema?: Record<string, unknown>;
  manifest?: Record<string, unknown>;
  triggers?: Array<Record<string, unknown>>;
  outputSchema?: Record<string, unknown>;
}

export interface AvailableTool {
  id: string;
  name: string;
  description: string;
}

/** Maps persisted entity tools into normalized ToolBinding records. */
export function normalizeEntityToolBindings(
  tools: Array<string | EntityToolWithManifest>,
): ToolBinding[] {
  return tools.map((t) => {
    const tool = typeof t === "string" ? null : (t as EntityToolWithManifest);
    return {
      name: typeof t === "string" ? t : t.name,
      displayName: tool?.displayName,
      description: typeof t === "string" ? "" : t.description || "",
      inputSchema: typeof t === "string" ? {} : t.inputSchema || {},
      configSchema:
        typeof t === "string"
          ? undefined
          : ((tool?.configSchema || tool?.manifest?.configSchema) as
              Record<string, unknown> | undefined),
      enabled: true,
      config: typeof t === "string" ? {} : t.config || {},
    };
  });
}

/**
 * Reconciles the current bindings against the discovered skill catalog,
 * filling in canonical names/schemas and de-duplicating by name.
 */
export function reconcileToolBindings(
  previous: ToolBinding[],
  availableSkills: AvailableSkill[],
): { changed: boolean; normalized: ToolBinding[] } {
  const normalized: ToolBinding[] = [];
  let changed = false;
  for (const tool of previous) {
    const legacyName = /application\s*&\s*recruiter\s+outreach\s+manager/i.test(
      tool.displayName || tool.name,
    );
    const lookupName = legacyName
      ? "career-governed-application-outreach-manager"
      : tool.name;
    const skill = availableSkills.find(
      (candidate) =>
        candidate.id === lookupName || candidate.name === lookupName,
    );
    const name = skill?.id || tool.name;
    const displayName = skill?.name || tool.displayName || "";
    const description = tool.description || skill?.description || "";
    const inputSchema =
      tool.inputSchema &&
      Object.keys(getToolInputSchema(tool, availableSkills)).length > 0
        ? tool.inputSchema
        : skill?.inputSchema ||
          tool.inputSchema || { type: "object", properties: {} };
    const configSchema = tool.configSchema || skill?.configSchema;
    if (
      name !== tool.name ||
      displayName !== tool.displayName ||
      description !== tool.description ||
      inputSchema !== tool.inputSchema ||
      configSchema !== tool.configSchema
    ) {
      changed = true;
    }
    if (!normalized.some((existing) => existing.name === name)) {
      normalized.push({
        ...tool,
        name,
        displayName,
        description,
        inputSchema,
        configSchema,
      });
    } else {
      changed = true;
    }
  }
  return { changed, normalized };
}

/**
 * Loads the tool/skill catalog and keeps tool bindings and initial run inputs
 * in sync with it. General tools and skills are loaded separately: `/tools`
 * excludes `isSkill` tools, so canonical skills (with triggers and schemas)
 * come from `/skills`; otherwise the Skills panel cannot tell a user-triggered
 * skill from an automatic one.
 */
export function useWorkspaceCatalog(
  toolBindings: ToolBinding[],
  setToolBindings: (
    updater: (previous: ToolBinding[]) => ToolBinding[],
  ) => void,
  setRunInputs: (
    updater: (
      prev: Record<string, Record<string, unknown>>,
    ) => Record<string, Record<string, unknown>>,
  ) => void,
) {
  const [availableSkills, setAvailableSkills] = useState<AvailableSkill[]>([]);
  const [availableTools, setAvailableTools] = useState<AvailableTool[]>([]);

  useEffect(() => {
    const loadCatalog = async () => {
      let tools: ToolCatalogEntry[] = [];
      let skills: ToolCatalogEntry[] = [];
      try {
        const [toolsRes, skillsRes] = await Promise.all([
          fetchJSON<{ tools: ToolCatalogEntry[] }>("/api/tool-executor/tools"),
          fetchJSON<{ skills: ToolCatalogEntry[] }>(
            "/api/tool-executor/skills",
          ).catch(() => ({ skills: [] as ToolCatalogEntry[] })),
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
        const lower =
          (t.manifest?.lowerOrderTools as string[] | undefined) || [];
        for (const id of lower) if (id) lowerOrderIds.add(id);
      }

      const isSkillTool = (tool: ToolCatalogEntry): boolean => {
        if (tool.isSkill === true) return true;
        if (tool.isSkill === false) return false;
        const triggers = (tool.triggers as Array<{ kind: string }>) || [];
        return (
          triggers.some((t) => t.kind === "user") && !lowerOrderIds.has(tool.id)
        );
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

      setAvailableSkills(
        [...skillMap.values()].map((t) => ({
          id: t.id,
          key: t.id,
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          configSchema: (t.manifest?.configSchema || t.configSchema) as
            Record<string, unknown> | undefined,
          manifest: t.manifest,
          triggers: t.triggers,
          outputSchema: (t.manifest?.outputSchema ||
            (t as { outputSchema?: Record<string, unknown> }).outputSchema) as
            Record<string, unknown> | undefined,
        })),
      );
      // Exclude both top-level skills and lower-order (helper) tools from the Available tools list
      setAvailableTools(
        tools
          .filter((t) => !isSkillTool(t) && !lowerOrderIds.has(t.id))
          .map((t) => ({ id: t.id, name: t.name, description: t.description })),
      );
    };
    void loadCatalog();
  }, []);

  // Hold the latest callbacks in refs so the sync effects below depend only on
  // the state they observe (matching the original hook's dependencies and
  // avoiding a render loop when the caller passes a fresh closure each render).
  const setToolBindingsRef = useRef(setToolBindings);
  setToolBindingsRef.current = setToolBindings;
  const setRunInputsRef = useRef(setRunInputs);
  setRunInputsRef.current = setRunInputs;

  useEffect(() => {
    if (availableSkills.length === 0) return;
    setToolBindingsRef.current((previous) => {
      const { changed, normalized } = reconcileToolBindings(previous, availableSkills);
      return changed ? normalized : previous;
    });
  }, [availableSkills, toolBindings]);

  useEffect(() => {
    setRunInputsRef.current((prev) => {
      const next = { ...prev };
      toolBindings.forEach((tb) => {
        if (!next[tb.name]) {
          next[tb.name] = getInitialInputValues(getToolInputSchema(tb, availableSkills));
        }
      });
      return next;
    });
  }, [toolBindings]);

  return { availableSkills, availableTools };
}
