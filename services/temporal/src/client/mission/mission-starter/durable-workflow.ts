import { logger } from '@stage7/shared';
import { WorkflowInput } from '../../../types/workflow';
import { isWorkflowAlreadyStartedError } from '../WatchManager';
import { MissionStarterDeps } from './deps';

export async function startDurableMissionWorkflow(
  deps: MissionStarterDeps,
  workflowId: string,
  input: WorkflowInput,
): Promise<boolean> {
  const temporal = deps.temporal as unknown as {
    startDurableMissionWorkflow?: (workflowType: string, workflowId: string, input: WorkflowInput) => Promise<unknown>;
  };
  if (typeof temporal.startDurableMissionWorkflow !== 'function') return false;
  try {
    await temporal.startDurableMissionWorkflow('MissionWorkflow', workflowId, input);
    logger.info({ workflowId }, 'Mission workflow started durably');
    return true;
  } catch (error) {
    if (isWorkflowAlreadyStartedError(error)) {
      logger.debug({ workflowId }, 'Mission workflow already running durably');
      return true;
    }
    logger.warn(
      { workflowId, err: error instanceof Error ? error.message : String(error) },
      'Mission workflow could not be started durably; using the direct path',
    );
    return false;
  }
}
