import type { Tool } from "../hooks/useTools";
import {
  CodeFields,
  NameDescriptionFields,
  SchemaFieldsSection,
  ToolFormActions,
  ToolFormShell,
  TypeField,
} from "./ToolForm/sections";
import { useToolFormController } from "./ToolForm/useToolFormController";

export interface ToolFormProps {
  tool?: Tool | null;
  isOpen: boolean;
  onClose: () => void;
  onSubmit: (tool: Partial<Tool>) => Promise<void>;
  isSubmitting?: boolean;
}

export function ToolForm({ tool, isOpen, onClose, onSubmit, isSubmitting = false }: ToolFormProps) {
  const view = useToolFormController(tool, isOpen, onClose, onSubmit, isSubmitting);
  if (!isOpen) return null;
  const title = view.isEditing ? "Edit Tool" : "Add Tool";
  return (
    <ToolFormShell title={title} isEditing={view.isEditing} effectiveSubmitting={view.effectiveSubmitting} onClose={view.handleClose}>
      <form className="form" onSubmit={view.handleSubmit} noValidate>
        <NameDescriptionFields form={view.form} errors={view.errors} setField={view.setField} />
        <TypeField form={view.form} setField={view.setField} />
        {view.form.type === "code" && <CodeFields form={view.form} setField={view.setField} />}
        <SchemaFieldsSection view={view} />
        {view.submitError && (
          <div className="error-banner" role="alert">
            {view.submitError}
          </div>
        )}
        <ToolFormActions effectiveSubmitting={view.effectiveSubmitting} isEditing={view.isEditing} onClose={view.handleClose} />
      </form>
    </ToolFormShell>
  );
}

export default ToolForm;
