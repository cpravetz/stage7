import type { CSSProperties } from "react";

export const fieldLabelStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  alignItems: "stretch",
};

export const jsonTextareaStyle: CSSProperties = {
  width: "100%",
  boxSizing: "border-box",
  fontFamily: "monospace",
};

export const fieldErrorStyle: CSSProperties = {
  color: "#f87171",
  fontSize: 12,
};

export interface JsonParseResult {
  ok: boolean;
  value: Record<string, unknown>;
  error?: string;
}

export const parseJsonObject = (
  text: string,
  emptyValue: Record<string, unknown>,
): JsonParseResult => {
  if (!text.trim()) return { ok: true, value: { ...emptyValue } };
  try {
    const parsed: unknown = JSON.parse(text);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return { ok: false, value: {}, error: "Must be a JSON object" };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch (err) {
    return {
      ok: false,
      value: {},
      error: err instanceof Error ? err.message : "Invalid JSON",
    };
  }
};

interface JsonSchemaTextareaProps {
  label: string;
  ariaLabel: string;
  rows?: number;
  value: string;
  onChange: (value: string) => void;
  parse: JsonParseResult;
  className?: string;
  placeholder?: string;
  spellCheck?: boolean;
}

/**
 * A labelled JSON textarea that shows a parse error beneath it. Used by the
 * manifest and the three schema fields of the tool form.
 */
export function JsonSchemaTextarea({
  label,
  ariaLabel,
  rows = 6,
  value,
  onChange,
  parse,
  className,
  placeholder,
  spellCheck = false,
}: JsonSchemaTextareaProps) {
  return (
    <label className="field-label" style={fieldLabelStyle}>
      {label}
      <textarea
        aria-label={ariaLabel}
        rows={rows}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        spellCheck={spellCheck}
        className={className ?? (parse.ok ? "" : "invalid")}
        placeholder={placeholder}
        style={jsonTextareaStyle}
      />
      {!parse.ok && (
        <span className="field-error" style={fieldErrorStyle}>
          {parse.error}
        </span>
      )}
    </label>
  );
}
