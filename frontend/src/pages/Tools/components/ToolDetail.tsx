import type { Tool } from '../hooks/useTools';
import { getToolCredentialSources } from '../hooks/useToolCredentials';
import { ToolDetailHeader } from './ToolDetailHeader';
import {
  formatDate,
  JsonSection,
  ToolDetailCredentials,
  ToolDetailEmpty,
  ToolDetailMeta,
} from './ToolDetailSections';

export interface ToolDetailProps {
  tool: Tool | null;
  onEdit: () => void;
  onExecute: () => void;
  onDelete: () => void;
  onViewCredentials: () => void;
}

export function ToolDetail({ tool, onEdit, onExecute, onDelete, onViewCredentials }: ToolDetailProps) {
  if (!tool) return <ToolDetailEmpty />;
  const credentialSources = getToolCredentialSources(tool);
  const createdAt = formatDate(tool.createdAt);
  const updatedAt = formatDate(tool.updatedAt);
  return (
    <div className="card">
      <ToolDetailHeader tool={tool} onEdit={onEdit} onExecute={onExecute} onDelete={onDelete} onViewCredentials={onViewCredentials} />
      <p className="muted" style={{ marginBottom: 8 }}>
        {tool.description || '(no description)'}
      </p>
      <ToolDetailMeta tool={tool} createdAt={createdAt} updatedAt={updatedAt} />
      <JsonSection title="Manifest" value={tool.manifest ?? {}} />
      <JsonSection title="Input Schema" value={tool.inputSchema ?? {}} />
      <JsonSection title="Config Schema" value={tool.configSchema ?? tool.manifest?.configSchema ?? {}} />
      <JsonSection title="Output Schema" value={tool.outputSchema ?? {}} />
      <ToolDetailCredentials credentialSources={credentialSources} />
    </div>
  );
}

export default ToolDetail;
