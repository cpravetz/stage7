import { FormEvent } from 'react';

export interface TestPromptPanelProps {
  prompt: string;
  setPrompt: (prompt: string) => void;
  loading: boolean;
  result: string | null;
  onSubmit: (e: FormEvent, prompt: string) => void;
}

export const TestPromptPanel = ({
  prompt,
  setPrompt,
  loading,
  result,
  onSubmit,
}: TestPromptPanelProps) => {
  return (
    <div className="card">
      <h3>Test Prompt</h3>
      <form onSubmit={(e) => onSubmit(e, prompt)} className="form">
        <textarea
          placeholder="Enter a prompt to test"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          required
          rows={6}
        />
        <p className="hint">
          Brain selects the model and provider based on the task and current provider availability.
        </p>
        <button type="submit" disabled={loading}>
          {loading ? 'Testing…' : 'Test Prompt'}
        </button>
      </form>
      {result && <pre className="result">{result}</pre>}
    </div>
  );
};
