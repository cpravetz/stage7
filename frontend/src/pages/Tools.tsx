import { useEffect, useMemo, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { fetchJSON, postJSON, putJSON, deleteResource, withAuthHeaders } from '../utils/api';
import { SchemaFields, sfClearReferenceCache, sfRunLandedStoreWrites } from '../components/SchemaFields';
import OutputTemplate from '../components/OutputTemplate';
import { getInitialInputValues } from '../utils/workspaceHelpers';

type JsonSchema = {
  type?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  [key: string]: unknown;
};

type Tool = {
  id: string;
  name: string;
  description: string;
  type: 'code' | 'openapi' | 'mcp' | 'native' | 'reasoning';
  manifest?: Record<string, unknown>;
  inputSchema?: JsonSchema;
  configSchema?: JsonSchema;
  outputSchema?: JsonSchema;
  isSkill?: boolean;
  createdAt?: string;
  updatedAt?: string;
  triggers?: unknown[];
};

type ExecutionResult = {
  status?: string;
  output?: unknown;
  error?: string;
  [key: string]: unknown;
};

type CredentialSource = {
  label?: string;
  envVar?: string;
  vaultSecretId?: string;
  configKey?: string;
};

function getToolCredentialSources(tool: Tool): Array<{ key: string; label: string; source: string }> {
  // Credential sources are now declared inside configSchema.properties. Each
  // property entry carries the vaultSecretId / envVar / configKey metadata
  // inline.
  const rawSchema = tool.manifest?.configSchema as
    | { properties?: Record<string, Record<string, unknown>> }
    | undefined;
  const properties = rawSchema?.properties ?? {};
  return Object.entries(properties).flatMap(([key, rawSource]) => {
    if (!rawSource || typeof rawSource !== 'object') return [];
    const schema = rawSource as CredentialSource;
    const sourceLabel = schema.envVar
      ? `environment variable ${schema.envVar}`
      : schema.vaultSecretId
        ? `Vault secret ${schema.vaultSecretId}`
        : schema.configKey
          ? `tool configuration ${schema.configKey}`
          : 'no configured source';
    return [{ key, label: (schema.label as string) || key, source: sourceLabel }];
  });
}

type AssistantWithTools = {
  id: string;
  name: string;
  tools: Array<{ name: string; description?: string; inputSchema?: unknown }>;
  [key: string]: unknown;
};

const DEFAULT_SCHEMA: JsonSchema = { type: 'object', properties: {} };

const safeParseJson = (text: string): { ok: true; value: JsonSchema } | { ok: false; error: string } => {
  if (!text.trim()) return { ok: true, value: { ...DEFAULT_SCHEMA } };
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { ok: false, error: 'Must be a JSON object' };
    }
    return { ok: true, value: parsed as JsonSchema };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Invalid JSON' };
  }
};

const safeParseJsonAny = (text: string): { ok: true; value: unknown } | { ok: false; error: string } => {
  if (!text.trim()) return { ok: true, value: {} };
  try {
    const parsed = JSON.parse(text);
    return { ok: true, value: parsed };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Invalid JSON' };
  }
};

const Tools = () => {
  const [searchParams] = useSearchParams();
  const { toolId: routeToolId } = useParams<{ toolId?: string }>();
  const [tools, setTools] = useState<Tool[]>([]);
  const [assistants, setAssistants] = useState<AssistantWithTools[]>([]);
  const [assignSelection, setAssignSelection] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');

  const [selectedTool, setSelectedTool] = useState<Tool | null>(null);
  const [addMode, setAddMode] = useState(false);
  const [editMode, setEditMode] = useState(false);
  const [activeTab, setActiveTab] = useState<'details' | 'configure' | 'test' | 'assign'>('details');

  const [executeInputValues, setExecuteInputValues] = useState<Record<string, unknown>>({});
  const [executing, setExecuting] = useState(false);
  const [executeResult, setExecuteResult] = useState<ExecutionResult | null>(null);
  const [executeError, setExecuteError] = useState<string | null>(null);
  const [configValues, setConfigValues] = useState<Record<string, string>>({});
  const [configLoading, setConfigLoading] = useState(false);
  const [configSaving, setConfigSaving] = useState(false);
  const [configError, setConfigError] = useState<string | null>(null);
  const [configSuccess, setConfigSuccess] = useState<string | null>(null);

  // Add/Edit tool form state
  const [form, setForm] = useState<ToolFormState>(makeDefaultToolForm);
  const setField = <K extends keyof ToolFormState>(key: K, value: ToolFormState[K]) =>
    setForm((prev) => ({ ...prev, [key]: value }));
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);

  // MCP discovery
  const [mcpCapability, setMcpCapability] = useState('');
  const [mcpDiscovering, setMcpDiscovering] = useState(false);
  const [mcpResult, setMcpResult] = useState<{
    satisfied?: boolean;
    tool?: Partial<Tool> & { server?: string };
    message?: string;
    error?: string;
    [key: string]: unknown;
  } | null>(null);
  const requestedToolId = routeToolId || searchParams.get('tool');
  const requestedTab = routeToolId ? 'configure' : searchParams.get('tab');

  const loadTools = async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await fetchJSON<{ tools: Tool[] }>('/api/tool-executor/tools');
      const general = (data.tools || []).filter((t) => !t.isSkill);
      setTools(general);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load tools');
      setTools([]);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadTools();
    const loadAssistants = async () => {
      try {
        const data = await fetchJSON<{ assistants: AssistantWithTools[] }>('/api/workers/assistants');
        setAssistants(data.assistants || []);
      } catch {
        setAssistants([]);
      }
    };
    loadAssistants();
  }, []);

  useEffect(() => {
    if (!requestedToolId || loading || selectedTool) return;
    const requestedTool = tools.find((tool) => tool.id === requestedToolId);
    if (!requestedTool) return;
    setActiveTab(requestedTab === 'configure' ? 'configure' : 'details');
    setSelectedTool(requestedTool);
  }, [loading, requestedTab, requestedToolId, selectedTool, tools]);

  useEffect(() => {
    if (!selectedTool) return;
    setExecuteInputValues(getInitialInputValues(selectedTool.inputSchema || { type: 'object', properties: {} }));
    setExecuteResult(null);
    setExecuteError(null);
    setExecuting(false);
    setConfigValues({});
    setConfigError(null);
    setConfigSuccess(null);
    if (activeTab === 'configure') {
      loadConfigValues(selectedTool);
    }
  }, [selectedTool]);

  useEffect(() => {
    if (activeTab === 'configure') {
      loadConfigValues(selectedTool);
    }
  }, [activeTab]);

  const addInputSchemaParse = useMemo(() => safeParseJson(form.inputSchemaText), [form.inputSchemaText]);
  const addConfigSchemaParse = useMemo(() => safeParseJson(form.configSchemaText), [form.configSchemaText]);
  const addOutputSchemaParse = useMemo(() => safeParseJson(form.outputSchemaText), [form.outputSchemaText]);
  const addManifestParse = useMemo(() => safeParseJsonAny(form.manifestText), [form.manifestText]);

  const filteredTools = useMemo(() => {
    const q = search.toLowerCase().trim();
    if (!q) return tools;
    return tools.filter((t) => t.name.toLowerCase().includes(q) || t.description?.toLowerCase().includes(q) || t.type.includes(q));
  }, [tools, search]);

  const resetForm = () => {
    setForm(makeDefaultToolForm());
    setAddError(null);
    setMcpResult(null);
    setMcpCapability('');
  };

  const handleAddTool = async (e: React.FormEvent) => {
    e.preventDefault();
    setAddError(null);

    if (!addInputSchemaParse.ok) {
      setAddError(`Input schema: ${addInputSchemaParse.error}`);
      return;
    }
    if (!addConfigSchemaParse.ok) {
      setAddError(`Config schema: ${addConfigSchemaParse.error}`);
      return;
    }
    if (!addOutputSchemaParse.ok) {
      setAddError(`Output schema: ${addOutputSchemaParse.error}`);
      return;
    }
    if (!addManifestParse.ok) {
      setAddError(`Manifest: ${addManifestParse.error}`);
      return;
    }

    setAdding(true);
    try {
      const manifest: Record<string, unknown> = { ...(addManifestParse.value as Record<string, unknown>) };
      if (form.type === 'code') {
        if (form.language) manifest.language = form.language;
        if (form.sourceCode) manifest.sourceCode = form.sourceCode;
        if (form.files.length > 0) {
          manifest.files = form.files.map((f) => ({ name: f.name, size: f.size }));
        }
      }

      const payload = {
        id: `tool-${Date.now()}`,
        name: form.name,
        description: form.description,
        type: form.type,
        manifest,
        inputSchema: addInputSchemaParse.value,
        configSchema: addConfigSchemaParse.value,
        outputSchema: addOutputSchemaParse.value,
      };
      await postJSON('/api/tool-executor/tools', payload);
      resetForm();
      setAddMode(false);
      setSelectedTool(null);
      await loadTools();
    } catch (err) {
      setAddError(err instanceof Error ? err.message : 'Failed to add tool');
    } finally {
      setAdding(false);
    }
  };

  const handleUpdateTool = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedTool) return;
    setAddError(null);

    if (!addInputSchemaParse.ok) {
      setAddError(`Input schema: ${addInputSchemaParse.error}`);
      return;
    }
    if (!addConfigSchemaParse.ok) {
      setAddError(`Config schema: ${addConfigSchemaParse.error}`);
      return;
    }
    if (!addOutputSchemaParse.ok) {
      setAddError(`Output schema: ${addOutputSchemaParse.error}`);
      return;
    }
    if (!addManifestParse.ok) {
      setAddError(`Manifest: ${addManifestParse.error}`);
      return;
    }

    setAdding(true);
    try {
      const manifest: Record<string, unknown> = { ...(addManifestParse.value as Record<string, unknown>) };
      if (form.type === 'code') {
        if (form.language) manifest.language = form.language;
        if (form.sourceCode) manifest.sourceCode = form.sourceCode;
        if (form.files.length > 0) {
          manifest.files = form.files.map((f) => ({ name: f.name, size: f.size }));
        }
      }

      const payload = {
        ...selectedTool,
        name: form.name,
        description: form.description,
        type: form.type,
        manifest,
        inputSchema: addInputSchemaParse.value,
        configSchema: addConfigSchemaParse.value,
        outputSchema: addOutputSchemaParse.value,
        updatedAt: new Date().toISOString(),
      };
      await putJSON(`/api/tool-executor/tools/${encodeURIComponent(selectedTool.id)}`, payload);
      resetForm();
      setEditMode(false);
      setSelectedTool(null);
      await loadTools();
    } catch (err) {
      setAddError(err instanceof Error ? err.message : 'Failed to update tool');
    } finally {
      setAdding(false);
    }
  };

  const handleDeleteTool = async () => {
    if (!selectedTool) return;
    if (!confirm(`Delete tool "${selectedTool.name}"? This action cannot be undone.`)) return;
    try {
      await deleteResource(`/api/tool-executor/tools/${encodeURIComponent(selectedTool.id)}`);
      setSelectedTool(null);
      setEditMode(false);
      await loadTools();
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Failed to delete tool');
    }
  };

  const startEdit = () => {
    if (!selectedTool) return;
    setForm({
      name: selectedTool.name,
      description: selectedTool.description || '',
      type: selectedTool.type,
      language: (selectedTool.manifest?.language as string) || 'javascript',
      sourceCode: (selectedTool.manifest?.sourceCode as string) || '',
      manifestText: JSON.stringify(selectedTool.manifest || {}, null, 2),
      inputSchemaText: JSON.stringify(selectedTool.inputSchema || DEFAULT_SCHEMA, null, 2),
      configSchemaText: JSON.stringify(selectedTool.configSchema || selectedTool.manifest?.configSchema || DEFAULT_SCHEMA, null, 2),
      outputSchemaText: JSON.stringify(selectedTool.outputSchema || DEFAULT_SCHEMA, null, 2),
      files: [],
    });
    setAddError(null);
    setEditMode(true);
    setAddMode(false);
    setActiveTab('details');
  };

  const handleMcpDiscover = async () => {
    if (!mcpCapability.trim()) return;
    setMcpDiscovering(true);
    setMcpResult(null);
    setAddError(null);
    try {
      const res = await postJSON<{
        satisfied?: boolean;
        tool?: Partial<Tool> & { server?: string };
        message?: string;
        error?: string;
      }>('/api/tool-executor/mcp/discover', { capability: mcpCapability.trim() });
      setMcpResult(res);
      if (res?.tool) {
        const t = res.tool;
        setForm({
          name: t.name || '',
          description: t.description || '',
          type: 'mcp',
          language: form.language,
          sourceCode: '',
          inputSchemaText: JSON.stringify(t.inputSchema || DEFAULT_SCHEMA, null, 2),
          configSchemaText: JSON.stringify(t.configSchema || DEFAULT_SCHEMA, null, 2),
          outputSchemaText: JSON.stringify(t.outputSchema || DEFAULT_SCHEMA, null, 2),
          manifestText: JSON.stringify({ ...(t.manifest || {}), server: t.manifest?.server || t.server }, null, 2),
          files: [],
        });
      }
    } catch (err) {
      setAddError(err instanceof Error ? err.message : 'MCP discovery failed');
    } finally {
      setMcpDiscovering(false);
    }
  };

  const copyToClipboard = (text: string) => {
    navigator.clipboard.writeText(text).catch(() => {});
  };

  const getConfigFields = (tool: Tool | null): { fields: string[]; required: string[]; properties: Record<string, any> } => {
    if (!tool) return { fields: [], required: [], properties: {} };
    const schema = (tool.configSchema || (tool.manifest?.configSchema as any) || {}) as any;
    const properties = schema?.properties && typeof schema.properties === 'object' ? schema.properties : {};
    // Required is declared per-property (required === true), not via a root
    // required array. The root array was removed from all manifests to avoid
    // conflicting state between the two declarations.
    const required = Object.entries(properties)
      .filter(([, schema]) => (schema as { required?: boolean })?.required === true)
      .map(([field]) => field);
    const fields = Object.keys(properties);
    return { fields, required, properties };
  };

  const loadConfigValues = async (tool: Tool | null) => {
    if (!tool) return;
    const { fields } = getConfigFields(tool);
    if (fields.length === 0) {
      setConfigValues({});
      return;
    }
    setConfigLoading(true);
    setConfigError(null);
    setConfigSuccess(null);
    const newValues: Record<string, string> = {};
    try {
      for (const field of fields) {
        const name = `tool:${tool.id}:${field}`;
        try {
          // Through the gateway; the vault scopes by the bearer token's tenant.
          const data = await fetchJSON<{ plaintext: string }>(`/api/vault/secrets/name/${encodeURIComponent(name)}/decrypt`);
          newValues[field] = data.plaintext || '';
        } catch {
          newValues[field] = '';
        }
      }
      setConfigValues(newValues);
    } catch (err: any) {
      setConfigError(err?.message || 'Failed to load config values');
    } finally {
      setConfigLoading(false);
    }
  };

  const saveConfigValues = async (tool: Tool | null) => {
    if (!tool) return;
    const { fields } = getConfigFields(tool);
    if (fields.length === 0) {
      setConfigSuccess('No configuration fields');
      return;
    }
    setConfigSaving(true);
    setConfigError(null);
    setConfigSuccess(null);
    try {
      for (const field of fields) {
        const name = `tool:${tool.id}:${field}`;
        const value = configValues[field] ?? '';
        // Skip empty optional fields — the Vault rejects empty plaintext and
        // optional credential fields are resolved at execution time, not save time.
        if (value === '') continue;
        try {
          // Through the gateway; the vault scopes by the bearer token's tenant.
          await putJSON(`/api/vault/secrets/name/${encodeURIComponent(name)}`, { plaintext: value });
        } catch (err) {
          throw new Error(`Failed to save Vault setting "${field}" (${err instanceof Error ? err.message : err})`);
        }
      }
      setConfigSuccess('Configuration saved to Vault');
    } catch (err: any) {
      setConfigError(err?.message || 'Failed to save config values');
    } finally {
      setConfigSaving(false);
    }
  };

  const handleExecute = async () => {
    if (!selectedTool) return;
    setExecuting(true);
    setExecuteError(null);
    setExecuteResult(null);
    try {
      const response = await fetch(`/api/tool-executor/tools/${selectedTool.id}/execute`, withAuthHeaders({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: executeInputValues }),
      }));
      const result = await response.json() as ExecutionResult & {
        request?: { missingCredentials?: Array<{ key: string; label?: string }> };
      };
      if (response.status === 428) {
        const missing = result.request?.missingCredentials || [];
        const labels = missing.map((credential) => credential.label || credential.key);
        setExecuteError(
          labels.length > 0
            ? `Missing tool credentials: ${labels.join(', ')}. Configure the listed Vault or environment sources; credentials are not tool inputs.`
            : result.error || 'Required tool credentials are not configured.',
        );
        return;
      }
      if (!response.ok) {
        throw new Error(result.error || `API error: ${response.status} ${response.statusText}`);
      }
      setExecuteResult(result);
      // A run that landed a store write just changed what the reference pickers
      // read. Drop the cache so mounted pickers re-fetch now — a cached empty or
      // pre-save list would otherwise stick until a page reload.
      const output = result.output as { storeWrites?: unknown } | undefined;
      if (sfRunLandedStoreWrites(output?.storeWrites)) {
        sfClearReferenceCache();
      }
    } catch (err) {
      setExecuteError(err instanceof Error ? err.message : 'Execution failed');
    } finally {
      setExecuting(false);
    }
  };

  const assignToolToAssistant = async (assistantId: string) => {
    if (!selectedTool || !assistantId) return;
    try {
      const full = await fetchJSON<AssistantWithTools>(`/api/workers/assistants/${encodeURIComponent(assistantId)}`);
      full.tools = full.tools || [];
      const exists = full.tools.find((et) => et.name === selectedTool.id || et.name === selectedTool.name);
      if (exists) {
        alert('Assistant already has this tool');
        return;
      }
      full.tools.push({ name: selectedTool.id, description: selectedTool.description, inputSchema: selectedTool.inputSchema || { type: 'object', properties: {} } });
      await putJSON(`/api/workers/assistants/${encodeURIComponent(assistantId)}`, full);
      alert('Tool assigned to assistant');
      const data = await fetchJSON<{ assistants: AssistantWithTools[] }>('/api/workers/assistants');
      setAssistants(data.assistants || []);
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Assignment failed');
    }
  };

  const removeToolFromAssistant = async (assistantId: string) => {
    if (!selectedTool || !assistantId) return;
    try {
      const full = await fetchJSON<AssistantWithTools>(`/api/workers/assistants/${encodeURIComponent(assistantId)}`);
      full.tools = (full.tools || []).filter((et) => et.name !== selectedTool.id && et.name !== selectedTool.name);
      await putJSON(`/api/workers/assistants/${encodeURIComponent(assistantId)}`, full);
      alert('Tool removed from assistant');
      const data = await fetchJSON<{ assistants: AssistantWithTools[] }>('/api/workers/assistants');
      setAssistants(data.assistants || []);
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Remove failed');
    }
  };

  return (
    <div className="page">
      <h1>Tool Executor</h1>
      {error && <div className="error-banner">{error}</div>}

      <div className="grid" style={{ gridTemplateColumns: 'minmax(220px, 1fr) 3fr', alignItems: 'start', gap: 16 }}>
        <div className="card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
            <h3 style={{ margin: 0 }}>Registered Tools</h3>
            <button
              onClick={() => {
                resetForm();
                setAddMode(true);
                setEditMode(false);
                setSelectedTool(null);
                setActiveTab('details');
              }}
            >
              Add Tool
            </button>
          </div>
          <input
            type="text"
            placeholder="Search tools..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            style={{ width: '100%', marginBottom: 10, boxSizing: 'border-box' }}
          />
          {loading ? <p>Loading tools…</p> : (
            <div className="table-container" style={{ maxHeight: '60vh', overflowY: 'auto' }}>
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Name</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredTools.map((t) => (
                    <tr
                      key={t.id}
                      style={{ cursor: 'pointer' }}
                      onClick={() => {
                        setSelectedTool(t);
                        setAddMode(false);
                        setEditMode(false);
                        setActiveTab('details');
                      }}
                    >
                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <span style={{ fontWeight: selectedTool?.id === t.id && !addMode && !editMode ? 600 : 400 }}>{t.name}</span>
                          {t.isSkill && <span className="badge" style={{ background: '#6366f1' }}>skill</span>}
                        </div>
                      </td>
                    </tr>
                  ))}
                  {filteredTools.length === 0 && (
                    <tr><td>No tools found</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="card" style={{ borderLeft: '1px solid #334155', minHeight: 400 }}>
          {addMode ? (
            <div>
              <div className="panel-header" style={{ marginBottom: 12, justifyContent: 'space-between' }}>
                <h3 style={{ margin: 0 }}>Add Tool</h3>
                <button onClick={() => setAddMode(false)} aria-label="Close add tool" style={{ background: 'transparent', border: 'none', color: '#94a3b8', fontSize: 18, cursor: 'pointer', padding: '2px 6px' }}>×</button>
              </div>
              <div style={{ marginBottom: 12, padding: 10, background: '#0f172a', borderRadius: 6 }}>
                <div style={{ fontWeight: 600, marginBottom: 6 }}>Import from MCP</div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input
                    type="text"
                    placeholder="Capability/task (e.g. send email)"
                    value={mcpCapability}
                    onChange={(e) => setMcpCapability(e.target.value)}
                    style={{ flex: 1 }}
                  />
                  <button onClick={handleMcpDiscover} disabled={mcpDiscovering || !mcpCapability.trim()}>
                    {mcpDiscovering ? 'Discovering…' : 'Discover'}
                  </button>
                </div>
                {mcpResult && (
                  <div style={{ marginTop: 8, fontSize: 12, color: mcpResult.satisfied ? '#22c55e' : '#f59e0b' }}>
                    {mcpResult.message || (mcpResult.satisfied ? 'Found tool' : 'Discovery result')}
                  </div>
                )}
              </div>
              <form onSubmit={handleAddTool} className="form">
                <ToolFormFields
                  form={form}
                  onChange={setField}
                  inputSchemaParse={addInputSchemaParse}
                  configSchemaParse={addConfigSchemaParse}
                  outputSchemaParse={addOutputSchemaParse}
                  manifestParse={addManifestParse}
                  withFileUpload
                />

                {addError && <div className="error-banner">{addError}</div>}

                <button type="submit" disabled={adding || !addInputSchemaParse.ok || !addConfigSchemaParse.ok || !addOutputSchemaParse.ok || !addManifestParse.ok}>
                  {adding ? 'Adding…' : 'Add Tool'}
                </button>
              </form>
            </div>
          ) : editMode && selectedTool ? (
            <div>
              <div className="panel-header" style={{ marginBottom: 12, justifyContent: 'space-between' }}>
                <h3 style={{ margin: 0 }}>Edit Tool</h3>
                <button onClick={() => setEditMode(false)} aria-label="Close edit" style={{ background: 'transparent', border: 'none', color: '#94a3b8', fontSize: 18, cursor: 'pointer', padding: '2px 6px' }}>×</button>
              </div>
              <form onSubmit={handleUpdateTool} className="form">
                <ToolFormFields
                  form={form}
                  onChange={setField}
                  inputSchemaParse={addInputSchemaParse}
                  configSchemaParse={addConfigSchemaParse}
                  outputSchemaParse={addOutputSchemaParse}
                  manifestParse={addManifestParse}
                />

                {addError && <div className="error-banner">{addError}</div>}

                <div style={{ display: 'flex', gap: 8 }}>
                  <button type="submit" disabled={adding || !addInputSchemaParse.ok || !addConfigSchemaParse.ok || !addOutputSchemaParse.ok || !addManifestParse.ok}>
                    {adding ? 'Saving…' : 'Save Changes'}
                  </button>
                  <button type="button" onClick={() => setEditMode(false)}>Cancel</button>
                </div>
              </form>
            </div>
          ) : selectedTool ? (
            <div>
              <div className="panel-header" style={{ marginBottom: 8, justifyContent: 'space-between' }}>
                <h3 style={{ margin: 0 }}>{selectedTool.name} <span className={`badge badge-${selectedTool.type}`}>{selectedTool.type}</span></h3>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button onClick={() => setActiveTab('test')} style={{ background: '#22c55e' }}>Test</button>
                  <button onClick={startEdit}>Edit</button>
                  <button onClick={handleDeleteTool} style={{ background: '#ef4444' }}>Delete</button>
                  <button onClick={() => setSelectedTool(null)} aria-label="Close tool details" style={{ background: 'transparent', border: 'none', color: '#94a3b8', fontSize: 18, cursor: 'pointer', padding: '2px 6px' }}>×</button>
                </div>
              </div>
              <p className="muted" style={{ marginBottom: 8 }}>{selectedTool.description || '(no description)'}</p>
              <div style={{ display: 'flex', gap: 16, fontSize: 12, color: '#94a3b8', marginBottom: 12, flexWrap: 'wrap' }}>
                <span>ID: <span className="mono">{selectedTool.id}</span> <button onClick={() => copyToClipboard(selectedTool.id)} style={{ fontSize: 11, padding: '2px 6px' }}>Copy</button></span>
                {selectedTool.createdAt && <span>Created {new Date(selectedTool.createdAt).toLocaleString()}</span>}
                {selectedTool.updatedAt && <span>Updated {new Date(selectedTool.updatedAt).toLocaleString()}</span>}
                {selectedTool.isSkill && <span style={{ color: '#a5b4fc' }}>Skill</span>}
              </div>
              <div style={{ display: 'flex', gap: 12, marginBottom: 16, borderBottom: '1px solid #334155' }}>
                <button onClick={() => setActiveTab('details')} style={{ background: 'transparent', border: 'none', color: activeTab === 'details' ? '#f1f5f9' : '#94a3b8', padding: '6px 0', borderBottom: activeTab === 'details' ? '2px solid #0ea5e9' : 'none' }}>Details</button>
                <button onClick={() => setActiveTab('configure')} style={{ background: 'transparent', border: 'none', color: activeTab === 'configure' ? '#f1f5f9' : '#94a3b8', padding: '6px 0', borderBottom: activeTab === 'configure' ? '2px solid #0ea5e9' : 'none' }}>Configure</button>
                <button onClick={() => setActiveTab('test')} style={{ background: 'transparent', border: 'none', color: activeTab === 'test' ? '#f1f5f9' : '#94a3b8', padding: '6px 0', borderBottom: activeTab === 'test' ? '2px solid #0ea5e9' : 'none' }}>Test</button>
                <button onClick={() => setActiveTab('assign')} style={{ background: 'transparent', border: 'none', color: activeTab === 'assign' ? '#f1f5f9' : '#94a3b8', padding: '6px 0', borderBottom: activeTab === 'assign' ? '2px solid #0ea5e9' : 'none' }}>Assignments</button>
              </div>

              {activeTab === 'details' && (
                <div>
                  <div style={{ marginBottom: 12 }}>
                    <h4 style={{ marginBottom: 8 }}>Manifest</h4>
                    <pre className="code-block" style={{ maxHeight: 200, overflow: 'auto' }}>{JSON.stringify(selectedTool.manifest ?? {}, null, 2)}</pre>
                  </div>
                  <div style={{ marginBottom: 12 }}>
                    <h4 style={{ marginBottom: 8 }}>Input Schema</h4>
                    <pre className="code-block" style={{ maxHeight: 200, overflow: 'auto' }}>{JSON.stringify(selectedTool.inputSchema ?? {}, null, 2)}</pre>
                  </div>
                  <div style={{ marginBottom: 12 }}>
                    <h4 style={{ marginBottom: 8 }}>Config Schema</h4>
                    <pre className="code-block" style={{ maxHeight: 200, overflow: 'auto' }}>{JSON.stringify(selectedTool.configSchema ?? selectedTool.manifest?.configSchema ?? {}, null, 2)}</pre>
                  </div>
                  <div>
                    <h4 style={{ marginBottom: 8 }}>Output Schema</h4>
                    <pre className="code-block" style={{ maxHeight: 200, overflow: 'auto' }}>{JSON.stringify(selectedTool.outputSchema ?? {}, null, 2)}</pre>
                  </div>
                  {getToolCredentialSources(selectedTool).length > 0 && (
                    <div style={{ marginTop: 12 }}>
                      <h4 style={{ marginBottom: 8 }}>Runtime credentials (not tool inputs)</h4>
                      <ul style={{ margin: 0, paddingLeft: 20 }}>
                        {getToolCredentialSources(selectedTool).map((credential) => (
                          <li key={credential.key}>{credential.label}: {credential.source}</li>
                        ))}
                      </ul>
                      <p className="muted" style={{ marginBottom: 0 }}>
                        The tool executor resolves these values at runtime. They are not exposed to the Agent or entered in the tool input form.
                      </p>
                    </div>
                  )}
                </div>
              )}

              {activeTab === 'configure' && (
                <div>
                  <p className="muted" style={{ marginBottom: 12 }}>
                    Configure values for this tool's configSchema. Values are stored in the Vault.
                  </p>
                  {(() => {
                    const { fields, required, properties } = getConfigFields(selectedTool);
                    if (fields.length === 0) {
                      return <p className="muted">No configuration variables defined.</p>;
                    }
                    const requiredSet = new Set(required);
                    return (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                        {fields.map((field) => (
                          <ConfigFieldRow
                            key={field}
                            field={field}
                            description={properties[field]?.description}
                            required={requiredSet.has(field)}
                            value={configValues[field] ?? ''}
                            onChange={(val) => setConfigValues((prev) => ({ ...prev, [field]: val }))}
                          />
                        ))}
                        <div className="actions" style={{ marginTop: 8 }}>
                          <button onClick={() => saveConfigValues(selectedTool)} disabled={configSaving}>
                            {configSaving ? 'Saving…' : 'Save'}
                          </button>
                        </div>
                        {configLoading && <span className="muted">Loading...</span>}
                        {configError && <div className="error-banner">{configError}</div>}
                        {configSuccess && <div style={{ color: '#22c55e' }}>{configSuccess}</div>}
                      </div>
                    );
                  })()}
                </div>
              )}

              {activeTab === 'test' && (
                <div>
                  <p className="muted" style={{ marginBottom: 12 }}>
                    Test this tool with sample inputs. Any required credentials are resolved separately from configured Vault or environment sources.
                  </p>
                  <SchemaFields
                    schema={selectedTool.inputSchema || { type: 'object', properties: {} }}
                    values={executeInputValues}
                    onChange={(key, value) => {
                      setExecuteInputValues((prev) => ({ ...prev, [key]: value }));
                    }}
                  />
                  <div className="actions" style={{ marginTop: 12 }}>
                    <button onClick={handleExecute} disabled={executing}>
                      {executing ? 'Executing…' : (typeof selectedTool.manifest?.actionLabel === 'string' && selectedTool.manifest.actionLabel.trim()) || 'Run'}
                    </button>
                  </div>
                  {executeError && <div className="error-banner" style={{ marginTop: 12 }}>{executeError}</div>}
                  {executeResult && (
                    <div className="card-inner" style={{ marginTop: 12 }}>
                      <h4>Result</h4>
                      <OutputTemplate outputSchema={selectedTool.outputSchema} result={executeResult.output ?? executeResult} />
                    </div>
                  )}
                </div>
              )}

              {activeTab === 'assign' && (
                <div>
                  <p className="muted" style={{ marginBottom: 12 }}>Assign this tool to assistants</p>
                  <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
                    <select
                      value={assignSelection[selectedTool.id] || ''}
                      onChange={(e) => setAssignSelection({ ...assignSelection, [selectedTool.id]: e.target.value })}
                      style={{ flex: 1 }}
                    >
                      <option value="">Select assistant</option>
                      {assistants.map((a) => (
                        <option key={a.id} value={a.id}>{a.name}</option>
                      ))}
                    </select>
                    <button onClick={() => assignToolToAssistant(assignSelection[selectedTool.id])}>Assign</button>
                    <button onClick={() => removeToolFromAssistant(assignSelection[selectedTool.id])}>Remove</button>
                  </div>
                  <h4 style={{ marginBottom: 8 }}>Assigned To</h4>
                  {assistants.filter(a => (a.tools || []).some(t => t.name === selectedTool.id || t.name === selectedTool.name)).length === 0 ? (
                    <p className="muted">Not assigned to any assistant</p>
                  ) : (
                    <ul style={{ paddingLeft: 20 }}>
                      {assistants.filter(a => (a.tools || []).some(t => t.name === selectedTool.id || t.name === selectedTool.name)).map(a => (
                        <li key={a.id}>{a.name}</li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div style={{ color: '#94a3b8', textAlign: 'center', padding: 60 }}>
              <div style={{ fontSize: 16, marginBottom: 8 }}>Select a tool from the list or click Add Tool</div>
              <div style={{ fontSize: 13 }}>Manage, test, and assign tools to assistants</div>
            </div>
          )}
        </div>
      </div>

    </div>
  );
};

type ParseResult = { ok: boolean; error?: string };

type ToolFormState = {
  name: string;
  description: string;
  type: Tool['type'];
  language: string;
  sourceCode: string;
  manifestText: string;
  inputSchemaText: string;
  configSchemaText: string;
  outputSchemaText: string;
  files: File[];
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
  files: [],
});

type ToolFormFieldsProps = {
  form: ToolFormState;
  onChange: <K extends keyof ToolFormState>(key: K, value: ToolFormState[K]) => void;
  inputSchemaParse: ParseResult;
  configSchemaParse: ParseResult;
  outputSchemaParse: ParseResult;
  manifestParse: ParseResult;
  withFileUpload?: boolean;
};

const ToolFormFields = ({ form, onChange, inputSchemaParse, configSchemaParse, outputSchemaParse, manifestParse, withFileUpload }: ToolFormFieldsProps) => (
  <>
    <input type="text" placeholder="Name" value={form.name} onChange={(e) => onChange('name', e.target.value)} required />
    <textarea placeholder="Description" value={form.description} onChange={(e) => onChange('description', e.target.value)} required rows={2} />
    <select value={form.type} onChange={(e) => onChange('type', e.target.value as Tool['type'])}>
      <option value="code">Code</option>
      <option value="openapi">OpenAPI</option>
      <option value="mcp">MCP</option>
      <option value="native">Native</option>
      <option value="reasoning">Reasoning</option>
    </select>

    {form.type === 'code' && (
      <>
        <label className="field-label" style={{ display: 'flex', flexDirection: 'column', alignItems: 'stretch' }}>
          Language
          <select value={form.language} onChange={(e) => onChange('language', e.target.value)}>
            <option value="javascript">javascript</option>
            <option value="typescript">typescript</option>
            <option value="python">python</option>
            <option value="json">json</option>
          </select>
        </label>
        <label className="field-label" style={{ display: 'flex', flexDirection: 'column', alignItems: 'stretch' }}>
          Source Code
          <textarea
            rows={10}
            value={form.sourceCode}
            onChange={(e) => onChange('sourceCode', e.target.value)}
            spellCheck={false}
            placeholder="Paste or write tool code here"
            style={{ width: '100%', boxSizing: 'border-box', fontFamily: 'monospace' }}
          />
        </label>
        {withFileUpload && (
          <label className="field-label" style={{ display: 'flex', flexDirection: 'column', alignItems: 'stretch' }}>
            Upload Files (optional)
            <input
              type="file"
              multiple
              onChange={(e) => onChange('files', e.target.files ? Array.from(e.target.files) : [])}
              style={{ width: '100%' }}
            />
            {form.files.length > 0 && (
              <div style={{ fontSize: '12px', color: '#94a3b8', marginTop: 4 }}>
                {form.files.map((f) => f.name).join(', ')}
              </div>
            )}
          </label>
        )}
      </>
    )}

    {form.type === 'openapi' && (
      <label className="field-label" style={{ display: 'flex', flexDirection: 'column', alignItems: 'stretch' }}>
        Manifest (OpenAPI/urlTemplate)
        <textarea rows={4} value={form.manifestText} onChange={(e) => onChange('manifestText', e.target.value)} spellCheck={false} placeholder='{"urlTemplate": "...", ...}' style={{ width: '100%', boxSizing: 'border-box', fontFamily: 'monospace' }} />
      </label>
    )}

    {form.type === 'mcp' && (
      <label className="field-label" style={{ display: 'flex', flexDirection: 'column', alignItems: 'stretch' }}>
        Manifest (MCP server)
        <textarea rows={4} value={form.manifestText} onChange={(e) => onChange('manifestText', e.target.value)} spellCheck={false} placeholder='{"server": "...", ...}' style={{ width: '100%', boxSizing: 'border-box', fontFamily: 'monospace' }} />
      </label>
    )}

    {form.type === 'native' && (
      <label className="field-label" style={{ display: 'flex', flexDirection: 'column', alignItems: 'stretch' }}>
        Manifest (Native executor)
        <textarea rows={4} value={form.manifestText} onChange={(e) => onChange('manifestText', e.target.value)} spellCheck={false} placeholder='{"executor": "...", "vendor": "..."}' style={{ width: '100%', boxSizing: 'border-box', fontFamily: 'monospace' }} />
      </label>
    )}

    <label className="field-label" style={{ display: 'flex', flexDirection: 'column', alignItems: 'stretch' }}>
      Manifest (JSON)
      <textarea rows={4} value={form.manifestText} onChange={(e) => onChange('manifestText', e.target.value)} spellCheck={false} className={manifestParse.ok ? '' : 'invalid'} style={{ width: '100%', boxSizing: 'border-box', fontFamily: 'monospace' }} />
      {!manifestParse.ok && <span className="field-error">{manifestParse.error}</span>}
    </label>

    <label className="field-label" style={{ display: 'flex', flexDirection: 'column', alignItems: 'stretch' }}>
      Input Schema (JSON)
      <textarea rows={6} value={form.inputSchemaText} onChange={(e) => onChange('inputSchemaText', e.target.value)} spellCheck={false} className={inputSchemaParse.ok ? '' : 'invalid'} style={{ width: '100%', boxSizing: 'border-box', fontFamily: 'monospace' }} />
      {!inputSchemaParse.ok && <span className="field-error">{inputSchemaParse.error}</span>}
    </label>

    <label className="field-label" style={{ display: 'flex', flexDirection: 'column', alignItems: 'stretch' }}>
      Config Schema (JSON)
      <textarea rows={6} value={form.configSchemaText} onChange={(e) => onChange('configSchemaText', e.target.value)} spellCheck={false} className={configSchemaParse.ok ? '' : 'invalid'} style={{ width: '100%', boxSizing: 'border-box', fontFamily: 'monospace' }} />
      {!configSchemaParse.ok && <span className="field-error">{configSchemaParse.error}</span>}
    </label>

    <label className="field-label" style={{ display: 'flex', flexDirection: 'column', alignItems: 'stretch' }}>
      Output Schema (JSON)
      <textarea rows={6} value={form.outputSchemaText} onChange={(e) => onChange('outputSchemaText', e.target.value)} spellCheck={false} className={outputSchemaParse.ok ? '' : 'invalid'} style={{ width: '100%', boxSizing: 'border-box', fontFamily: 'monospace' }} />
      {!outputSchemaParse.ok && <span className="field-error">{outputSchemaParse.error}</span>}
    </label>
  </>
);

const ConfigFieldRow = ({ field, description, value, required, onChange }: { field: string; description?: string; value: string; required?: boolean; onChange: (val: string) => void }) => {
  const [show, setShow] = useState(false);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <label style={{ fontWeight: 600 }}>
        {field}
        {required ? <span style={{ color: '#f87171', marginLeft: 4 }}>*</span> : null}
      </label>
      {description && <span className="muted" style={{ fontSize: 12 }}>{description}</span>}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <input
          type={show ? 'text' : 'password'}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="Enter value"
          style={{ padding: '8px', flex: 1 }}
        />
        <button type="button" onClick={() => setShow(!show)} style={{ padding: '6px 10px' }}>
          {show ? '👁️‍🗨️ Hide' : '👁️ Show'}
        </button>
      </div>
    </div>
  );
};

export default Tools;
