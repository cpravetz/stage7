import { sfGetReferenceSource, sfGetReferenceSourceLabel, sfGetReferenceValueField } from './referenceSchema';
import { sfFormatTextValue } from './schemaUtils';
import { useReferenceItems } from './useReferenceItems';
import type { SfReferenceItem, SchemaRecord } from './types';

interface SfReferencePickerProps {
  fieldId: string;
  schema: SchemaRecord;
  multiple: boolean;
  value: unknown;
  /** The `?filter=` for this fetch — static from `x-referenceFilter`, or computed
   * from the sibling named by `x-referenceFilterField` (OD-25 D6). Changing it
   * re-fetches, so the picker follows the form. */
  filter?: string;
  onChange: (value: unknown) => void;
}

interface SfReferenceOptionsProps {
  fieldId: string;
  multiple: boolean;
  items: SfReferenceItem[];
  selected: Set<string>;
  loading: boolean;
  failed: boolean;
  onToggle: (itemValue: string) => void;
}

const SfReferenceOptions = ({ fieldId, multiple, items, selected, loading, failed, onToggle }: SfReferenceOptionsProps) => (
  <div className="skill-reference-picker__options">
    {items.length === 0 ? (
      <span className="skill-reference-picker__empty">
        {loading ? 'Loading...' : failed ? "Couldn't load options." : 'No saved records yet.'}
      </span>
    ) : (
      items.map((item) => (
        <div key={item.value} className="skill-reference-picker__option">
          <input
            id={`${fieldId}-${item.value}`}
            type={multiple ? 'checkbox' : 'radio'}
            name={`${fieldId}-reference`}
            checked={selected.has(item.value)}
            onChange={() => onToggle(item.value)}
          />
          {item.url ? (
            <a href={item.url} rel="noopener noreferrer">
              {item.label}
            </a>
          ) : (
            <label htmlFor={`${fieldId}-${item.value}`}>{item.label}</label>
          )}
          {item.detail ? <span className="muted"> — {item.detail}</span> : null}
        </div>
      ))
    )}
  </div>
);

/**
 * A field that picks from a set another skill produced — the job postings a search
 * returned, for instance. Without this the field can only be typed into by hand, so the
 * set a skill went to the trouble of discovering is invisible to every skill downstream
 * of it: they ask the user to name a posting rather than offering the ones already found.
 *
 * Each option carries the posting's link, so the set is browsable and readable, not just
 * selectable, and selecting stays a plain value write so the consuming skill needs no
 * special handling.
 */
export const SfReferencePicker = ({ fieldId, schema, multiple, value, filter: referenceFilter, onChange }: SfReferencePickerProps) => {
  const sourceId = sfGetReferenceSource(schema);
  const valueField = sfGetReferenceValueField(schema);
  const sourceLabel = sfGetReferenceSourceLabel(schema);
  const state = useReferenceItems(sourceId, valueField, referenceFilter);

  const selected = new Set<string>(multiple
    ? (Array.isArray(value) ? value : []).map((item) => sfFormatTextValue(item))
    : (value === undefined || value === null ? [] : [sfFormatTextValue(value)]));

  const hint = state.loading
    ? `Loading ${sourceLabel ? `options from ${sourceLabel}` : 'options'}...`
    : state.failed
      ? `Couldn't load options${sourceLabel ? ` from ${sourceLabel}` : ''} — retrying...`
      : state.items.length
        ? `${state.items.length} available from ${sourceLabel || sourceId}.`
        : sourceLabel
          // Manifest labels are possessive phrases ("your saved profiles"), so the
          // empty message must not add another one ("No saved your saved profiles").
          ? `Nothing in ${sourceLabel} yet — save one and it will appear here.`
          : 'No saved records yet — save one and it will appear here.';

  const toggle = (itemValue: string) => {
    if (!multiple) {
      onChange(itemValue);
      return;
    }
    const next = new Set(selected);
    if (next.has(itemValue)) next.delete(itemValue);
    else next.add(itemValue);
    onChange([...next]);
  };

  if (!multiple) {
    // A select with no free-text escape hatch. The value has to come from the
    // source system, so allowing it to be typed invites an identifier the back end
    // cannot match; an empty select says plainly that nothing is saved yet.
    return (
      <div className="skill-reference-picker">
        <div className="skill-reference-picker__hint">{hint}</div>
        <select
          id={fieldId}
          className="skill-control"
          value={typeof value === 'string' ? value : ''}
          onChange={(e) => onChange(e.target.value)}
        >
          <option value="">
            {state.items.length === 0 ? 'No saved records yet' : 'Select an option'}
          </option>
          {state.items.map((item) => (
            <option key={item.value} value={item.value}>{item.label}</option>
          ))}
        </select>
      </div>
    );
  }

  const arrayValue = Array.isArray(value) ? value : [];
  return (
    <div className="skill-reference-picker">
      <div className="skill-reference-picker__hint">{hint}</div>
      <SfReferenceOptions
        fieldId={fieldId}
        multiple={multiple}
        items={state.items}
        selected={selected}
        loading={state.loading}
        failed={state.failed}
        onToggle={toggle}
      />
      <input type="hidden" value={arrayValue.map((item) => sfFormatTextValue(item)).join(',')} />
    </div>
  );
};
