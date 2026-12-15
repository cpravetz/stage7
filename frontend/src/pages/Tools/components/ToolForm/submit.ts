import type { Tool } from "../../hooks/useTools";
import type { JsonParseResult } from "./fields";
import {
  buildToolPayload,
  firstSchemaError,
  type ToolFormState,
} from "./state";

interface RunToolSubmitArgs {
  tool: Tool | null | undefined;
  form: ToolFormState;
  effectiveSubmitting: boolean;
  showsManifest: boolean;
  inputSchemaParse: JsonParseResult;
  configSchemaParse: JsonParseResult;
  outputSchemaParse: JsonParseResult;
  manifestParse: JsonParseResult;
  setErrors: (errors: { name?: string; description?: string }) => void;
  setSubmitError: (error: string | null) => void;
  setSubmitting: (value: boolean) => void;
  onSubmit: (tool: Partial<Tool>) => Promise<void>;
  onClose: () => void;
}

export async function runToolSubmit(args: RunToolSubmitArgs): Promise<void> {
  if (args.effectiveSubmitting) return;
  const nextErrors: { name?: string; description?: string } = {};
  if (!args.form.name.trim()) nextErrors.name = "Name is required";
  if (!args.form.description.trim()) nextErrors.description = "Description is required";
  args.setErrors(nextErrors);
  args.setSubmitError(null);
  if (Object.keys(nextErrors).length > 0) return;
  const schemaError = firstSchemaError({
    showsManifest: args.showsManifest,
    inputSchemaParse: args.inputSchemaParse,
    configSchemaParse: args.configSchemaParse,
    outputSchemaParse: args.outputSchemaParse,
    manifestParse: args.manifestParse,
  });
  if (schemaError) {
    args.setSubmitError(schemaError);
    return;
  }
  const payload = buildToolPayload({
    tool: args.tool,
    form: args.form,
    showsManifest: args.showsManifest,
    manifestParse: args.manifestParse,
    inputSchemaParse: args.inputSchemaParse,
    configSchemaParse: args.configSchemaParse,
    outputSchemaParse: args.outputSchemaParse,
  });
  args.setSubmitting(true);
  try {
    await args.onSubmit(payload);
    args.onClose();
  } catch (err) {
    args.setSubmitError(err instanceof Error ? err.message : "Failed to save tool");
  } finally {
    args.setSubmitting(false);
  }
}
