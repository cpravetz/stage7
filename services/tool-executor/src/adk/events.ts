/**
 * Events — what a Skill announces when it has changed something.
 *
 * Re-exports all public APIs from the focused event modules in ./events/.
 * See individual modules for documentation.
 */

export {
  // Types
  type EventKind,
  type RunStatus,
  type SkillEvent,
  type WriteOperation,
  type StoreWrite,
  type EventOrigin,
} from './events/types';

export {
  // Constants
  COMPLETION_EVENT_SUFFIX,
  STORE_WRITE_LOG,
  LOOP_MARKER,
  MAX_EVENT_LOOP_DEPTH,
  // Event ID utilities
  completionEventId,
  declaredEventIds,
  hasDeclaredEvent,
  emittedEventIds,
  emittedEventId,
  // Store write event utilities
  storeWriteEventId,
  storeWriteEventIds,
  failedStoreWrites,
  storeWriteFailureText,
  // Skill output utilities
  skillOutputWithFailedWrites,
  // Completion event builders
  altersData,
  buildCompletionEvents,
  // Announced event utilities
  announcedEventIds,
  isDryRun,
  // Outcome event builders
  outcomeEventId,
  buildOutcomeEvent,
  // Subscriber matching
  subscriberMatches,
} from './events/index';
