import type { Dispatch, SetStateAction } from 'react';
import { Link } from 'react-router-dom';
import {
  missionAgentRoleLabel,
  userFacingTaskTitle,
} from '../../../utils/missionEvents';
import {
  displayInteractionQuestion,
  hasUsableInteractionQuestion,
  secretKeysForInteraction,
  secretLabelForInteraction,
  type PendingInteraction,
} from '../utils/missionRoomHelpers';

export interface PendingInteractionBannerProps {
  pending: PendingInteraction;
  interactionCredentials: Record<string, string>;
  setInteractionCredentials: Dispatch<SetStateAction<Record<string, string>>>;
  interactionResponse: string;
  setInteractionResponse: Dispatch<SetStateAction<string>>;
  interactionConfigurationReady: boolean;
  setInteractionConfigurationReady: Dispatch<SetStateAction<boolean>>;
  interactionSubmitting: boolean;
  permissionScope: string;
  setPermissionScope: Dispatch<SetStateAction<string>>;
  tools: Array<{ id: string; name: string }>;
  toolsLoaded: boolean;
  handleMissionInteractionSubmit: (decision?: 'granted' | 'denied', options?: { configurationProvided?: boolean }) => Promise<void>;
  controlError: string | null;
}

export function PendingInteractionBanner({
  pending,
  interactionCredentials,
  setInteractionCredentials,
  interactionResponse,
  setInteractionResponse,
  interactionConfigurationReady,
  setInteractionConfigurationReady,
  interactionSubmitting,
  permissionScope,
  setPermissionScope,
  tools,
  toolsLoaded,
  handleMissionInteractionSubmit,
  controlError,
}: PendingInteractionBannerProps) {
        const secretKeys = pending.kind === 'user_input' ? secretKeysForInteraction(pending) : [];
        const secretQuestion = pending.kind === 'user_input'
          ? pending.question?.match(/^\s*\[secret:([a-z0-9_-]+)\]\s*(.*)$/i)
          : null;
        const configureInSettings = pending.kind === 'user_input'
          && secretKeys.length > 0;
        const freeTextInput = pending.kind === 'user_input'
          && !configureInSettings
          && !secretQuestion
          && hasUsableInteractionQuestion(pending);
        const unusableInteractionQuestion = pending.kind === 'user_input'
          && !configureInSettings
          && !hasUsableInteractionQuestion(pending);
        const hasProvidedCredentials = Boolean(pending.credentialRequest)
          && secretKeys.every((key) => interactionCredentials[key]?.trim());
        const hasSmtpCredentials = secretKeys.some((key) => key.startsWith('smtp_'));
        const questionText = (pending.question || pending.permission?.explanation || '').toLowerCase();
        const matchedTool = toolsLoaded
          ? tools.find((t) => questionText.includes(t.name.toLowerCase()) || questionText.includes(t.id.toLowerCase()))
          : undefined;
        const matchedToolId = matchedTool?.id;
        const matchedToolLabel = matchedTool?.name || 'tool';
        const configureToolId = pending.credentialRequest?.toolId
          || (hasSmtpCredentials ? 'email_sender' : undefined)
          || matchedToolId;
        const configureToolLabel = pending.credentialRequest?.toolName
          || matchedToolLabel
          || (hasSmtpCredentials ? 'Email Sender' : 'Tool');
        const credentialToolId = pending.credentialRequest?.toolId;
        const toolSettingsUrl = configureToolId
          ? `/tools/${encodeURIComponent(configureToolId)}/config`
          : '/tools';
        const permission = pending.permission;
  return (
          <section className="warning-banner" style={{ background: '#000000', color: '#ffeb3b', border: '2px solid #ef4444', borderRadius: '6px', padding: '10px 12px', fontSize: '14px' }}>
            <strong>
              {pending.kind === 'user_input'
                ? 'The Agent needs your input to continue.'
                : 'The Agent requests permission to use a discovered tool.'}
            </strong>
            <div style={{ marginTop: 6 }}>
              Task: {userFacingTaskTitle(pending.taskTitle, pending.taskId)} · {pending.agentRole ? missionAgentRoleLabel(pending.agentRole) : ''}
            </div>
            {pending.kind === 'user_input' && (
              <div style={{ marginTop: 10 }}>
                <div style={{ whiteSpace: 'pre-wrap' }}>
                  {secretQuestion ? secretQuestion[2] : displayInteractionQuestion(pending)}
                </div>
                {unusableInteractionQuestion && (
                  <p className="muted" style={{ marginTop: 8, color: '#ffeb3b' }}>
                    The Agent did not provide a specific question or missing value. No safe user response can be inferred.
                  </p>
                )}
                {configureInSettings ? (
                  <>
                    {pending.credentialRequest && (
                      <>
                        <p className="muted" style={{ margin: '8px 0' }}>
                          Values are saved securely in Vault and are not sent in mission chat.
                        </p>
                        {secretKeys.map((key) => (
                          <label key={key} style={{ display: 'block', marginTop: 8 }}>
                            {secretLabelForInteraction(pending, key)}
                            <input
                              type="password"
                              autoComplete="new-password"
                              value={interactionCredentials[key] || ''}
                              onChange={(event) => setInteractionCredentials((values) => ({ ...values, [key]: event.target.value }))}
                              disabled={interactionConfigurationReady || interactionSubmitting}
                              style={{ display: 'block', width: '100%', marginTop: 4 }}
                            />
                          </label>
                        ))}
                      </>
                    )}
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                      {configureToolId && (
                        <Link
                          to={toolSettingsUrl}
                          rel="noreferrer"
                          className="link-button"
                        >
                          Configure {configureToolLabel}
                        </Link>
                      )}
                      {!configureToolId && (
                        <Link to={toolSettingsUrl} rel="noreferrer" className="link-button">
                          Browse tool settings
                        </Link>
                      )}
                      <Link to="/vault" rel="noreferrer" className="link-button">
                        Open Vault secrets
                      </Link>
                    </div>
                    {credentialToolId && (
                      <ul style={{ margin: '8px 0', paddingLeft: 20 }}>
                        {secretKeys.map((key) => (
                          <li key={key}>
                            <Link
                              to={`/vault?name=${encodeURIComponent(`tool:${credentialToolId}:${key}`)}`}
                              rel="noreferrer"
                            >
                              Configure {secretLabelForInteraction(pending, key)} in Vault
                            </Link>
                          </li>
                        ))}
                      </ul>
                    )}
                    <label style={{ display: 'block', marginTop: 10 }}>
                      <input
                        type="checkbox"
                        checked={interactionConfigurationReady}
                        onChange={(event) => setInteractionConfigurationReady(event.target.checked)}
                      />
                      {' '}Use values already saved in Vault.
                    </label>
                  </>
                ) : secretQuestion ? (
                  <p className="muted" style={{ marginTop: 8 }}>
                    Provide this value in Tools or Vault before continuing.
                  </p>
                ) : unusableInteractionQuestion ? (
                  <p className="muted" style={{ marginTop: 8 }}>
                    This pending request is not actionable because the Agent omitted the specific missing value or authorization.
                  </p>
                ) : (
                  <>
                    <p className="muted" style={{ margin: '8px 0' }}>
                      Reply with the specific information requested above. If this requires tool or service configuration, configure it in Tools or Vault, then explain what you changed so the agent can continue.
                    </p>
                    <textarea
                      value={interactionResponse}
                      onChange={(event) => setInteractionResponse(event.target.value)}
                      placeholder="Provide the specific information or configuration details the agent requested..."
                      rows={3}
                      disabled={interactionSubmitting}
                      style={{ display: 'block', width: '100%', marginTop: 8, boxSizing: 'border-box' }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                          event.preventDefault();
                          void handleMissionInteractionSubmit();
                        }
                      }}
                    />
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
                      <Link to={toolSettingsUrl} className="link-button">Open Tools configuration</Link>
                      <Link to="/vault" className="link-button">Open Vault secrets</Link>
                    </div>
                  </>
                )}
              </div>
            )}
            {pending.kind === 'mcp_permission' && permission && (
              <div style={{ marginTop: 10 }}>
                <h3 style={{ margin: '4px 0' }}>{permission.toolName}</h3>
                {permission.publisher && <div>Publisher: {permission.publisher}</div>}
                {permission.trustTier && <div>Trust tier: {permission.trustTier}</div>}
                {permission.sideEffectClass && <div>Effect: {permission.sideEffectClass.replace(/_/g, ' ')}</div>}
                <div>Data shared: {permission.dataClasses.length ? permission.dataClasses.join(', ') : 'No task data specified'}</div>
                <div>
                  Credentials: {permission.credentials.needed
                    ? `${permission.credentials.keys.join(', ') || 'required'}${permission.credentials.source ? ` (${permission.credentials.source})` : ''}`
                    : 'None required'}
                </div>
                <p style={{ whiteSpace: 'pre-wrap' }}>{permission.explanation}</p>
                {permission.toolDescription && (
                  <p className="muted">Publisher description (unverified): {permission.toolDescription}</p>
                )}
                {permission.availableScopes.length > 1 && (
                  <label>
                    Permission scope
                    <select
                      value={permissionScope || permission.defaultScope}
                      onChange={(event) => setPermissionScope(event.target.value)}
                      style={{ display: 'block', marginTop: 4 }}
                    >
                      {permission.availableScopes.map((scope) => (
                        <option key={scope} value={scope}>{scope.replace(/_/g, ' ')}</option>
                      ))}
                    </select>
                  </label>
                )}
                {permission.expiresAt && (
                  <div className="muted">Request expires {new Date(permission.expiresAt).toLocaleString()}.</div>
                )}
              </div>
            )}
            <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
              {pending.kind === 'user_input' ? (
                <>
                <button
                  onClick={() => void handleMissionInteractionSubmit()}
                  disabled={
                    interactionSubmitting
                    || (configureInSettings && !interactionConfigurationReady && !hasProvidedCredentials)
                    || (freeTextInput && !interactionResponse.trim())
                  }
                >
                  {interactionSubmitting 
                    ? 'Continuing...'
                    : configureInSettings
                      ? 'Save values and continue'
                      : 'Send response'}
                </button>
                {freeTextInput && (
                  <button
                    onClick={() => void handleMissionInteractionSubmit(undefined, { configurationProvided: true })}
                    disabled={interactionSubmitting}
                    title="Use when the requested service or configuration was supplied in Tools or Vault"
                  >
                    I configured it — continue
                  </button>
                )}
                </>
              ) : (
                <>
                  <button
                    onClick={() => void handleMissionInteractionSubmit('granted')}
                    disabled={interactionSubmitting || !pending.requestId}
                  >
                    {interactionSubmitting ? 'Applying decision...' : 'Grant and continue'}
                  </button>
                  <button
                    onClick={() => void handleMissionInteractionSubmit('denied')}
                    disabled={interactionSubmitting || !pending.requestId}
                  >
                    Deny
                  </button>
                </>
              )}
            </div>
            {controlError && <div className="error-banner">{controlError}</div>}
          </section>
  );
}

export default PendingInteractionBanner;
