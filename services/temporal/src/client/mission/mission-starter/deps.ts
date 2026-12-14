import {
  httpRequest as sharedHttpRequest,
  interServiceTimeoutMs as sharedInterServiceTimeoutMs,
  llmCallTimeoutMs as sharedLlmCallTimeoutMs,
  getBrainUrl as sharedGetBrainUrl,
} from '@stage7/shared';
import { runMissionDirect } from '../../../activities/missionActivity';
import { MissionOrchestrator } from '../../../planner/MissionOrchestrator';
import { TemporalClient } from '../../TemporalClient';
import { MissionPersistence } from '../MissionPersistence';
import { RecoveryLeaseManager } from '../RecoveryLeaseManager';
import { MissionEventBroadcaster } from './mission-event-broadcaster';

export interface MissionStarterDeps {
  temporal: TemporalClient;
  missionPersistence: MissionPersistence;
  recoveryLeaseManager: RecoveryLeaseManager;
  eventBroadcaster: MissionEventBroadcaster;
  httpRequest: typeof sharedHttpRequest;
  interServiceTimeoutMs: typeof sharedInterServiceTimeoutMs;
  llmCallTimeoutMs: typeof sharedLlmCallTimeoutMs;
  getBrainUrl: typeof sharedGetBrainUrl;
  missionOrchestrator?: MissionOrchestrator;
  directMissionRuns: Set<string>;
  missionStartedEmitted: Set<string>;
  directMissionRunner: typeof runMissionDirect;
  isDirectLeaseClaimed: () => boolean;
  setDirectLeaseClaimed: (claimed: boolean) => void;
}
