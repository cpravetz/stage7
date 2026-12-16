import { MissionPendingInteraction } from '../../../../types/workflow';
import { PersistedMissionControlRecord } from '../../MissionPersistence';
import { MissionAwaitingInputError } from '../../../MissionClient';
import type { HandleCredentialRequestFn } from './credential-submission';
import type { HandleMcpPermissionFn } from './mcp-permission';

export interface ResumeInteractionDeps {
  handleCredentialRequest: HandleCredentialRequestFn;
  handleMcpPermission: HandleMcpPermissionFn;
}

export interface ResumeContinuation {
  clarificationAnswers?: string[];
  interactionResponse?: string;
  useConfiguredCredentials?: boolean;
  continueWithMessage?: boolean;
  permissionDecision?: 'granted' | 'denied';
  permissionScope?: string;
  headers?: Record<string, string>;
}

export function createResumeInteractionHandler(deps: ResumeInteractionDeps) {
  const { handleCredentialRequest, handleMcpPermission } = deps;

  async function prepareInteractionResponse(args: {
    pendingInteraction?: MissionPendingInteraction;
    continuation: ResumeContinuation;
    record: PersistedMissionControlRecord;
  }): Promise<{ pendingInteraction?: MissionPendingInteraction; interactionResponse?: string }> {
    const { continuation, record } = args;
    let pendingInteraction = args.pendingInteraction;
    let interactionResponse = continuation.interactionResponse?.trim();
    if (
      pendingInteraction?.kind === 'user_input'
      && pendingInteraction.credentialRequest
      && !interactionResponse
      && !continuation.useConfiguredCredentials
    ) {
      continuation.useConfiguredCredentials = true;
    }
    if (
      pendingInteraction?.kind === 'user_input'
      && !interactionResponse
      && !continuation.useConfiguredCredentials
    ) {
      throw new MissionAwaitingInputError(pendingInteraction.question);
    }
    if (
      pendingInteraction?.kind === 'user_input'
      && !interactionResponse
      && continuation.useConfiguredCredentials
      && !pendingInteraction.credentialRequest
    ) {
      interactionResponse = 'The user supplied the requested service or configuration outside the mission. Retry the blocked work and verify the result.';
    }
    if (
      pendingInteraction?.kind === 'user_input'
      && pendingInteraction.credentialRequest
      && !continuation.continueWithMessage
      && (interactionResponse || continuation.useConfiguredCredentials)
    ) {
      const result = await handleCredentialRequest(pendingInteraction, interactionResponse, continuation, record);
      pendingInteraction = result.pendingInteraction;
      interactionResponse = result.interactionResponse;
    } else if (pendingInteraction?.kind === 'mcp_permission') {
      interactionResponse = await handleMcpPermission(pendingInteraction, continuation);
    }
    return { pendingInteraction, interactionResponse };
  }

  return { prepareInteractionResponse };
}
