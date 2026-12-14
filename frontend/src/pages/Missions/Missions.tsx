import { useMissionActions } from './hooks/useMissionActions';
import { useMissionCreate } from './hooks/useMissionCreate';
import { useMissionList } from './hooks/useMissionList';
import { useMissionsData } from './hooks/useMissionsData';
import { CreateMissionForm } from './components/CreateMissionForm';
import { MissionsSummary } from './components/MissionsSummary';
import { RecurringMissions } from './components/RecurringMissions';
import { MissionsTable } from './components/MissionsTable';

const Missions = () => {
  const data = useMissionsData();
  const create = useMissionCreate();
  const list = useMissionList(data.missions);
  const actions = useMissionActions();

  return (
    <div className="page">
      <h1>Missions</h1>
      {create.startError && <div className="error-banner">{create.startError}</div>}
      {data.missionsError && <div className="error-banner">{data.missionsError}</div>}
      {data.recurringSchedulesError && <div className="error-banner">{data.recurringSchedulesError}</div>}

      {create.showCreate ? (
        <CreateMissionForm
          missionId={create.missionId}
          setMissionId={create.setMissionId}
          prompt={create.prompt}
          setPrompt={create.setPrompt}
          recurrence={create.recurrence}
          setRecurrence={create.setRecurrence}
          starting={create.starting}
          handleStart={create.handleStart}
          setShowCreate={create.setShowCreate}
        />
      ) : (
        <MissionsSummary
          counts={list.counts}
          pendingApprovals={data.pendingApprovals}
          pendingApprovalsLoading={data.pendingApprovalsLoading}
          missions={data.missions}
          onCreate={() => create.setShowCreate(true)}
        />
      )}

      <RecurringMissions
        recurringSchedules={data.recurringSchedules}
        onRefresh={data.fetchRecurringSchedules}
        onStop={create.stopRecurringSchedule}
      />

      <MissionsTable
        search={list.search}
        setSearch={list.setSearch}
        filter={list.filter}
        setFilter={list.setFilter}
        missionsLoading={data.missionsLoading}
        onRefresh={data.fetchMissions}
        selected={list.selected}
        onClearSelection={() => list.setSelected(new Set())}
        batchDeleting={list.batchDeleting}
        onDeleteSelected={list.handleDeleteSelected}
        allVisibleSelected={list.allVisibleSelected}
        onToggleSelectAll={list.toggleSelectAll}
        visibleIds={list.visibleIds}
        showLoading={data.showLoading}
        filtered={list.filtered}
        pendingApprovals={data.pendingApprovals}
        now={data.now}
        onToggleSelect={list.toggleSelect}
        onAction={actions.handleMissionAction}
        onRetry={actions.handleRetry}
        onDelete={actions.handleDelete}
      />
    </div>
  );
};

export default Missions;
