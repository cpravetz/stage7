import type { MutableRefObject } from 'react';
import type { Plan } from '../utils/missionRoomHelpers';

export interface ClarificationBannerProps {
  plan: Plan | null;
  workflowId: string;
  clarificationInputs: MutableRefObject<Map<number, HTMLInputElement>>;
  handleClarificationSubmit: () => Promise<void>;
  clarificationSubmitting: boolean;
  controlError: string | null;
}

export function ClarificationBanner({
  plan,
  workflowId,
  clarificationInputs,
  handleClarificationSubmit,
  clarificationSubmitting,
  controlError,
}: ClarificationBannerProps) {
  if (!plan) return null;
  return (
        <div className="error-banner" style={{ background: 'rgba(245,158,11,0.15)' }}>
          <strong>More information is needed before the mission can continue.</strong>
          {plan.clarificationQuestions && plan.clarificationQuestions.length > 0 && (
            <ol style={{ margin: '8px 0', paddingLeft: 22 }}>
              {plan.clarificationQuestions.map((question, index) => {
                const secretQuestion = question.match(/^\s*\[secret:([a-z0-9_-]+)\]\s*(.*)$/i);
                let label = secretQuestion ? secretQuestion[2] : question;
                try { const p = JSON.parse(label); if (p && typeof p.question === 'string') label = p.question; } catch { /* not JSON — use raw text */ }
                label = label.replace(/__ASK_USER__:\s*/g, '').replace(/\{[\s\S]*\.\.\.[\s\S]*\}/g, '').replace(/[{}]/g, ' ').replace(/\s+/g, ' ').trim() || 'Provide the requested information.';
                return (
                  <li key={index} style={{ marginBottom: 8 }}>
                    <label style={{ display: 'block' }}>
                      {label}
                      <input
                        key={`${workflowId}-${index}-${question}`}
                        type={secretQuestion ? 'password' : 'text'}
                        autoComplete={secretQuestion ? 'new-password' : undefined}
                        ref={(element) => {
                          if (element) clarificationInputs.current.set(index, element);
                          else clarificationInputs.current.delete(index);
                        }}
                        style={{ display: 'block', width: '100%', marginTop: 4, boxSizing: 'border-box' }}
                      />
                      {secretQuestion && (
                        <span className="muted">Saved directly to Vault; the value is not sent to the planner or Agents.</span>
                      )}
                    </label>
                  </li>
                );
              })}
            </ol>
          )}
          <button
            onClick={handleClarificationSubmit}
            disabled={clarificationSubmitting}
            style={{ marginTop: 8 }}
          >
            {clarificationSubmitting ? 'Continuing...' : 'Continue mission'}
          </button>
          {controlError && <div className="error-banner">{controlError}</div>}
        </div>
  );
}

export default ClarificationBanner;
