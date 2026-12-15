import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { getInitialInputValues } from '../../../utils/workspaceHelpers';
import type { Tool } from '../hooks/useTools';
import { useToolExecution } from '../hooks/useToolExecution';
import { ToolExecutionForm } from './ToolExecutionForm';
import { ToolExecutionHeader } from './ToolExecutionHeader';
import { ToolExecutionHistory } from './ToolExecutionHistory';
import { ToolExecutionResult } from './ToolExecutionResult';
import { executePanelTool, getToolExecutionPanelState } from './toolExecutionPanelSteps';

export interface ToolExecutionPanelProps {
  tool: Tool | null;
  onClose: () => void;
}

export function ToolExecutionPanel({ tool, onClose }: ToolExecutionPanelProps) {
  const { executeTool, isExecuting, executionResult, executionError, executionHistory, clearExecution, clearHistory } = useToolExecution();
  const [inputValues, setInputValues] = useState<Record<string, unknown>>(() => getInitialInputValues(tool?.inputSchema));
  const toolId = tool?.id;
  const inputSchema = tool?.inputSchema;
  useEffect(() => {
    setInputValues(getInitialInputValues(inputSchema));
    clearExecution();
  }, [toolId, inputSchema, clearExecution]);
  if (!tool) return null;
  const panel = getToolExecutionPanelState(tool, executionHistory, executionResult);
  const handleExecute = async (e: FormEvent) => {
    e.preventDefault();
    if (isExecuting) return;
    await executePanelTool(executeTool, tool.id, inputValues);
  };
  const handleClose = () => {
    if (isExecuting) clearExecution();
    onClose();
  };
  return (
    <div className="card" role="dialog" aria-label={`Execute ${tool.name}`}>
      <ToolExecutionHeader tool={tool} onClose={handleClose} />
      <ToolExecutionForm schema={panel.schema} hasInputs={panel.hasInputs} inputValues={inputValues} onInputChange={(key, value) => setInputValues((prev) => ({ ...prev, [key]: value }))} isExecuting={isExecuting} onExecute={handleExecute} onClose={handleClose} />
      {executionError && (
        <div className="error-banner" role="alert" style={{ marginTop: 12 }}>
          {executionError}
        </div>
      )}
      {executionResult && <ToolExecutionResult outputSchema={tool.outputSchema as unknown as Record<string, unknown> | undefined} resultValue={panel.resultValue} />}
      <ToolExecutionHistory history={panel.history} onClearHistory={() => clearHistory?.()} />
    </div>
  );
}

export default ToolExecutionPanel;
