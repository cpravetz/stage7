import { type ReactNode } from 'react';
import { outputCollectPresentation } from './envelope';
import { outputRenderPresentationBlocks } from './presentation';

interface PresentationOutputProps {
  record: Record<string, unknown>;
  notConnected: boolean;
  failureState: boolean;
  errText: string | null;
}

export const PresentationOutput = ({
  record,
  notConnected,
  failureState,
  errText,
}: PresentationOutputProps): ReactNode => {
  const presentation = outputCollectPresentation(record);
  if (presentation.length === 0) return null;
  const variant = notConnected ? 'warning' : failureState ? 'error' : 'success';
  return (
    <div className={`skill-result ${variant}`}>
      {notConnected && errText ? <div className="warning-banner">{errText}</div> : null}
      {!notConnected && errText ? <div className="error-banner">{errText}</div> : null}
      {outputRenderPresentationBlocks(presentation)}
    </div>
  );
};
