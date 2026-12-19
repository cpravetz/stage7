import { OverviewPanel } from '../../panels/OverviewPanel';
import { ToolsPanel } from '../../panels/ToolsPanel';
import { ConfigurationPanel } from '../../panels/ConfigurationPanel';
import { MemoryPanel } from '../../panels/MemoryPanel';
import { MissionsPanel } from '../../panels/MissionsPanel';
import { HITLPanel } from '../../panels/HITLPanel';
import ExternalSurfacePanel from '../../panels/ExternalSurfacePanel';
import type { TabKey } from '../../stores/assistantViewStore';
import { LiveFeedPanel } from '../../components/LiveFeedPanel';
import { useEntityWorkspace } from './hooks/useEntityWorkspace';

const BASE_TABS: TabKey[] = ['overview', 'tool-settings', 'configuration', 'memory', 'missions', 'hitl'];

/** Tab label for a declarative surface key: the surface's configured title. */
const surfaceTabLabel = (entity: { surfaces?: Record<string, { title?: string }> }, surfaceId: string): string =>
  entity.surfaces?.[surfaceId]?.title || surfaceId;

const EntityWorkspace = () => {
  const w = useEntityWorkspace();
  const { entity } = w;
  // OD-46 Part 2: surface tabs mount from the assistant's declarative
  // `surfaces` configuration — no assistant-id conditionals. An assistant
  // with no surfaces block renders the base tabs only.
  const surfaceEntries = Object.entries(entity?.surfaces ?? {});
  const entityTabs: TabKey[] = [
    ...BASE_TABS,
    ...surfaceEntries.map(([surfaceId]) => `surface:${surfaceId}` as TabKey),
  ];

  if (!entity) {
    return (
      <div className="page">
        <h1>Loading assistant…</h1>
        <div className="loading">Loading entity...</div>
      </div>
    );
  }

  return (
    <div className="page entity-workspace">
      {w.error && (
        <div className="error-banner">
          <span>{w.error}</span>
          <button onClick={() => w.setError(null)} className="close-btn" aria-label="Dismiss error">&times;</button>
        </div>
      )}

      <div className="entity-header">
        <div>
          <h1>{entity.name}</h1>
          <span className={`badge ${entity.status}`}>{entity.status}</span>
          <span className="badge">{entity.type}</span>
          {entity.metadata && typeof (entity.metadata as Record<string, unknown>).category !== 'undefined' && (
            <span className="badge info">{String((entity.metadata as Record<string, unknown>).category)}</span>
          )}
          <span className="badge active">Active</span>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <button className="secondary" onClick={() => w.navigate('/')}>Back to Dashboard</button>
        </div>
      </div>

      <div className="entity-tabs">
        {entityTabs.map((tab) => (
          <button
            key={tab}
            className={w.activeTab === tab ? 'tab active' : 'tab'}
            onClick={() => w.setActiveTab(tab)}
          >
            {tab === 'hitl'
              ? 'Human Review'
              : tab === 'tool-settings'
                ? 'Skill Settings'
                : tab.startsWith('surface:')
                  ? surfaceTabLabel(entity, tab.slice('surface:'.length))
                  : tab.charAt(0).toUpperCase() + tab.slice(1)}
          </button>
        ))}
      </div>

      <div className="entity-content">
        {w.activeTab === 'overview' && (
          <OverviewPanel
            entity={entity}
            toolBindings={w.toolBindings}
            availableSkills={w.availableSkills}
            knowledgeEntries={w.knowledgeEntries}
            transactionGuidanceEntries={w.transactionGuidanceEntries}
            memoryContext={w.memoryContext}
            missionInput={w.missionInput}
            setMissionInput={w.setMissionInput}
            recurrence={w.missionRecurrence}
            setRecurrence={w.setMissionRecurrence}
            recurringMissions={w.recurringSchedules.filter((schedule: any) => schedule.assistantId === entity.id)}
            stopRecurringMission={w.stopRecurringMission}
            running={w.running}
            runMission={w.runMission}
          />
        )}

        {w.activeTab === 'tool-settings' && (
          <ToolsPanel
            toolBindings={w.toolBindings}
            availableTools={w.availableTools}
            availableSkills={w.availableSkills}
            saving={w.saving}
            saveError={w.saveError}
            saveConfiguration={w.saveConfiguration}
            toggleToolBinding={w.toggleToolBinding}
            removeCustomTool={w.removeCustomTool}
            scheduleSave={w.scheduleSave}
            entity={entity}
          />
        )}

        {w.activeTab === 'configuration' && (
          <ConfigurationPanel
            editingSystemPrompt={w.editingSystemPrompt}
            setEditingSystemPrompt={w.setEditingSystemPrompt}
            transactionGuidanceEntries={w.transactionGuidanceEntries}
            transactionInput={w.transactionInput}
            setTransactionInput={w.setTransactionInput}
            addTransactionGuidance={w.addTransactionGuidance}
            removeTransactionGuidance={w.removeTransactionGuidance}
            knowledgeEntries={w.knowledgeEntries}
            knowledgeTitle={w.knowledgeTitle}
            setKnowledgeTitle={w.setKnowledgeTitle}
            knowledgeContent={w.knowledgeContent}
            setKnowledgeContent={w.setKnowledgeContent}
            knowledgeSource={w.knowledgeSource}
            setKnowledgeSource={w.setKnowledgeSource}
            addKnowledgeEntry={w.addKnowledgeEntry}
            removeKnowledgeEntry={w.removeKnowledgeEntry}
            metadataConfig={w.metadataConfig}
            setMetadataConfig={w.setMetadataConfig}
            saving={w.saving}
            saveError={w.saveError}
            saveConfiguration={w.saveConfiguration}
          />
        )}

        {w.activeTab === 'memory' && (
          <MemoryPanel
            memoryContext={w.memoryContext}
            setMemoryContext={w.updateMemoryContext}
          />
        )}

        {w.activeTab === 'missions' && (
          <MissionsPanel
            missionHistory={w.missionHistory}
          />
        )}

        {w.activeTab === 'hitl' && (
          <HITLPanel
            hitlApprovals={w.hitlApprovals}
            loadingApprovals={w.loadingApprovals}
            actionError={w.hitlActionError}
            entity={entity}
            handleHITLAction={w.handleHITLAction}
          />
        )}

        {w.activeTab.startsWith('surface:') && (
          <ExternalSurfacePanel
            surfaceId={w.activeTab.slice('surface:'.length)}
            surface={entity.surfaces?.[w.activeTab.slice('surface:'.length)]}
          />
        )}
      </div>

      <LiveFeedPanel
        events={w.events}
        connected={w.connected}
        entityId={entity?.id}
      />
    </div>
  );
};

export default EntityWorkspace;
