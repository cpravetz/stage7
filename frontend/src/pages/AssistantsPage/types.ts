export interface AssistantTool {
  name: string;
  displayName?: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface KnowledgeEntry {
  id: string;
  title: string;
  content: string;
  source?: string;
}

export interface Assistant {
  id: string;
  tenantId: string;
  name: string;
  description: string;
  systemPrompt: string;
  knowledge?: KnowledgeEntry[];
  transactionGuidance?: string[];
  tools: AssistantTool[];
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}
