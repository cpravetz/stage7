import type { CSSProperties, ReactNode } from "react";
import {
  fieldErrorStyle,
  fieldLabelStyle,
  JsonSchemaTextarea,
  jsonTextareaStyle,
} from "./fields";
import {
  LANGUAGE_OPTIONS,
  TYPE_OPTIONS,
  type ToolFormState,
  type ToolType,
} from "./state";
import type { ToolFormView } from "./useToolFormController";

type SetToolField = ToolFormView["setField"];

const overlayStyle: CSSProperties = {
  position: "fixed",
  inset: 0,
  background: "rgba(0,0,0,0.6)",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  zIndex: 1000,
};

const modalStyle: CSSProperties = {
  background: "#1e293b",
  padding: "20px",
  borderRadius: "8px",
  maxWidth: "700px",
  width: "90%",
  maxHeight: "80vh",
  overflowY: "auto",
};

const closeButtonStyle: CSSProperties = {
  background: "transparent",
  border: "none",
  color: "#94a3b8",
  fontSize: 18,
  cursor: "pointer",
  padding: "2px 6px",
};

interface ToolFormShellProps {
  title: string;
  isEditing: boolean;
  effectiveSubmitting: boolean;
  onClose: () => void;
  children: ReactNode;
}

export function ToolFormShell({ title, isEditing, effectiveSubmitting, onClose, children }: ToolFormShellProps) {
  return (
    <div className="modal-overlay" onClick={onClose} style={overlayStyle}>
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
        style={modalStyle}
      >
        <div className="panel-header" style={{ marginBottom: 12, justifyContent: "space-between" }}>
          <h3 style={{ margin: 0 }}>{title}</h3>
          <button
            type="button"
            onClick={onClose}
            disabled={effectiveSubmitting}
            aria-label={isEditing ? "Close edit" : "Close add tool"}
            style={closeButtonStyle}
          >
            ×
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

interface NameDescriptionFieldsProps {
  form: ToolFormState;
  errors: ToolFormView["errors"];
  setField: SetToolField;
}

export function NameDescriptionFields({ form, errors, setField }: NameDescriptionFieldsProps) {
  return (
    <>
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
    </>
  );
}

export function TypeField({ form, setField }: { form: ToolFormState; setField: SetToolField }) {
  return (
    <label className="field-label" style={fieldLabelStyle}>
      Type
      <select aria-label="Type" value={form.type} onChange={(e) => setField("type", e.target.value as ToolType)}>
        {TYPE_OPTIONS.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}

export function CodeFields({ form, setField }: { form: ToolFormState; setField: SetToolField }) {
  return (
    <>
      <label className="field-label" style={fieldLabelStyle}>
        Language
        <select aria-label="Language" value={form.language} onChange={(e) => setField("language", e.target.value)}>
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
  );
}

export function SchemaFieldsSection({ view }: { view: ToolFormView }) {
  const { form, setField, showsManifest, manifestField, manifestParse, inputSchemaParse, configSchemaParse, outputSchemaParse } = view;
  return (
    <>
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
      <JsonSchemaTextarea label="Input Schema (JSON)" ariaLabel="Input Schema" value={form.inputSchemaText} onChange={(value) => setField("inputSchemaText", value)} parse={inputSchemaParse} />
      <JsonSchemaTextarea label="Config Schema (JSON)" ariaLabel="Config Schema" value={form.configSchemaText} onChange={(value) => setField("configSchemaText", value)} parse={configSchemaParse} />
      <JsonSchemaTextarea label="Output Schema (JSON)" ariaLabel="Output Schema" value={form.outputSchemaText} onChange={(value) => setField("outputSchemaText", value)} parse={outputSchemaParse} />
    </>
  );
}

interface ToolFormActionsProps {
  effectiveSubmitting: boolean;
  isEditing: boolean;
  onClose: () => void;
}

export function ToolFormActions({ effectiveSubmitting, isEditing, onClose }: ToolFormActionsProps) {
  return (
    <div style={{ display: "flex", gap: 8 }}>
      <button type="submit" disabled={effectiveSubmitting}>
        {effectiveSubmitting ? (isEditing ? "Saving…" : "Adding…") : isEditing ? "Save Changes" : "Add Tool"}
      </button>
      <button type="button" className="secondary" onClick={onClose} disabled={effectiveSubmitting}>
        Cancel
      </button>
    </div>
  );
}
