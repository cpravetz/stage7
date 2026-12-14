export interface CredentialRequest {
  executionId: string;
  idempotencyKey?: string;
  toolId: string;
  toolName: string;
  missingCredentials: Array<{
    key: string;
    source: { vaultSecretId?: string; envVar?: string; configKey?: string; sensitive?: boolean };
    label?: string;
  }>;
  message: string;
  workspaceId?: string;
  assistantId?: string;
  context?: Record<string, unknown>;
}

export interface CredentialSubmission {
  executionId: string;
  toolId: string;
  credentials: Record<string, string>;
  storeInVault?: boolean;
  vaultSecretId?: string;
  idempotencyKey?: string;
}
