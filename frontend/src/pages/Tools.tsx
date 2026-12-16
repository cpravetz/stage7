import { useEffect, useRef, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { withAuthHeaders } from '../utils/api';
import { SchemaFields, sfClearReferenceCache, sfRunLandedStoreWrites } from '../components/SchemaFields';
import OutputTemplate from '../components/OutputTemplate';
import { getInitialInputValues } from '../utils/workspaceHelpers';
import { useTools, type Tool } from './Tools/hooks/useTools';
import { useToolFilters, type ToolSortField, type ToolTypeFilter } from './Tools/hooks/useToolFilters';
import { useToolExecution } from './Tools/hooks/useToolExecution';
import { getToolConfigFields, useToolCredentials } from './Tools/hooks/useToolCredentials';
import { ToolList } from './Tools/components/ToolList';
import { ToolForm } from './Tools/components/ToolForm';
import { ToolDetail } from './Tools/components/ToolDetail';
import { ToolExecutionPanel } from './Tools/components/ToolExecutionPanel';
import { ToolCredentialManager } from './Tools/components/ToolCredentialManager';
import { copyToClipboard, type AssistantWithTools } from './Tools/utils/toolHelpers';

type Tab = 'details' | 'configure' | 'test' | 'assign';
const TABS: Array<{ value: Tab; label: string }> = [
  { value: 'details', label: 'Details' }, { value: 'configure', label: 'Configure' },
  { value: 'test', label: 'Test' }, { value: 'assign', label: 'Assignments' },
];
const isTab = (v: string | null): v is Tab => v === 'details' || v === 'configure' || v === 'test' || v === 'assign';

// Assistant endpoints use fetch() directly (as the original page did for tool
// execution) instead of the shared api JSON helpers.
async function fetchJson<T>(path: string): Promise<T> {
  const r = await fetch(path, withAuthHeaders({ cache: 'no-store' }));
  if (!r.ok) throw new Error(`API error: ${r.status} ${r.statusText} for ${path}`);
  return r.json() as Promise<T>;
}
async function putJson(path: string, body: unknown): Promise<void> {
  const r = await fetch(path, withAuthHeaders({ method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
  if (!r.ok) throw new Error(`API error: ${r.status} ${r.statusText} for ${path}`);
}

const Tools = () => {
  const [searchParams] = useSearchParams();
  const { toolId: routeToolId } = useParams<{ toolId?: string }>();
  const requestedToolId = routeToolId || searchParams.get('tool');
  const requestedTab = routeToolId ? 'configure' : searchParams.get('tab');

  const { tools, isLoading, error, createTool, updateTool, deleteTool } = useTools();
  const filters = useToolFilters(tools);
  const { executeTool, isExecuting, executionResult, executionError, clearExecution } = useToolExecution();

  const [selectedToolId, setSelectedToolId] = useState<string | null>(null);
  const selectedTool = tools.find((t) => t.id === selectedToolId) || null;
  const [activeTab, setActiveTab] = useState<Tab>('details');
  const [formOpen, setFormOpen] = useState(false);
  const [editingTool, setEditingTool] = useState<Tool | null>(null);
  const [formSubmitting, setFormSubmitting] = useState(false);
  const [showExecutionPanel, setShowExecutionPanel] = useState(false);
  const [showCredentialsPanel, setShowCredentialsPanel] = useState(false);
  const [executeInputValues, setExecuteInputValues] = useState<Record<string, unknown>>({});
  const [assistants, setAssistants] = useState<AssistantWithTools[]>([]);
  const [assignAssistantId, setAssignAssistantId] = useState('');
  const toolCredentials = useToolCredentials(selectedToolId, { enabled: activeTab === 'configure' && !!selectedTool });

  const loadAssistants = async () => {
    try { setAssistants((await fetchJson<{ assistants: AssistantWithTools[] }>('/api/workers/assistants')).assistants || []); }
    catch { setAssistants([]); }
  };
  useEffect(() => { void loadAssistants(); }, []);

  // URL-based selection: tools/:toolId[/config] routes and ?tool=&tab= params.
  const appliedUrlSelectionRef = useRef<string | null>(null);
  useEffect(() => {
    if (!requestedToolId || isLoading) return;
    const requestedTool = tools.find((t) => t.id === requestedToolId);
    if (!requestedTool) return;
    const key = `${requestedToolId}:${requestedTab ?? ''}`;
    if (appliedUrlSelectionRef.current === key) return;
    appliedUrlSelectionRef.current = key;
    setSelectedToolId(requestedTool.id);
    setActiveTab(isTab(requestedTab) ? requestedTab : 'details');
  }, [isLoading, requestedTab, requestedToolId, tools]);

  useEffect(() => {
    setExecuteInputValues(getInitialInputValues(selectedTool?.inputSchema));
    setAssignAssistantId('');
    clearExecution();
  }, [selectedToolId, clearExecution]);

  const openEditForm = (tool: Tool) => { setEditingTool(tool); setSelectedToolId(tool.id); setFormOpen(true); };
  const openExecutionPanel = (tool: Tool) => { setSelectedToolId(tool.id); setShowCredentialsPanel(false); setShowExecutionPanel(true); };
  const openCredentialsPanel = (tool: Tool) => { setSelectedToolId(tool.id); setShowExecutionPanel(false); setShowCredentialsPanel(true); };
  const closePanels = () => { setShowExecutionPanel(false); setShowCredentialsPanel(false); };

  const handleFormSubmit = async (payload: Partial<Tool>) => {
    setFormSubmitting(true);
    try {
      if (editingTool?.id) {
        const updated = await updateTool(editingTool.id, { ...payload, id: editingTool.id, updatedAt: new Date().toISOString() });
        setSelectedToolId(updated.id);
      } else {
        setSelectedToolId((await createTool({ ...payload, id: `tool-${Date.now()}` })).id);
      }
      setActiveTab('details');
      closePanels();
    } finally { setFormSubmitting(false); }
  };

  const handleDeleteTool = async (tool: Tool) => {
    if (!confirm(`Delete tool "${tool.name}"? This action cannot be undone.`)) return;
    try {
      await deleteTool(tool.id);
      if (selectedToolId === tool.id) { setSelectedToolId(null); closePanels(); }
    } catch (err) { alert(err instanceof Error ? err.message : 'Failed to delete tool'); }
  };

  const handleExecute = async () => {
    if (!selectedTool || isExecuting) return;
    const result = await executeTool(selectedTool.id, executeInputValues);
    const output = result?.output as { storeWrites?: unknown } | undefined;
    if (sfRunLandedStoreWrites(output?.storeWrites)) sfClearReferenceCache();
  };

  const updateAssistantTools = async (assign: boolean) => {
    if (!selectedTool || !assignAssistantId) return;
    try {
      const full = await fetchJson<AssistantWithTools>(`/api/workers/assistants/${encodeURIComponent(assignAssistantId)}`);
      full.tools = full.tools || [];
      if (assign) {
        if (full.tools.some((t) => t.name === selectedTool.id || t.name === selectedTool.name)) { alert('Assistant already has this tool'); return; }
        full.tools.push({ name: selectedTool.id, description: selectedTool.description, inputSchema: selectedTool.inputSchema || { type: 'object', properties: {} } });
      } else {
        full.tools = full.tools.filter((t) => t.name !== selectedTool.id && t.name !== selectedTool.name);
      }
      await putJson(`/api/workers/assistants/${encodeURIComponent(assignAssistantId)}`, full);
      alert(assign ? 'Tool assigned to assistant' : 'Tool removed from assistant');
      await loadAssistants();
    } catch (err) { alert(err instanceof Error ? err.message : assign ? 'Assignment failed' : 'Remove failed'); }
  };

  const assignedAssistants = selectedTool ? assistants.filter((a) => (a.tools || []).some((t) => t.name === selectedTool.id || t.name === selectedTool.name)) : [];
  const configFields = getToolConfigFields(selectedTool);
  const credentialSchema = { type: 'object', properties: configFields.properties, required: configFields.required };

  return (
    <div className="page">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
        <h1 style={{ margin: 0 }}>Tool Executor</h1>
        <button type="button" onClick={() => { setEditingTool(null); setFormOpen(true); }}>Add Tool</button>
      </div>
      <div className="grid" style={{ gridTemplateColumns: 'minmax(340px, 1fr) 2fr', alignItems: 'start', gap: 16 }}>
        <ToolList
          tools={filters.filteredAndSortedTools} isLoading={isLoading} error={error}
          searchQuery={filters.searchQuery} onSearchChange={filters.setSearchQuery}
          typeFilter={filters.typeFilter} onTypeFilterChange={(f) => filters.setTypeFilter(f as ToolTypeFilter)}
          sortField={filters.sortField} onSortFieldChange={(f) => filters.setSortField(f as ToolSortField)}
          sortDirection={filters.sortDirection} onSortDirectionChange={filters.setSortDirection}
          onEditTool={openEditForm} onExecuteTool={openExecutionPanel}
          onDeleteTool={(tool) => void handleDeleteTool(tool)} onViewCredentials={openCredentialsPanel}
        />
        <div className="card" style={{ borderLeft: '1px solid #334155', minHeight: 400 }}>
          {showExecutionPanel && selectedTool ? (
            <ToolExecutionPanel tool={selectedTool} onClose={closePanels} />
          ) : showCredentialsPanel && selectedTool ? (
            <ToolCredentialManager tool={selectedTool} onClose={closePanels} />
          ) : selectedTool ? (
            <div>
              <div style={{ display: 'flex', gap: 12, marginBottom: 16, borderBottom: '1px solid #334155', alignItems: 'center' }}>
                {TABS.map((tab) => (
                  <button key={tab.value} type="button" onClick={() => setActiveTab(tab.value)}
                    style={{ background: 'transparent', border: 'none', color: activeTab === tab.value ? '#f1f5f9' : '#94a3b8', padding: '6px 0', borderBottom: activeTab === tab.value ? '2px solid #0ea5e9' : 'none' }}>
                    {tab.label}
                  </button>
                ))}
                <span style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
                  <button type="button" onClick={() => copyToClipboard(selectedTool.id)} style={{ fontSize: 11, padding: '2px 6px' }}>Copy ID</button>
                  <button type="button" onClick={() => setSelectedToolId(null)} aria-label="Close tool details"
                    style={{ background: 'transparent', border: 'none', color: '#94a3b8', fontSize: 18, cursor: 'pointer', padding: '2px 6px' }}>×</button>
                </span>
              </div>
              {activeTab === 'details' && (
                <ToolDetail tool={selectedTool} onEdit={() => openEditForm(selectedTool)}
                  onExecute={() => openExecutionPanel(selectedTool)} onDelete={() => void handleDeleteTool(selectedTool)}
                  onViewCredentials={() => openCredentialsPanel(selectedTool)} />
              )}
              {activeTab === 'configure' && (
                <div>
                  <p className="muted" style={{ marginBottom: 12 }}>Configure values for this tool's configSchema. Values are stored in the Vault.</p>
                  {configFields.fields.length === 0 ? <p className="muted">No configuration variables defined.</p> : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                      <SchemaFields schema={credentialSchema} values={toolCredentials.credentials} namePrefix="tool-credential"
                        onChange={(key, value) => toolCredentials.updateCredential(key, String(value ?? ''))} />
                      <div className="actions" style={{ marginTop: 8, display: 'flex', gap: 8 }}>
                        <button type="button" disabled={toolCredentials.isSaving} onClick={() => void toolCredentials.saveCredentials(toolCredentials.credentials)}>{toolCredentials.isSaving ? 'Saving…' : 'Save'}</button>
                        <button type="button" className="danger small" disabled={toolCredentials.isDeleting} onClick={() => void toolCredentials.deleteCredentials()}>{toolCredentials.isDeleting ? 'Deleting…' : 'Delete All'}</button>
                      </div>
                      {toolCredentials.isLoading && <span className="muted">Loading...</span>}
                      {toolCredentials.error && <div className="error-banner">{toolCredentials.error}</div>}
                      {toolCredentials.success && <div style={{ color: '#22c55e' }}>{toolCredentials.success}</div>}
                    </div>
                  )}
                </div>
              )}
              {activeTab === 'test' && (
                <div>
                  <p className="muted" style={{ marginBottom: 12 }}>Test this tool with sample inputs. Any required credentials are resolved separately from configured Vault or environment sources.</p>
                  <SchemaFields schema={(selectedTool.inputSchema || { type: 'object', properties: {} }) as Record<string, unknown>}
                    values={executeInputValues} onChange={(key, value) => setExecuteInputValues((prev) => ({ ...prev, [key]: value }))} />
                  <div className="actions" style={{ marginTop: 12 }}>
                    <button type="button" onClick={() => void handleExecute()} disabled={isExecuting}>
                      {isExecuting ? 'Executing…' : (typeof selectedTool.manifest?.actionLabel === 'string' && selectedTool.manifest.actionLabel.trim()) || 'Run'}
                    </button>
                  </div>
                  {executionError && <div className="error-banner" style={{ marginTop: 12 }}>{executionError}</div>}
                  {executionResult && (
                    <div className="card-inner" style={{ marginTop: 12 }}>
                      <h4>Result</h4>
                      <OutputTemplate outputSchema={selectedTool.outputSchema as unknown as Record<string, unknown> | undefined} result={executionResult.output ?? executionResult} />
                    </div>
                  )}
                </div>
              )}
              {activeTab === 'assign' && (
                <div>
                  <p className="muted" style={{ marginBottom: 12 }}>Assign this tool to assistants</p>
                  <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
                    <select value={assignAssistantId} onChange={(e) => setAssignAssistantId(e.target.value)} style={{ flex: 1 }}>
                      <option value="">Select assistant</option>
                      {assistants.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                    </select>
                    <button type="button" onClick={() => void updateAssistantTools(true)}>Assign</button>
                    <button type="button" onClick={() => void updateAssistantTools(false)}>Remove</button>
                  </div>
                  <h4 style={{ marginBottom: 8 }}>Assigned To</h4>
                  {assignedAssistants.length === 0 ? <p className="muted">Not assigned to any assistant</p> : (
                    <ul style={{ paddingLeft: 20 }}>{assignedAssistants.map((a) => <li key={a.id}>{a.name}</li>)}</ul>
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
      <ToolForm tool={editingTool} isOpen={formOpen} isSubmitting={formSubmitting} onSubmit={handleFormSubmit}
        onClose={() => { setFormOpen(false); setEditingTool(null); }} />
    </div>
  );
};

export default Tools;
