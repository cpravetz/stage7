import { sfReadFileAsUploadValue } from './fileUpload';
import { sfFormatNumberValue, sfFormatTextValue, sfHumanizeEnumValue } from './schemaUtils';
import type { EnumOption } from './types';

interface SfControlBaseProps {
  fieldId: string;
  controlClass: string;
}

export const SfBooleanControl = ({ fieldId, value, onChange }: { fieldId: string; value: unknown; onChange: (value: boolean) => void }) => (
  <input
    id={fieldId}
    className="skill-checkbox"
    type="checkbox"
    checked={Boolean(value)}
    onChange={(e) => onChange(e.target.checked)}
  />
);

export const SfNumberControl = ({ fieldId, controlClass, value, onChange }: SfControlBaseProps & { value: unknown; onChange: (value: unknown) => void }) => (
  <input
    id={fieldId}
    className={controlClass}
    type="number"
    value={sfFormatNumberValue(value)}
    onChange={(e) => onChange(e.target.value === '' ? '' : Number(e.target.value))}
  />
);

export const SfEnumControl = ({ fieldId, controlClass, value, options, onChange }: SfControlBaseProps & { value: unknown; options: EnumOption[]; onChange: (value: string) => void }) => (
  <select
    id={fieldId}
    className={controlClass}
    value={typeof value === 'string' ? value : ''}
    onChange={(e) => onChange(e.target.value)}
  >
    <option value="">Select an option</option>
    {options.map((option) => {
      const optionValue = typeof option === 'object' && option !== null ? (option as Record<string, unknown>).value : option;
      const optionLabel = typeof option === 'object' && option !== null
        ? (option as Record<string, unknown>).label ?? option
        : sfHumanizeEnumValue(option);
      return <option key={String(optionValue)} value={String(optionValue)}>{String(optionLabel)}</option>;
    })}
  </select>
);

export const SfArrayControl = ({ fieldId, controlClass, value, onChange }: SfControlBaseProps & { value: unknown; onChange: (value: string[]) => void }) => {
  const arrayValue = Array.isArray(value) ? value : [];
  return (
    <textarea
      id={fieldId}
      className={controlClass}
      rows={3}
      value={arrayValue.map((item) => sfFormatTextValue(item)).join('\n')}
      onChange={(e) => onChange(e.target.value.split('\n'))}
      onBlur={(e) => onChange(e.target.value.split('\n').map((s) => s.trim()).filter(Boolean))}
    />
  );
};

export const SfFileControl = ({ fieldId, controlClass, value, onChange }: SfControlBaseProps & { value: unknown; onChange: (value: unknown) => void }) => {
  const fileValue = value && typeof value === 'object' ? value as Record<string, unknown> : undefined;
  return (
    <div className="skill-file-upload">
      <input
        id={fieldId}
        className={controlClass}
        type="file"
        onChange={async (e) => {
          const file = e.target.files?.[0];
          if (!file) return;
          onChange(await sfReadFileAsUploadValue(file));
        }}
      />
      {fileValue?.name ? <span className="skill-file-name">Selected: {String(fileValue.name)}</span> : null}
    </div>
  );
};

export const SfTextControl = ({ fieldId, controlClass, value, multiline, onChange }: SfControlBaseProps & { value: unknown; multiline: boolean; onChange: (value: string) => void }) => (
  multiline ? (
    <textarea
      id={fieldId}
      className={controlClass}
      rows={3}
      value={sfFormatTextValue(value)}
      onChange={(e) => onChange(e.target.value)}
    />
  ) : (
    <input
      id={fieldId}
      className={controlClass}
      type="text"
      value={sfFormatTextValue(value)}
      onChange={(e) => onChange(e.target.value)}
    />
  )
);
