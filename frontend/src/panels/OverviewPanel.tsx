import { useEffect, useMemo, useState } from 'react';
import { ToolBinding } from '../types/workspace';
import { Entity } from '../stores/entityStore';
import OutputTemplate from '../components/OutputTemplate';
import FeedSelector, { buildFeedOptions, type SkillDef, type ProducedFeedEntry } from '../components/FeedSelector';
import { useAssistantViewStore } from '../stores/assistantViewStore';
import { SchemaFields, sfClearReferenceCache, sfRunTextLandedStoreWrites, sfGetSchemaProperties as getSchemaProperties } from '../components/SchemaFields';
import WatchControls from '../components/WatchControls';
import { ApiError } from '../utils/api';
import { useSpendLimitStore } from '../stores/spendLimitStore';
import { getToolInputSchema, getToolConfigSchema, getToolDisplayName } from '../utils/workspaceHelpers';
import { MissionRecurrenceOptions, type MissionRecurrence } from '../components/MissionRecurrenceOptions';
import type { MissionScheduleRow } from '../stores/missionsStore';
import { describeMissionSchedule } from '../utils/missionSchedule';
import { Link } from 'react-router-dom';
import { withAuthHeaders } from '../utils/api';
import { deriveMemoryEntries } from '../lib/memoryEntries';

const isConfigValueMissing = (value: unknown): boolean =>
  value === undefined
  || value === null
  || value === ''
  || (Array.isArray(value) && value.length === 0);

// A skill "requires configuration" when its config schema declares required
// fields that have no value yet. When a schema declares no required fields
// (the shipped skills do not), fall back to "nothing configured yet" so a
// freshly bound skill routes the user to its settings instead of failing on Run.
const skillRequiresConfiguration = (
  configSchema: Record<string, unknown> | undefined,
  config: Record<string, unknown> | undefined,
): boolean => {
  if (!configSchema) return false;
  if (Object.keys(getSchemaProperties(configSchema)).length === 0) return false;
  const values = config || {};
  const required = Array.isArray(configSchema.required) ? configSchema.required as unknown[] : [];
  if (required.length > 0) {
    return required.some((key) => isConfigValueMissing(values[String(key)]));
  }
  return !Object.values(values).some((value) => !isConfigValueMissing(value));
};

// ---------------------------------------------------------------------------
// Automatic-run visibility (OD-27 D2)
//
// Event- and schedule-triggered skills never show a Run button, so their
// outcomes were invisible: runResults in assistantViewStore is written only by
// the Run button's handler. The tool-executor already persists every
// event-triggered run — envelope, outcome, result, error — in the user-scoped
// `internal` collection under `event-stage/<skillId>` (EventRunStaging.ts).
// This panel is the deliberate, owner-scoped read of that record: the latest
// run's outcome renders in place of the static hint. The collection stays
// closed to pickers and dashboards; only this panel reads it, and only for the
// signed-in user's own records.
// ---------------------------------------------------------------------------

interface EventStageRun {
  id?: string;
  outcome?: string;
  result?: unknown;
  error?: string;
  recordedAt?: string;
  emittedAt?: string;
}

interface EventStageRecord {
  runs?: EventStageRun[];
}

/** The latest non-staged run, newest first — a run still marked `staged` never happened yet. Pure. */
export const opLatestFinishedRun = (record: EventStageRecord | null | undefined): EventStageRun | null => {
  const runs = record && Array.isArray(record.runs) ? record.runs : [];
  const finished = runs.filter((run) => run && (run.outcome === 'success' || run.outcome === 'failed' || run.outcome === 'aborted'));
  return finished.length > 0 ? finished[0] : null;
};

/**
 * Fetch the user-scoped event-stage record for one skill through the gateway.
 * Resolves null when no record exists (404 — the skill simply has not run) or
 * when the fetch fails; the caller cannot and must not distinguish the two as
 * a crash — both degrade to the static hint.
 */
const opFetchEventStageRaw = async (skillId: string): Promise<{ record: EventStageRecord | null; missing: boolean }> => {
  try {
    const url = `/api/tool-executor/skill-store/internal/${encodeURIComponent(`event-stage/${skillId}`)}`;
    const res = await fetch(url, withAuthHeaders());
    if (!res.ok) return { record: null, missing: res.status === 404 };
    const body = await res.json();
    // New shape: 200 with `{ record: null }` when the key has never been written
    // (skill-store GET no longer 404s for missing keys — that conflated "never
    // written" with "wrong owner/tenant"). Accept it directly.
    if (body && typeof body === 'object' && (body as Record<string, unknown>).record === null) {
      return { record: null, missing: true };
    }
    // The route answers `{ success, source, ...storeRecord }` — the staged
    // payload rides under the store wrapper's `data` field, and inside it the
    // skill-store record carries its own `data` field holding `{ skillId, runs }`
    // (observed live: body.data.data.runs). Unwrap both levels, stopping at
    // the object that actually holds the runs array so a shape change degrades to
    // the hint rather than a crash.
    let record: unknown = body && typeof body === 'object' && (body as Record<string, unknown>).data !== undefined
      ? (body as Record<string, unknown>).data
      : body;
    if (
      record && typeof record === 'object' && !Array.isArray((record as Record<string, unknown>).runs)
      && (record as Record<string, unknown>).data && typeof (record as Record<string, unknown>).data === 'object'
    ) {
      record = (record as Record<string, unknown>).data;
    }
    return {
      record: record && typeof record === 'object' ? (record as EventStageRecord) : null,
      missing: false,
    };
  } catch {
    // A thrown fetch is ambiguous (network vs client error) — never treat it as
    // a definitive absence.
    return { record: null, missing: false };
  }
};

/**
 * Fetch the user-scoped event-stage record for one skill through the gateway.
 * Resolves null when no record exists (the skill simply has not run) or
 * when the fetch fails; the caller cannot and must not distinguish the two as
 * a crash — both degrade to the static hint.
 */
export const opFetchEventStage = async (skillId: string): Promise<EventStageRecord | null> =>
  (await opFetchEventStageRaw(skillId)).record;

/**
 * OD-52 D3: a fetcher with a mount-scoped negative cache. A skillId whose
 * lookup came back 404 resolves null from the cache on every later call in
 * this mount — no network call — so a fresh workspace stops spraying one 404
 * per skill per re-render of the fetch effect. Only a definitive 404 is
 * cached: a thrown fetch may be transient, and a found record means the skill
 * has run. The cache lives with the fetcher instance, so creating a fresh one
 * per panel mount clears it — a skill that runs later in the session still
 * loads its stage record after the panel remounts.
 */
export const opCreateEventStageFetcher = (): ((skillId: string) => Promise<EventStageRecord | null>) => {
  const absent = new Set<string>();
  return async (skillId) => {
    if (absent.has(skillId)) return null;
    const { record, missing } = await opFetchEventStageRaw(skillId);
    if (missing) absent.add(skillId);
    return record;
  };
};

/** Renders one automatic run's outcome honestly: success shows the result, failure shows the error. */
const AutomaticRunOutcome = ({ run, outputSchema }: { run: EventStageRun; outputSchema: Record<string, unknown> | undefined }) => {
  if (run.outcome === 'failed' || run.outcome === 'aborted') {
    return (
      <div className="skill-result error" role="alert">
        <h6>Automatic run {run.outcome}</h6>
        <div className="result-field">{run.error || 'The run reported failure without an error message.'}</div>
      </div>
    );
  }
  return (
    <div className="skill-result success">
      <h6>Latest automatic run</h6>
      <OutputTemplate outputSchema={outputSchema} result={run.result} />
    </div>
  );
};

interface OverviewPanelProps {
  entity: Entity;
  toolBindings: ToolBinding[];
  availableSkills: Array<{ id: string; key?: string; name: string; description: string; configSchema?: Record<string, unknown>; inputSchema?: Record<string, unknown>; manifest?: Record<string, unknown>; triggers?: Array<Record<string, unknown>>; outputSchema?: Record<string, unknown> }>;
  knowledgeEntries: Array<{ id: string; title: string; content: string; source?: string }>;
  transactionGuidanceEntries: string[];
  memoryContext: Record<string, unknown>;
  missionInput: string;
  setMissionInput: (value: string) => void;
  recurrence: MissionRecurrence | null;
  setRecurrence: (value: MissionRecurrence | null) => void;
  recurringMissions: MissionScheduleRow[];
  stopRecurringMission: (scheduleId: string) => void | Promise<void>;
  running: boolean;
  runMission: () => void;
}

export const OverviewPanel = ({
  entity,
  toolBindings,
  availableSkills,
  knowledgeEntries,
  transactionGuidanceEntries,
  memoryContext,
  missionInput,
  setMissionInput,
  recurrence,
  setRecurrence,
  recurringMissions,
  stopRecurringMission,
  running,
  runMission,
}: OverviewPanelProps) => {
  const enabledTools = toolBindings.filter((t) => t.enabled);

  const enabledSkills: SkillDef[] = enabledTools.map((tool) => {
    const skill = availableSkills.find((s) => s.id === tool.name || s.name === tool.name);
    return {
      id: skill?.id ?? tool.name,
      key: skill?.key ?? tool.name,
      name: skill?.name ?? tool.displayName ?? tool.name,
      description: skill?.description ?? tool.description,
      produces: (skill?.manifest?.produces as ProducedFeedEntry[]) ?? [],
      outputSchema: skill?.outputSchema ?? tool.inputSchema,
      inputSchema: tool.inputSchema,
      configSchema: tool.configSchema,
      manifest: skill?.manifest,
      triggers: skill?.triggers,
    } as SkillDef;
  });

  const getDisplayName = (tool: ToolBinding) => getToolDisplayName(tool, availableSkills);
  const getConfigSchema = (tool: ToolBinding) => getToolConfigSchema(tool, availableSkills);
  const getInputSchema = (tool: ToolBinding) => getToolInputSchema(tool, availableSkills);

  const view = useAssistantViewStore((s) => s.getOrCreate(entity.id));
  const runInputs = view.runInputs;
  const runResults = view.runResults;
  const runningMap = view.runningMap;
  const setField = useAssistantViewStore((s) => s.setField);
  // Refused tool runs feed the global limit-reached notice; clearing stays
  // owned by the next successful Brain completion in pages/Brain.tsx.
  const recordSpendRefusal = useSpendLimitStore((s) => s.recordRefusalFromError);

  const isUserTriggered = (tool: ToolBinding): boolean => {
    const skill = availableSkills.find((s) => s.id === tool.name || s.name === tool.name);
    const skillTriggers = skill?.triggers as Array<{ kind: string }> | undefined;
    return Array.isArray(skillTriggers) && skillTriggers.some((t) => t.kind === 'user');
  };

  // OD-27 D2: hydrate automatic-run outcomes from the user-scoped event-stage
  // records. Only non-user-triggered skills are fetched — user-triggered skills
  // already surface their results through runResults. The fetch re-runs when a
  // user-triggered run lands (runResults identity changes), so an automatic run
  // dispatched by that save appears without a page reload.
  const automaticSkillIds = useMemo(
    () => toolBindings
      .filter((t) => t.enabled && !isUserTriggered(t))
      .map((t) => t.name),
    [toolBindings, availableSkills],
  );
  const [eventStage, setEventStage] = useState<Record<string, EventStageRecord | null>>({});

  // OD-52 D3: one cached fetcher per panel mount. Its 404 negative cache dies
  // with the mount, so a skill that runs later in the session still loads its
  // stage record when the panel remounts.
  const fetchEventStage = useMemo(() => opCreateEventStageFetcher(), []);

  useEffect(() => {
    let active = true;
    automaticSkillIds.forEach((skillId) => {
      void fetchEventStage(skillId).then((record) => {
        if (active) setEventStage((prev) => ({ ...prev, [skillId]: record }));
      });
    });
    return () => { active = false; };
  }, [automaticSkillIds, runResults, fetchEventStage]);

  const feedOptions = buildFeedOptions(availableSkills as SkillDef[], enabledSkills);

  const handleRunTool = async (tool: ToolBinding) => {
    setField(entity.id, 'runningMap', { ...runningMap, [tool.name]: true });
    try {
      const args = runInputs[tool.name] || {};
      const executePath = `/api/workers/assistants/${encodeURIComponent(entity.id)}/tools/execute`;
      const res = await fetch(executePath, withAuthHeaders({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: tool.name, arguments: args }),
      }));
      const resultText = await res.text();
      // Worker-pool propagates Brain's 429 refusal contract verbatim on
      // refused runs (review finding B), so route it into the global notice.
      // recordRefusalFromError records only well-formed SPEND_LIMIT_REACHED
      // payloads — a malformed body or other status never triggers it.
      if (res.status === 429) {
        let body: unknown;
        try {
          body = JSON.parse(resultText);
        } catch {
          body = undefined;
        }
        recordSpendRefusal(new ApiError(res.status, res.statusText, executePath, body));
      }
      setField(entity.id, 'runResults', { ...runResults, [tool.name]: resultText });
      // A run that landed a store write just changed what the reference pickers
      // read. Drop the cache so mounted pickers re-fetch now — a cached empty
      // or pre-save list would otherwise stick until a page reload. The run's
      // own write log (`storeWrites[].ok`) decides; a run that wrote nothing
      // leaves the cache — and the pickers — alone.
      if (sfRunTextLandedStoreWrites(resultText)) {
        sfClearReferenceCache();
      }
    } catch (err) {
      setField(entity.id, 'runResults', { ...runResults, [tool.name]: String(err instanceof Error ? err.message : err) });
    } finally {
      setField(entity.id, 'runningMap', { ...runningMap, [tool.name]: false });
    }
  };

  return (
    <div className="grid two-col">
      <div className="card">
        <h3>About</h3>
        <p>{entity.description}</p>
        <div className="meta-grid">
          <div><strong>Skills Bound:</strong> {enabledTools.length}</div>
          <div><strong>Knowledge Entries:</strong> {knowledgeEntries.length}</div>
          <div><strong>Behavior Rules:</strong> {transactionGuidanceEntries.length}</div>
          {/* Same shared derivation as MemoryPanel: one entry = one key inside memory.context. */}
          <div><strong>Memory Entries:</strong> {deriveMemoryEntries(memoryContext).entries.length}</div>
        </div>
      </div>

      <div className="card">
        <h3>Quick Actions</h3>
        <div className="form">
          <textarea
            className="mission-instructions"
            placeholder="Run a mission with this entity..."
            value={missionInput}
            onChange={(e) => setMissionInput(e.target.value)}
            rows={7}
          />
          <MissionRecurrenceOptions value={recurrence} onChange={setRecurrence} />
          <button onClick={runMission} disabled={running || !missionInput.trim()}>
            {running ? 'Running...' : recurrence ? 'Schedule Mission' : 'Run Mission'}
          </button>
          <p className="hint">
          Mission will use {enabledTools.length} bound skills
             · {knowledgeEntries.length} knowledge entries · {transactionGuidanceEntries.length} behavior rules
          </p>
        </div>
      </div>

      <div className="card" style={{ gridColumn: '1 / -1' }}>
        <h3>Recurring Missions</h3>
        {recurringMissions.length === 0 ? (
          <p>No recurring missions are scheduled for this Assistant.</p>
        ) : (
          <div className="mission-schedule-list">
            {recurringMissions.map((mission) => (
              <div className="mission-schedule-row" key={mission.scheduleId}>
                <div>
                  <Link to="/missions">{mission.missionId}</Link>
                  <div className="hint">
                    {mission.cronSchedule ? describeMissionSchedule(mission.cronSchedule) : 'Schedule unavailable'}
                  </div>
                </div>
                <button
                  className="danger small"
                  onClick={() => void stopRecurringMission(mission.scheduleId)}
                >
                  Stop schedule
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="card" style={{ gridColumn: '1 / -1' }}>
        <h3>Skills</h3>
        {enabledTools.length === 0 ? (
          <p>No skills bound to this assistant.</p>
        ) : (
          enabledTools
            .map((tool) => {
              const inputSchema = getInputSchema(tool);
              const configSchema = getConfigSchema(tool);
              const skill = availableSkills.find((s) => s.id === tool.name || s.name === tool.name);
              const outputSchema = skill?.outputSchema;
              const hasSettings = Object.keys(getSchemaProperties(configSchema)).length > 0;
              const hasInputs = Object.keys(getSchemaProperties(inputSchema)).length > 0;
              const toolRunInputs = runInputs[tool.name] || {};
              const toolRunResult = runResults[tool.name];
              const toolRunning = runningMap[tool.name];
              const userTriggered = isUserTriggered(tool);
              const hasOutput = !!toolRunResult;
              const needsConfiguration = userTriggered && skillRequiresConfiguration(configSchema, tool.config);

              const openSkillSettings = () => {
                useAssistantViewStore.getState().setModel(entity.id, {
                  activeTab: 'tool-settings',
                  pendingConfigSkill: tool.name,
                });
              };

              return (
                <div key={tool.name} className="card skill-panel">
                   <h4>{getDisplayName(tool)}</h4>
                   <div className="skill-body">
                     {hasSettings && (
                       <div className="skill-settings-summary">
                         {/* Opens the Skill Settings tab, which holds this skill's config
                             editor. */}
                         <button className="secondary" onClick={() => useAssistantViewStore.getState().setField(entity.id, 'activeTab', 'tool-settings')}>
                           Settings
                         </button>
                       </div>
                     )}
                    <div className="skill-runtime">
                      {userTriggered ? (
                        <>
                          {hasInputs && (
                            <SchemaFields
                              schema={inputSchema}
                              values={toolRunInputs}
                              onChange={(key, value) => setField(entity.id, 'runInputs', {
                                ...runInputs,
                                [tool.name]: { ...(runInputs[tool.name] || {}), [key]: value },
                              })}
                              namePrefix={`overview-${tool.name}`}
                            />
                          )}
                          {skill?.manifest?.consumes && Array.isArray(skill.manifest.consumes) && skill.manifest.consumes.length > 0 ? (
                            <FeedSelector
                              consumes={(skill.manifest.consumes as string[])}
                              availableFeeds={feedOptions}
                              value={typeof toolRunInputs._feed === 'string' ? toolRunInputs._feed : ''}
                              onChange={(feedKey) => setField(entity.id, 'runInputs', {
                                ...runInputs,
                                [tool.name]: { ...(toolRunInputs as Record<string, unknown>), _feed: feedKey },
                              })}
                              label="Data Feed"
                              placeholder="Select a feed"
                            />
                          ) : null}
                          <div className="skill-run-actions">
                            {needsConfiguration ? (
                              <button
                                type="button"
                                className="secondary"
                                onClick={openSkillSettings}
                              >
                                Please configure
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() => handleRunTool(tool)}
                                disabled={toolRunning}
                              >
                                {toolRunning ? 'Running…' : (typeof skill?.manifest?.actionLabel === 'string' && skill.manifest.actionLabel.trim()) || 'Run'}
                              </button>
                            )}
                            {tool.name === 'career-job-discovery' && (
                              <WatchControls skillId={tool.name} defaultQuery={String((toolRunInputs && (toolRunInputs as Record<string, unknown>).query) || '')} />
                            )}
                          </div>
                        </>
                      ) : hasOutput ? null : (() => {
                        // OD-27 D2: an automatic skill's outcome comes from the
                        // backend event-stage record, not ephemeral runResults.
                        const stagedRun = opLatestFinishedRun(eventStage[tool.name]);
                        if (stagedRun) {
                          return <AutomaticRunOutcome run={stagedRun} outputSchema={outputSchema} />;
                        }
                        return (
                          <p className="hint">
                            This automatic tool has not been used yet. Output will appear here when it has been used.
                          </p>
                        );
                      })()}
                      {hasOutput && (
                        <OutputTemplate outputSchema={outputSchema} result={toolRunResult} />
                      )}
                    </div>
                  </div>
                </div>
              );
            })
            .filter(Boolean)
        )}
      </div>
    </div>
  );
};
