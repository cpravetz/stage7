import type { FormEvent } from 'react';
import { SchemaFields } from '../../../components/SchemaFields';

interface ToolExecutionFormProps {
  schema: Record<string, unknown>;
  hasInputs: boolean;
  inputValues: Record<string, unknown>;
  onInputChange: (key: string, value: unknown) => void;
  isExecuting: boolean;
  onExecute: (e: FormEvent) => void;
  onClose: () => void;
}

export function ToolExecutionForm({
  schema, hasInputs, inputValues, onInputChange, isExecuting, onExecute, onClose,
}: ToolExecutionFormProps) {
  return (
    <form className="form" onSubmit={onExecute}>
      {hasInputs ? (
        <SchemaFields schema={schema} values={inputValues} onChange={onInputChange} />
      ) : (
        <p className="muted" style={{ marginBottom: 12 }}>
          No inputs required.
        </p>
      )}
      <div className="actions" style={{ marginTop: 12, display: 'flex', gap: 8 }}>
        <button type="submit" disabled={isExecuting}>
          {isExecuting ? 'Executing…' : 'Execute'}
        </button>
        <button type="button" className="secondary" onClick={onClose}>
          Close
        </button>
      </div>
    </form>
  );
}
