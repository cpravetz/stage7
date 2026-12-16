import type { JsonSchema, Tool } from "../../hooks/useTools";
import type { JsonParseResult } from "./fields";

export type ToolType = Tool["type"];

export const DEFAULT_SCHEMA: JsonSchema = { type: "object", properties: {} };

export const TYPE_OPTIONS: Array<{ value: ToolType; label: string }> = [
  { value: "code", label: "Code" },
  { value: "openapi", label: "OpenAPI" },
  { value: "mcp", label: "MCP" },
  { value: "native", label: "Native" },
  { value: "reasoning", label: "Reasoning" },
];

export const LANGUAGE_OPTIONS = ["javascript", "typescript", "python", "json"];

export const MANIFEST_TOOL_TYPES: ToolType[] = ["code", "openapi", "mcp"];

export const MANIFEST_FIELDS: Partial<
  Record<ToolType, { label: string; placeholder?: string }>
> = {
  code: { label: "Manifest (JSON)" },
  openapi: {
    label: "Manifest (OpenAPI/urlTemplate)",
    placeholder: '{"urlTemplate": "...", ...}',
  },
  mcp: {
    label: "Manifest (MCP server)",
    placeholder: '{"server": "...", ...}',
  },
};

export type ToolFormState = {
  name: string;
  description: string;
  type: ToolType;
  language: string;
  sourceCode: string;
  manifestText: string;
  inputSchemaText: string;
  configSchemaText: string;
  outputSchemaText: string;
};

export const makeDefaultToolForm = (): ToolFormState => ({
  name: "",
  description: "",
  type: "code",
  language: "javascript",
  sourceCode: "",
  manifestText: "{}",
  inputSchemaText: JSON.stringify(DEFAULT_SCHEMA, null, 2),
  configSchemaText: JSON.stringify(DEFAULT_SCHEMA, null, 2),
  outputSchemaText: JSON.stringify(DEFAULT_SCHEMA, null, 2),
});

export const toolToFormState = (
  tool: Tool | null | undefined,
): ToolFormState => {
  if (!tool) return makeDefaultToolForm();
  return {
    name: tool.name,
    description: tool.description || "",
    type: tool.type,
    language: (tool.manifest?.language as string) || "javascript",
    sourceCode: (tool.manifest?.sourceCode as string) || "",
    manifestText: JSON.stringify(tool.manifest || {}, null, 2),
    inputSchemaText: JSON.stringify(
      tool.inputSchema || DEFAULT_SCHEMA,
      null,
      2,
    ),
    configSchemaText: JSON.stringify(
      tool.configSchema || tool.manifest?.configSchema || DEFAULT_SCHEMA,
      null,
      2,
    ),
    outputSchemaText: JSON.stringify(
      tool.outputSchema || DEFAULT_SCHEMA,
      null,
      2,
    ),
  };
};

/** Returns the first schema/manifest parse error message, or null when valid. */
export function firstSchemaError(args: {
  showsManifest: boolean;
  inputSchemaParse: JsonParseResult;
  configSchemaParse: JsonParseResult;
  outputSchemaParse: JsonParseResult;
  manifestParse: JsonParseResult;
}): string | null {
  const {
    showsManifest,
    inputSchemaParse,
    configSchemaParse,
    outputSchemaParse,
    manifestParse,
  } = args;
  if (!inputSchemaParse.ok) return `Input schema: ${inputSchemaParse.error}`;
  if (!configSchemaParse.ok) return `Config schema: ${configSchemaParse.error}`;
  if (!outputSchemaParse.ok) return `Output schema: ${outputSchemaParse.error}`;
  if (showsManifest && !manifestParse.ok)
    return `Manifest: ${manifestParse.error}`;
  return null;
}

/** Builds the Tool payload from the form state and parsed JSON fields. */
export function buildToolPayload(args: {
  tool: Tool | null | undefined;
  form: ToolFormState;
  showsManifest: boolean;
  manifestParse: JsonParseResult;
  inputSchemaParse: JsonParseResult;
  configSchemaParse: JsonParseResult;
  outputSchemaParse: JsonParseResult;
}): Partial<Tool> {
  const {
    tool,
    form,
    showsManifest,
    manifestParse,
    inputSchemaParse,
    configSchemaParse,
    outputSchemaParse,
  } = args;
  const manifest: Record<string, unknown> =
    showsManifest && manifestParse.ok
      ? { ...manifestParse.value }
      : { ...(tool?.manifest || {}) };
  if (form.type === "code") {
    if (form.language) manifest.language = form.language;
    if (form.sourceCode) manifest.sourceCode = form.sourceCode;
  }
  return {
    ...(tool?.id ? { id: tool.id } : {}),
    name: form.name.trim(),
    description: form.description.trim(),
    type: form.type,
    manifest,
    inputSchema: inputSchemaParse.value as JsonSchema,
    configSchema: configSchemaParse.value as JsonSchema,
    outputSchema: outputSchemaParse.value as JsonSchema,
  };
}
