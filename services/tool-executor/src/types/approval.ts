export interface ApprovalSummary {
  toolName: string;
  toolId: string;
  action: string;
  object: string | undefined;
  scope: Record<string, unknown>;
  confirmBeforeSend: boolean;
  requiresConfirmation: boolean;
  dryRun: boolean;
  affectedRecords: number;
  expectedSideEffects: string[];
}

export interface HandoffRequest {
  id: string;
  sourceContext: string;
  destinationToolId: string;
  destinationToolName: string;
  objectContext: string;
  status: 'pending' | 'accepted' | 'rejected';
  createdAt: Date;
  decision?: 'accepted' | 'rejected';
  decisionAt?: Date;
}
