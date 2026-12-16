/**
 * Events — unified re-export facade for the ADK event system.
 *
 * This module re-exports all public APIs from the focused event modules.
 * Internal implementation details remain in their respective modules.
 */

// Types
export type {
  EventKind,
  RunStatus,
  SkillEvent,
  WriteOperation,
  StoreWrite,
  EventOrigin,
} from './types';

// Constants
export {
  COMPLETION_EVENT_SUFFIX,
  STORE_WRITE_LOG,
  LOOP_MARKER,
  MAX_EVENT_LOOP_DEPTH,
} from './constants';

// Event ID utilities
export {
  completionEventId,
  declaredEventIds,
  hasDeclaredEvent,
  emittedEventIds,
  emittedEventId,
} from './event-ids';

// Store write event utilities
export {
  storeWriteEventId,
  storeWriteEventIds,
  failedStoreWrites,
  storeWriteFailureText,
} from './store-writes';

// Skill output utilities
export {
  skillOutputWithFailedWrites,
} from './skill-output';

// Completion event builders
export {
  altersData,
  buildCompletionEvents,
} from './completion-events';

// Announced event utilities
export {
  announcedEventIds,
  isDryRun,
} from './announced-events';

// Outcome event builders
export {
  outcomeEventId,
  buildOutcomeEvent,
} from './outcome-events';

// Subscriber matching
export {
  subscriberMatches,
} from './subscriber-matches';
