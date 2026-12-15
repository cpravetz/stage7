import OutputTemplate from '../../../components/OutputTemplate';
import { stringifyJson } from './ToolExecutionHistory';

interface ToolExecutionResultProps {
  outputSchema: Record<string, unknown> | undefined;
  resultValue: unknown;
}

export function ToolExecutionResult({ outputSchema, resultValue }: ToolExecutionResultProps) {
  return (
    <div className="card-inner" style={{ marginTop: 12 }}>
      <h4 style={{ marginTop: 0 }}>Result</h4>
      <OutputTemplate outputSchema={outputSchema} result={resultValue} />
      <details style={{ marginTop: 8 }}>
        <summary className="muted" style={{ cursor: 'pointer', fontSize: 12 }}>
          Raw result
        </summary>
        <pre className="code-block" style={{ maxHeight: 240, overflow: 'auto' }}>
          {stringifyJson(resultValue)}
        </pre>
      </details>
    </div>
  );
}
