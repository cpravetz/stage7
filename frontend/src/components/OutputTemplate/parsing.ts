import { outputTryParseJson } from './formatting';

export const parseExecutionResult = (result: unknown, depth = 0): unknown => {
  if (depth > 10) return result;
  if (result === null || result === undefined) return result;

  if (typeof result === 'string') {
    const parsed = outputTryParseJson(result);
    if (parsed !== undefined && parsed !== null && typeof parsed === 'object') {
      return parseExecutionResult(parsed, depth + 1);
    }
    return result;
  }

  if (Array.isArray(result)) {
    return result.map((item) => parseExecutionResult(item, depth + 1));
  }

  if (typeof result === 'object') {
    const record = result as Record<string, unknown>;

    let current: Record<string, unknown> = record;
    let unwrapped = false;

    for (let depth = 0; depth < 6 && !unwrapped; depth += 1) {
      if (Array.isArray(current.content)) {
        const textItem = current.content.find(
          (item): item is Record<string, unknown> =>
            Boolean(item) && typeof item === 'object' && typeof (item as Record<string, unknown>).text === 'string',
        );
        if (textItem) {
          const parsedContent = outputTryParseJson(textItem.text as string);
          const base =
            parsedContent !== undefined && parsedContent !== null && typeof parsedContent === 'object'
              ? (parsedContent as Record<string, unknown>)
              : { text: textItem.text };
          if (current.isError === true && !base.error) {
            base.error = base.text || 'Tool execution failed';
          }
          current = base;
          unwrapped = true;
        }
      }
      if (!unwrapped && typeof current.output === 'string') {
        const parsedOutput = outputTryParseJson(current.output);
        if (parsedOutput !== undefined && parsedOutput !== null && typeof parsedOutput === 'object') {
          const merged: Record<string, unknown> = { ...(parsedOutput as Record<string, unknown>) };
          for (const [key, val] of Object.entries(current)) {
            if (key !== 'output') merged[key] = val;
          }
          current = merged;
          unwrapped = true;
        }
      }
    }

    if (unwrapped) return parseExecutionResult(current, depth + 1);

    const flattened: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      if (typeof value === 'string') {
        const parsed = outputTryParseJson(value);
        if (parsed !== undefined && parsed !== null && typeof parsed === 'object') {
          flattened[key] = parseExecutionResult(parsed, depth + 1);
        } else {
          flattened[key] = value;
        }
      } else if (value !== null && typeof value === 'object') {
        flattened[key] = parseExecutionResult(value, depth + 1);
      } else {
        flattened[key] = value;
      }
    }
    return flattened;
  }

  return result;
};
