import { useEffect, useMemo, useState } from "react";
import type { FormEvent } from "react";
import type { Tool } from "../hooks/useTools";
import {
  fieldErrorStyle,
  fieldLabelStyle,
  JsonSchemaTextarea,
  jsonTextareaStyle,
  parseJsonObject,
} from "./ToolForm/fields";
import {
  buildToolPayload,
  DEFAULT_SCHEMA,
  firstSchemaError,
  LANGUAGE_OPTIONS,
  MANIFEST_FIELDS,
  MANIFEST_TOOL_TYPES,
  toolToFormState,
  TYPE_OPTIONS,
  type ToolFormState,
  type ToolType,
} from "./ToolForm/state";

export interface ToolFormProps {
  tool?: Tool | null;
  isOpen: boolean;
  onClose: () => void;
  onSubmit: (tool: Partial<Tool>) => Promise<void>;
  isSubmitting?: boolean;
}

export function ToolForm({
  tool,
  isOpen,
  onClose,
  onSubmit,
  isSubmitting = false,
}: ToolFormProps) {
  const [form, setForm] = useState<ToolFormState>(() => toolToFormState(tool));
  const [errors, setErrors] = useState<{ name?: string; description?: string }>(
    {},
  );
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

  const inputSchemaParse = useMemo(
    () => parseJsonObject(form.inputSchemaText, DEFAULT_SCHEMA),
    [form.inputSchemaText],
  );
  const configSchemaParse = useMemo(
    () => parseJsonObject(form.configSchemaText, DEFAULT_SCHEMA),
    [form.configSchemaText],
  );
  const outputSchemaParse = useMemo(
    () => parseJsonObject(form.outputSchemaText, DEFAULT_SCHEMA),
    [form.outputSchemaText],
  );
  const manifestParse = useMemo(
    () => parseJsonObject(form.manifestText, {}),
    [form.manifestText],
  );

  if (!isOpen) return null;

  const isEditing = Boolean(tool?.id);
  const effectiveSubmitting = isSubmitting || submitting;
  const showsManifest = MANIFEST_TOOL_TYPES.includes(form.type);
  const manifestField = MANIFEST_FIELDS[form.type];

  const setField = <K extends keyof ToolFormState>(
    key: K,
    value: ToolFormState[K],
  ) => {
    setForm((prev) => ({ ...prev, [key]: value }));
    if (key === "name" || key === "description") {
      const errorKey: "name" | "description" = key;
      setErrors((prev) =>
        prev[errorKey] ? { ...prev, [errorKey]: undefined } : prev,
      );
    }
  };

  const handleClose = () => {
    if (effectiveSubmitting) return;
    onClose();
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (effectiveSubmitting) return;

    const nextErrors: { name?: string; description?: string } = {};
    if (!form.name.trim()) nextErrors.name = "Name is required";
    if (!form.description.trim())
      nextErrors.description = "Description is required";
    setErrors(nextErrors);
    setSubmitError(null);

    if (Object.keys(nextErrors).length > 0) return;
    const schemaError = firstSchemaError({
      showsManifest,
      inputSchemaParse,
      configSchemaParse,
      outputSchemaParse,
      manifestParse,
    });
    if (schemaError) {
      setSubmitError(schemaError);
      return;
    }

    const payload = buildToolPayload({
      tool,
      form,
      showsManifest,
      manifestParse,
      inputSchemaParse,
      configSchemaParse,
      outputSchemaParse,
    });

    setSubmitting(true);
    try {
      await onSubmit(payload);
      onClose();
    } catch (err) {
      setSubmitError(
        err instanceof Error ? err.message : "Failed to save tool",
      );
    } finally {
      setSubmitting(false);
    }
  };

  const title = isEditing ? "Edit Tool" : "Add Tool";

  return (
    <div
      className="modal-overlay"
      onClick={handleClose}
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(0,0,0,0.6)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 1000,
      }}
    >
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
        style={{
          background: "#1e293b",
          padding: "20px",
          borderRadius: "8px",
          maxWidth: "700px",
          width: "90%",
          maxHeight: "80vh",
          overflowY: "auto",
        }}
      >
        <div
          className="panel-header"
          style={{ marginBottom: 12, justifyContent: "space-between" }}
        >
          <h3 style={{ margin: 0 }}>{title}</h3>
          <button
            type="button"
            onClick={handleClose}
            disabled={effectiveSubmitting}
            aria-label={isEditing ? "Close edit" : "Close add tool"}
            style={{
              background: "transparent",
              border: "none",
              color: "#94a3b8",
              fontSize: 18,
              cursor: "pointer",
              padding: "2px 6px",
            }}
          >
            ×
          </button>
        </div>

        <form className="form" onSubmit={handleSubmit} noValidate>
          <label className="field-label" style={fieldLabelStyle}>
            Name
            <input
              type="text"
              placeholder="Name"
              aria-label="Name"
              value={form.name}
              onChange={(e) => setField("name", e.target.value)}
              required
            />
            {errors.name && (
              <span className="field-error" style={fieldErrorStyle}>
                {errors.name}
              </span>
            )}
          </label>

          <label className="field-label" style={fieldLabelStyle}>
            Description
            <textarea
              placeholder="Description"
              aria-label="Description"
              value={form.description}
              onChange={(e) => setField("description", e.target.value)}
              required
              rows={2}
            />
            {errors.description && (
              <span className="field-error" style={fieldErrorStyle}>
                {errors.description}
              </span>
            )}
          </label>

          <label className="field-label" style={fieldLabelStyle}>
            Type
            <select
              aria-label="Type"
              value={form.type}
              onChange={(e) => setField("type", e.target.value as ToolType)}
            >
              {TYPE_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>

          {form.type === "code" && (
            <>
              <label className="field-label" style={fieldLabelStyle}>
                Language
                <select
                  aria-label="Language"
                  value={form.language}
                  onChange={(e) => setField("language", e.target.value)}
                >
                  {LANGUAGE_OPTIONS.map((language) => (
                    <option key={language} value={language}>
                      {language}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field-label" style={fieldLabelStyle}>
                Source Code
                <textarea
                  aria-label="Source Code"
                  rows={10}
                  value={form.sourceCode}
                  onChange={(e) => setField("sourceCode", e.target.value)}
                  spellCheck={false}
                  placeholder="Paste or write tool code here"
                  style={jsonTextareaStyle}
                />
              </label>
            </>
          )}

          {showsManifest && manifestField && (
            <JsonSchemaTextarea
              label={manifestField.label}
              ariaLabel="Manifest"
              rows={4}
              value={form.manifestText}
              onChange={(value) => setField("manifestText", value)}
              parse={manifestParse}
              placeholder={manifestField.placeholder}
            />
          )}

          <JsonSchemaTextarea
            label="Input Schema (JSON)"
            ariaLabel="Input Schema"
            value={form.inputSchemaText}
            onChange={(value) => setField("inputSchemaText", value)}
            parse={inputSchemaParse}
          />
          <JsonSchemaTextarea
            label="Config Schema (JSON)"
            ariaLabel="Config Schema"
            value={form.configSchemaText}
            onChange={(value) => setField("configSchemaText", value)}
            parse={configSchemaParse}
          />
          <JsonSchemaTextarea
            label="Output Schema (JSON)"
            ariaLabel="Output Schema"
            value={form.outputSchemaText}
            onChange={(value) => setField("outputSchemaText", value)}
            parse={outputSchemaParse}
          />

          {submitError && (
            <div className="error-banner" role="alert">
              {submitError}
            </div>
          )}

          <div style={{ display: "flex", gap: 8 }}>
            <button type="submit" disabled={effectiveSubmitting}>
              {effectiveSubmitting
                ? isEditing
                  ? "Saving…"
                  : "Adding…"
                : isEditing
                  ? "Save Changes"
                  : "Add Tool"}
            </button>
            <button
              type="button"
              className="secondary"
              onClick={handleClose}
              disabled={effectiveSubmitting}
            >
              Cancel
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export default ToolForm;
