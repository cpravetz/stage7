import { useEffect, useMemo, useState } from "react";
import type { FormEvent } from "react";
import type { Tool } from "../../hooks/useTools";
import { parseJsonObject } from "./fields";
import {
  DEFAULT_SCHEMA,
  MANIFEST_FIELDS,
  MANIFEST_TOOL_TYPES,
  toolToFormState,
  type ToolFormState,
} from "./state";
import { runToolSubmit } from "./submit";

type ToolFormErrors = { name?: string; description?: string };

function useToolFormStateInternal(tool: Tool | null | undefined, isOpen: boolean) {
  const [form, setForm] = useState<ToolFormState>(() => toolToFormState(tool));
  const [errors, setErrors] = useState<ToolFormErrors>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const toolId = tool?.id;
  useEffect(() => {
    if (isOpen) {
      setForm(toolToFormState(tool));
      setErrors({});
      setSubmitError(null);
    }
  }, [isOpen, toolId]);
  const setField = <K extends keyof ToolFormState>(key: K, value: ToolFormState[K]) => {
    setForm((prev) => ({ ...prev, [key]: value }));
    if (key === "name" || key === "description") {
      const errorKey: "name" | "description" = key;
      setErrors((prev) => (prev[errorKey] ? { ...prev, [errorKey]: undefined } : prev));
    }
  };
  return { form, errors, submitError, submitting, setErrors, setSubmitError, setSubmitting, setField };
}

function useToolSchemaParses(form: ToolFormState) {
  const inputSchemaParse = useMemo(() => parseJsonObject(form.inputSchemaText, DEFAULT_SCHEMA), [form.inputSchemaText]);
  const configSchemaParse = useMemo(() => parseJsonObject(form.configSchemaText, DEFAULT_SCHEMA), [form.configSchemaText]);
  const outputSchemaParse = useMemo(() => parseJsonObject(form.outputSchemaText, DEFAULT_SCHEMA), [form.outputSchemaText]);
  const manifestParse = useMemo(() => parseJsonObject(form.manifestText, {}), [form.manifestText]);
  return { inputSchemaParse, configSchemaParse, outputSchemaParse, manifestParse };
}

export function useToolFormController(
  tool: Tool | null | undefined,
  isOpen: boolean,
  onClose: () => void,
  onSubmit: (tool: Partial<Tool>) => Promise<void>,
  isSubmitting: boolean,
) {
  const state = useToolFormStateInternal(tool, isOpen);
  const parses = useToolSchemaParses(state.form);
  const isEditing = Boolean(tool?.id);
  const effectiveSubmitting = isSubmitting || state.submitting;
  const showsManifest = MANIFEST_TOOL_TYPES.includes(state.form.type);
  const manifestField = MANIFEST_FIELDS[state.form.type];
  const handleClose = () => {
    if (effectiveSubmitting) return;
    onClose();
  };
  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    await runToolSubmit({ ...state, ...parses, tool, effectiveSubmitting, showsManifest, onSubmit, onClose });
  };
  return { ...state, ...parses, isEditing, effectiveSubmitting, showsManifest, manifestField, handleClose, handleSubmit };
}

export type ToolFormView = ReturnType<typeof useToolFormController>;
