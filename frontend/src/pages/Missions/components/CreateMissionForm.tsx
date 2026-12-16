import type { Dispatch, SetStateAction } from 'react';
import { MissionRecurrenceOptions, type MissionRecurrence } from '../../../components/MissionRecurrenceOptions';

interface CreateMissionFormProps {
  missionId: string;
  setMissionId: Dispatch<SetStateAction<string>>;
  prompt: string;
  setPrompt: Dispatch<SetStateAction<string>>;
  recurrence: MissionRecurrence | null;
  setRecurrence: Dispatch<SetStateAction<MissionRecurrence | null>>;
  starting: boolean;
  handleStart: (e: React.FormEvent) => Promise<void>;
  setShowCreate: Dispatch<SetStateAction<boolean>>;
}

export function CreateMissionForm({
  missionId,
  setMissionId,
  prompt,
  setPrompt,
  recurrence,
  setRecurrence,
  starting,
  handleStart,
  setShowCreate,
}: CreateMissionFormProps) {
  return (
    <div className="card mission-start-expanded">
      <div className="mission-start-collapsed">
        <h3 style={{ margin: 0 }}>Start Mission</h3>
        <button className="secondary" onClick={() => setShowCreate(false)} disabled={starting}>
          Cancel
        </button>
      </div>
      <form onSubmit={handleStart} className="form">
        <input
          type="text"
          placeholder="Mission ID (optional)"
          value={missionId}
          onChange={(e) => setMissionId(e.target.value)}
        />
        <textarea
          className="mission-instructions"
          placeholder="What should the agents do?"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          required
          rows={8}
        />
        <MissionRecurrenceOptions value={recurrence} onChange={setRecurrence} />
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span className="hint">Cmd/Ctrl+Enter to submit</span>
          <button type="submit" disabled={starting || !prompt.trim()}>
            {starting ? 'Starting...' : recurrence ? 'Schedule Mission' : 'Start Mission'}
          </button>
        </div>
      </form>
    </div>
  );
}
