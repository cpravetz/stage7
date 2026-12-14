import { useEffect, useMemo, useState } from 'react';
import type { CSSProperties, FormEvent } from 'react';
import type { JsonSchema, Tool } from '../hooks/useTools';

export interface ToolFormProps {
  tool?: Tool | null;
  isOpen: boolean;
  onClose: () => void;
  onSubmit: (tool: Partial<Tool>) => Promise<void>;
  isSubmitting?: boolean;
}

type ToolType = Tool['type'];

const DEFAULT_SCHEMA: JsonSchema = { type: 'object', properties: {} };

const TYPE_OPTIONS: Array<{ value: ToolType; label: string }> = [
  { value: 'code', label: 'Code' },
  { value: 'openapi', label: 'OpenAPI' },
  { value: 'mcp', label: 'MCP' },
  { value: 'native', label: 'Native' },
  { value: 'reasoning', label: 'Reasoning' },
];

const LANGUAGE_OPTIONS = ['javascript', 'typescript', 'python', 'json'];

const MANIFEST_TOOL_TYPES: ToolType[] = ['code', 'openapi', 'mcp'];

const MANIFEST_FIELDS: Partial<Record<ToolType, { label: string; placeholder?: string }>> = {
  code: { label: 'Manifest (JSON)' },
  openapi: { label: 'Manifest (OpenAPI/urlTemplate)', placeholder: '{"urlTemplate": "...", ...}' },
  mcp: { label: 'Manifest (MCP server)', placeholder: '{"server": "...", ...}' },
};

const fieldLabelStyle: CSSProperties = { display: 'flex', flexDirection: 'column', alignItems: 'stretch' };

const jsonTextareaStyle: CSSProperties = { width: '100%', boxSizing: 'border-box', fontFamily: 'monospace' };

const fieldErrorStyle: CSSProperties = { color: '#f87171', fontSize: 12 };

type ParseResult = { ok: true; value: Record<string, unknown> } | { ok: false; error: string };

const parseJsonObject = (text: string, emptyValue: Record<string, unknown>): ParseResult => {
  if (!text.trim()) return { ok: true, value: { ...emptyValue } };
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { ok: false, error: 'Must be a JSON object' };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Invalid JSON' };
  }
};

type ToolFormState = {
  name: string;
  description: string;
  type: ToolType;
  language: string;
  sourceCode: string;
  manifestText: string;
  inputSchemaText: string;
  configSchemaText: string;
  outputSchemaText: string;
};

const makeDefaultToolForm = (): ToolFormState => ({
  name: '',
  description: '',
  type: 'code',
  language: 'javascript',
  sourceCode: '',
  manifestText: '{}',
  inputSchemaText: JSON.stringify(DEFAULT_SCHEMA, null, 2),
  configSchemaText: JSON.stringify(DEFAULT_SCHEMA, null, 2),
  outputSchemaText: JSON.stringify(DEFAULT_SCHEMA, null, 2),
});

const toolToFormState = (tool: Tool | null | undefined): ToolFormState => {
  if (!tool) return makeDefaultToolForm();
  return {
    name: tool.name,
    description: tool.description || '',
    type: tool.type,
    language: (tool.manifest?.language as string) || 'javascript',
    sourceCode: (tool.manifest?.sourceCode as string) || '',
    manifestText: JSON.stringify(tool.manifest || {}, null, 2),
    inputSchemaText: JSON.stringify(tool.inputSchema || DEFAULT_SCHEMA, null, 2),
    configSchemaText: JSON.stringify(tool.configSchema || tool.manifest?.configSchema || DEFAULT_SCHEMA, null, 2),
    outputSchemaText: JSON.stringify(tool.outputSchema || DEFAULT_SCHEMA, null, 2),
  };
};

export function ToolForm({ tool, isOpen, onClose, onSubmit, isSubmitting = false }: ToolFormProps) {
  const [form, setForm] = useState<ToolFormState>(() => toolToFormState(tool));
  const [errors, setErrors] = useState<{ name?: string; description?: string }>({});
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

  const inputSchemaParse = useMemo(() => parseJsonObject(form.inputSchemaText, DEFAULT_SCHEMA), [form.inputSchemaText]);
  const configSchemaParse = useMemo(() => parseJsonObject(form.configSchemaText, DEFAULT_SCHEMA), [form.configSchemaText]);
  const outputSchemaParse = useMemo(() => parseJsonObject(form.outputSchemaText, DEFAULT_SCHEMA), [form.outputSchemaText]);
  const manifestParse = useMemo(() => parseJsonObject(form.manifestText, {}), [form.manifestText]);

  if (!isOpen) return null;

  const isEditing = Boolean(tool?.id);
  const effectiveSubmitting = isSubmitting || submitting;
  const showsManifest = MANIFEST_TOOL_TYPES.includes(form.type);
  const manifestField = MANIFEST_FIELDS[form.type];

  const setField = <K extends keyof ToolFormState>(key: K, value: ToolFormState[K]) => {
    setForm((prev) => ({ ...prev, [key]: value }));
    if (key === 'name' || key === 'description') {
      const errorKey: 'name' | 'description' = key;
      setErrors((prev) => (prev[errorKey] ? { ...prev, [errorKey]: undefined } : prev));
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
    if (!form.name.trim()) nextErrors.name = 'Name is required';
    if (!form.description.trim()) nextErrors.description = 'Description is required';
    setErrors(nextErrors);
    setSubmitError(null);

    if (Object.keys(nextErrors).length > 0) return;
    if (!inputSchemaParse.ok) {
      setSubmitError(`Input schema: ${inputSchemaParse.error}`);
      return;
    }
    if (!configSchemaParse.ok) {
      setSubmitError(`Config schema: ${configSchemaParse.error}`);
      return;
    }
    if (!outputSchemaParse.ok) {
      setSubmitError(`Output schema: ${outputSchemaParse.error}`);
      return;
    }
    if (showsManifest && !manifestParse.ok) {
      setSubmitError(`Manifest: ${manifestParse.error}`);
      return;
    }

    const manifest: Record<string, unknown> = showsManifest && manifestParse.ok
      ? { ...manifestParse.value }
      : { ...(tool?.manifest || {}) };
    if (form.type === 'code') {
      if (form.language) manifest.language = form.language;
      if (form.sourceCode) manifest.sourceCode = form.sourceCode;
    }

    const payload: Partial<Tool> = {
      ...(tool?.id ? { id: tool.id } : {}),
      name: form.name.trim(),
      description: form.description.trim(),
      type: form.type,
      manifest,
      inputSchema: inputSchemaParse.value as JsonSchema,
      configSchema: configSchemaParse.value as JsonSchema,
      outputSchema: outputSchemaParse.value as JsonSchema,
    };

    setSubmitting(true);
    try {
      await onSubmit(payload);
      onClose();
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : 'Failed to save tool');
    } finally {
      setSubmitting(false);
    }
  };

  const title = isEditing ? 'Edit Tool' : 'Add Tool';

  return (
    <div
      className="modal-overlay"
      onClick={handleClose}
      style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.6)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000 }}
    >
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
        style={{ background: '#1e293b', padding: '20px', borderRadius: '8px', maxWidth: '700px', width: '90%', maxHeight: '80vh', overflowY: 'auto' }}
      >
        <div className="panel-header" style={{ marginBottom: 12, justifyContent: 'space-between' }}>
          <h3 style={{ margin: 0 }}>{title}</h3>
          <button
            type="button"
            onClick={handleClose}
            disabled={effectiveSubmitting}
            aria-label={isEditing ? 'Close edit' : 'Close add tool'}
            style={{ background: 'transparent', border: 'none', color: '#94a3b8', fontSize: 18, cursor: 'pointer', padding: '2px 6px' }}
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
              onChange={(e) => setField('name', e.target.value)}
              required
            />
            {errors.name && <span className="field-error" style={fieldErrorStyle}>{errors.name}</span>}
          </label>

          <label className="field-label" style={fieldLabelStyle}>
            Description
            <textarea
              placeholder="Description"
              aria-label="Description"
              value={form.description}
              onChange={(e) => setField('description', e.target.value)}
              required
              rows={2}
            />
            {errors.description && <span className="field-error" style={fieldErrorStyle}>{errors.description}</span>}
          </label>

          <label className="field-label" style={fieldLabelStyle}>
            Type
            <select
              aria-label="Type"
              value={form.type}
              onChange={(e) => setField('type', e.target.value as ToolType)}
            >
              {TYPE_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </select>
          </label>

          {form.type === 'code' && (
            <>
              <label className="field-label" style={fieldLabelStyle}>
                Language
                <select
                  aria-label="Language"
                  value={form.language}
                  onChange={(e) => setField('language', e.target.value)}
                >
                  {LANGUAGE_OPTIONS.map((language) => (
                    <option key={language} value={language}>{language}</option>
                  ))}
                </select>
              </label>
              <label className="field-label" style={fieldLabelStyle}>
                Source Code
                <textarea
                  aria-label="Source Code"
                  rows={10}
                  value={form.sourceCode}
                  onChange={(e) => setField('sourceCode', e.target.value)}
                  spellCheck={false}
                  placeholder="Paste or write tool code here"
                  style={jsonTextareaStyle}
                />
              </label>
            </>
          )}

          {showsManifest && manifestField && (
            <label className="field-label" style={fieldLabelStyle}>
              {manifestField.label}
              <textarea
                aria-label="Manifest"
                rows={4}
                value={form.manifestText}
                onChange={(e) => setField('manifestText', e.target.value)}
                spellCheck={false}
                className={manifestParse.ok ? '' : 'invalid'}
                placeholder={manifestField.placeholder}
                style={jsonTextareaStyle}
              />
              {!manifestParse.ok && <span className="field-error" style={fieldErrorStyle}>{manifestParse.error}</span>}
            </label>
          )}

          <label className="field-label" style={fieldLabelStyle}>
            Input Schema (JSON)
            <textarea
              aria-label="Input Schema"
              rows={6}
              value={form.inputSchemaText}
              onChange={(e) => setField('inputSchemaText', e.target.value)}
              spellCheck={false}
              className={inputSchemaParse.ok ? '' : 'invalid'}
              style={jsonTextareaStyle}
            />
            {!inputSchemaParse.ok && <span className="field-error" style={fieldErrorStyle}>{inputSchemaParse.error}</span>}
          </label>

          <label className="field-label" style={fieldLabelStyle}>
            Config Schema (JSON)
            <textarea
              aria-label="Config Schema"
              rows={6}
              value={form.configSchemaText}
              onChange={(e) => setField('configSchemaText', e.target.value)}
              spellCheck={false}
              className={configSchemaParse.ok ? '' : 'invalid'}
              style={jsonTextareaStyle}
            />
            {!configSchemaParse.ok && <span className="field-error" style={fieldErrorStyle}>{configSchemaParse.error}</span>}
          </label>

          <label className="field-label" style={fieldLabelStyle}>
            Output Schema (JSON)
            <textarea
              aria-label="Output Schema"
              rows={6}
              value={form.outputSchemaText}
              onChange={(e) => setField('outputSchemaText', e.target.value)}
              spellCheck={false}
              className={outputSchemaParse.ok ? '' : 'invalid'}
              style={jsonTextareaStyle}
            />
            {!outputSchemaParse.ok && <span className="field-error" style={fieldErrorStyle}>{outputSchemaParse.error}</span>}
          </label>

          {submitError && <div className="error-banner" role="alert">{submitError}</div>}

          <div style={{ display: 'flex', gap: 8 }}>
            <button type="submit" disabled={effectiveSubmitting}>
              {effectiveSubmitting ? (isEditing ? 'Saving…' : 'Adding…') : (isEditing ? 'Save Changes' : 'Add Tool')}
            </button>
            <button type="button" className="secondary" onClick={handleClose} disabled={effectiveSubmitting}>
              Cancel
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export default ToolForm;
