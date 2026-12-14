import React, { type ReactNode } from 'react';
import { OutputTemplateProps } from './types';
import { parseExecutionResult } from './parsing';
import { outputCollectPresentation, outputResolvePayload } from './envelope';
import { outputExtractDisplayMessage } from './formatting';
import { outputShouldRenderAsList, outputRenderValue } from './valueRenderer';
import { PresentationOutput } from './PresentationOutput';
import { SchemaFields } from './SchemaFields';
import { RecordFields } from './RecordFields';

const OutputTemplate: React.FC<OutputTemplateProps> = ({ outputSchema, result }): ReactNode => {
  const parsed = parseExecutionResult(result);

  if (parsed === null || parsed === undefined) {
    return <span className="muted">No output available</span>;
  }

  if (Array.isArray(parsed)) {
    return (
      <div className="skill-result success">
        {outputRenderValue(parsed)}
      </div>
    );
  }

  if (typeof parsed !== 'object') {
    return (
      <div className="skill-result success">
        <div className="result-field">{outputRenderValue(parsed)}</div>
      </div>
    );
  }

  const record = parsed as Record<string, unknown>;

  const presentation = outputCollectPresentation(record);

  const notConnected = record.status === 'not-connected';
  const errText =
    record.error !== undefined && record.error !== null && record.error !== ''
      ? outputExtractDisplayMessage(record.error, 'Execution failed')
      : (notConnected
          ? outputExtractDisplayMessage(record.message || record.reason, 'Not connected to the service')
          : null);
  const failureState =
    notConnected ||
    record.success === false ||
    record.status === 'failed' ||
    (record.error !== undefined && record.error !== null && record.error !== '');

  if (presentation.length > 0) {
    return (
      <PresentationOutput
        record={record}
        notConnected={notConnected}
        failureState={failureState}
        errText={errText}
      />
    );
  }

  if (notConnected) {
    return (
      <div className="skill-result warning">
        <div className="warning-banner">{errText}</div>
      </div>
    );
  }

  if (failureState) {
    return (
      <div className="skill-result error">
        <div className="error-banner">{errText || 'Execution failed'}</div>
      </div>
    );
  }

  if (typeof record.output === 'string' && record.output.trim() !== '') {
    return (
      <div className="skill-result success">
        <div className="result-field">{record.output}</div>
      </div>
    );
  }

  if (typeof record.data === 'string' && record.data.trim() !== '') {
    return (
      <div className="skill-result success">
        <div className="result-field">{record.data}</div>
      </div>
    );
  }

  const data = outputResolvePayload(record, outputSchema);

  if (data && typeof data === 'object') {
    const d = data as Record<string, unknown>;
    if (outputShouldRenderAsList(d)) {
      return (
        <div className="skill-result success">
          {outputRenderValue(Object.values(d), 0)}
        </div>
      );
    }

    for (const candidate of ['jobs', 'results', 'items']) {
      const arr = d[candidate];
      if (Array.isArray(arr) && arr.length > 0) {
        return (
          <div className="skill-result success">
            {outputRenderValue(arr, 0)}
          </div>
        );
      }
    }
  }

  const schema = <SchemaFields data={data} outputSchema={outputSchema} />;
  if (schema != null) return schema;

  const fields = <RecordFields data={data} />;
  if (fields != null) return fields;

  return (
    <div className="skill-result success">
      <span className="muted">Operation completed successfully</span>
    </div>
  );
};

export default OutputTemplate;
