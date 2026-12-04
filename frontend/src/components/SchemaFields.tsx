import { useEffect, useState, type ReactNode } from 'react';
import { withAuthHeaders } from '../utils/api';

export type SchemaRecord = Record<string, unknown>;

export type EnumOption = string | number | boolean | { value: unknown; label?: unknown } | Record<string, unknown>;

export const FIELD_LABEL_MAP: Record<string, string> = {
  operation: 'Action',
  provider: 'Service Provider',
  endpointUrl: 'Service Endpoint',
  baseUrl: 'Service Endpoint',
  apiKey: 'API Key',
  dryRun: 'Preview Mode',
  confirmation: 'Approve & send',
  approved: 'Approve & send',
  // Names the user would not use for the field. Kept here so the schema does not
  // have to carry a display name for every field to read correctly.
  locationMetrics: 'Practice figures by location',
  rows: 'Rows',
  payload: 'Details to send',
  remediation: 'Change to apply',
  focusArea: 'What you need help with',
  executive: 'Person',
  objective: 'What you want to achieve',
  objectiveRow: 'Objective',
  processes: 'Processes',
  processAreas: 'Process areas',
  learner: 'Learner',
  insightData: 'Learner insights',
  courseContext: 'Course context',
  targetRole: 'Target role',
  subject: 'Subject',
  grade: 'Grade level',
};


export const sfGetSchemaProperties = (schema?: SchemaRecord): Record<string, SchemaRecord> => {
  const properties = schema?.properties;
  return properties && typeof properties === 'object' && !Array.isArray(properties)
    ? properties as Record<string, SchemaRecord>
    : {};
};

export const sfGetSchemaTitle = (key: string, schema?: SchemaRecord): string => (
  String(schema?.title || schema?.label || schema?.['x-label'] || schema?.['x-referenceLabel'] || FIELD_LABEL_MAP[key] || sfHumanizeKey(key))
);

export const sfGetSchemaDescription = (schema?: SchemaRecord): string => (
  String(schema?.description || schema?.hint || '')
);

export const sfIsLongTextSchema = (key: string, schema?: SchemaRecord): boolean => (
  schema?.multiline === true ||
  schema?.format === 'long-text' ||
  schema?.format === 'textarea' ||
  /message|prompt|content|description|instructions|text|body|query|keywords|topic|resume/i.test(key) ||
  /prompt|message|content|instructions/i.test(sfGetSchemaDescription(schema))
);

export const sfIsReferenceSchema = (schema?: SchemaRecord): boolean => (
  schema?.format === 'reference' || Boolean(schema?.['x-referenceSource'])
);

export const sfGetReferenceSource = (schema?: SchemaRecord): string => (
  String(schema?.['x-referenceSource'] || '')
);

export const sfGetReferenceSourceLabel = (schema?: SchemaRecord): string => {
  const sourceId = String(schema?.['x-referenceSource'] || '');
  if (schema?.['x-referenceLabel']) {
    return String(schema['x-referenceLabel']);
  }
  if (sourceId) {
    return sfHumanizeKey(sourceId.replace(/-/g, '_'));
  }
  return '';
};

/**
 * Which property of a reference item is written back into the field.
 *
 * Most skills identify a posting by its id, so that is the default. Skills that take a
 * role by name (interview prep, pipeline tracking) declare `x-referenceValueField: 'title'`
 * so picking a job fills the field with the value that field actually expects.
 */
export const sfGetReferenceValueField = (schema?: SchemaRecord): string => (
  String(schema?.['x-referenceValueField'] || 'id')
);

/**
 * An optional narrowing of the fetched set, e.g. `x-referenceFilter: 'type=resume'`.
 * Passed through to the reference-data endpoint as `?filter=`, so a field can offer
 * only the slice of a source that matches what it accepts instead of the whole set.
 */
export const sfGetReferenceFilter = (schema?: SchemaRecord): string | undefined => {
  const filter = schema?.['x-referenceFilter'];
  return filter && typeof filter === 'string' ? filter : undefined;
};

/**
 * The sibling field whose current value narrows the fetched set, e.g.
 * `x-referenceFilterField: 'scriptId'` (OD-25 D6). Where `x-referenceFilter` is a
 * fixed string, this makes the filter follow the form: the picker requests
 * `<field>=<current value>` and re-fetches when the sibling changes, so a
 * characters picker shows only the cast saved for the script the form is for.
 */
export const sfGetReferenceFilterField = (schema?: SchemaRecord): string | undefined => {
  const field = schema?.['x-referenceFilterField'];
  return field && typeof field === 'string' ? field : undefined;
};

export interface SfReferenceItem {
  value: string;
  label: string;
  url?: string;
  detail?: string;
}

// Fetched reference sets are cached by source so re-rendering a form (or opening a second
// field off the same source) does not re-request them. Each entry carries the time it was
// cached: an EMPTY list is the one value whose staleness is indistinguishable from "no data
// yet" — a save seconds ago changed nothing the cache can see — so an empty entry only
// answers within the TTL below, then expires like a miss.
interface SfReferenceCacheEntry {
  items: SfReferenceItem[];
  cachedAt: number;
}
const sfReferenceCache = new Map<string, SfReferenceCacheEntry>();
const sfReferencePending = new Map<string, Promise<SfReferenceItem[] | null>>();

/** How long a cached empty list may stand in for a real "still empty" answer. */
export const sfReferenceEmptyTtlMs = 15_000;

/**
 * Automatic retry schedule for a failed reference fetch, in milliseconds. A picker
 * whose backend hiccups heals itself: fast backoff attempts first, then a steady
 * poll until the source answers or the form unmounts. Recovery never waits on the
 * user. Tests shorten or zero these to skip the waits.
 */
export const sfReferenceRetryConfig = { delaysMs: [1000, 2000, 4000], pollMs: 15000 };

type SfReferenceInvalidationListener = () => void;
const sfReferenceInvalidationListeners = new Set<SfReferenceInvalidationListener>();

export const sfClearReferenceCache = (): void => {
  sfReferenceCache.clear();
  sfReferencePending.clear();
  for (const listener of [...sfReferenceInvalidationListeners]) listener();
};

/**
 * Subscribe a mounted picker to cache invalidation: when the cache is cleared
 * (a save just landed on the server), the listener fires and the picker re-runs
 * its fetch against the now-empty cache. Returns the unsubscribe function.
 */
export const sfSubscribeReferenceInvalidation = (listener: SfReferenceInvalidationListener): (() => void) => {
  sfReferenceInvalidationListeners.add(listener);
  return () => { sfReferenceInvalidationListeners.delete(listener); };
};

/** A cached entry answers only when it holds data, or an empty one within its TTL. */
const sfCacheEntryFresh = (entry: SfReferenceCacheEntry | undefined): entry is SfReferenceCacheEntry =>
  Boolean(entry && (entry.items.length > 0 || Date.now() - entry.cachedAt < sfReferenceEmptyTtlMs));

/**
 * True when a run's write log shows at least one store write the server accepted.
 * The write log is the run's own honest record (`storeWrites[].ok`), so a run that
 * claimed success but wrote nothing leaves the cache — and the pickers — alone.
 */
export const sfRunLandedStoreWrites = (storeWrites: unknown): boolean =>
  Array.isArray(storeWrites) &&
  storeWrites.some((entry) => Boolean(entry && typeof entry === 'object' && (entry as { ok?: unknown }).ok === true));

/**
 * Parse a worker-pool tool-run response body and report whether the run landed
 * at least one accepted store write. The entity Overview panel receives the run
 * result as raw text in the MCP content envelope
 * (`{ content: [{ type: 'text', text: <json with storeWrites> }] }`), unlike
 * the Tools page which reads the tool-executor body directly. A body that does
 * not match the envelope — an error string, malformed JSON — reports false: no
 * write log means nothing to invalidate, so the pickers keep their cache.
 */
export const sfRunTextLandedStoreWrites = (body: string): boolean => {
  try {
    const parsed = JSON.parse(body) as { content?: Array<{ type?: string; text?: string }> };
    const text = parsed.content?.find((part) => part.type === 'text' && typeof part.text === 'string')?.text;
    if (!text) return false;
    const output = JSON.parse(text) as { storeWrites?: unknown };
    return sfRunLandedStoreWrites(output.storeWrites);
  } catch {
    return false;
  }
};

const sfFirstString = (record: Record<string, unknown>, keys: string[]): string => {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return '';
};

/**
 * Turn a reference payload into picker options.
 *
 * The payload is the shape a reference source endpoint returns: an array of records, or an
 * object wrapping one under `listings` / `items` / `results` / `data`. Each record must yield
 * a value written back into the field, a human label, and — when the record points at a real
 * posting or document — a URL, so the option is also a link the user can open.
 */
export const sfReferenceItemsFrom = (payload: unknown, valueField = 'id'): SfReferenceItem[] => {
  const unwrap = (value: unknown): unknown[] => {
    if (Array.isArray(value)) return value;
    if (!value || typeof value !== 'object') return [];
    const record = value as Record<string, unknown>;
    for (const key of ['listings', 'items', 'results', 'options', 'references', 'data']) {
      const nested = record[key];
      if (Array.isArray(nested)) return nested;
      if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
        const deeper = unwrap(nested);
        if (deeper.length > 0) return deeper;
      }
    }
    return [];
  };

  const records = unwrap(payload);

  const items: SfReferenceItem[] = [];
  const indexByValue = new Map<string, number>();
  for (const raw of records) {
    if (typeof raw === 'string' || typeof raw === 'number') {
      const scalar = String(raw);
      if (!scalar || indexByValue.has(scalar)) continue;
      indexByValue.set(scalar, items.length);
      items.push({ value: scalar, label: scalar });
      continue;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const record = raw as Record<string, unknown>;
    const value = sfFirstString(record, [valueField, 'id', 'value', 'title', 'name']);
    if (!value) continue;
    const url = sfFirstString(record, ['applyUrl', 'url', 'href', 'link', 'sourceUrl']);
    const safeUrl = /^https?:\/\//i.test(url) ? url : undefined;
    const existing = indexByValue.get(value);
    if (existing !== undefined) {
      // The same posting can arrive twice, one copy carrying a link and one not. Keep the
      // first copy but take the link if only a later one has a usable one, so a posting is
      // never left unopenable because a linkless duplicate came first.
      if (!items[existing].url && safeUrl) items[existing].url = safeUrl;
      continue;
    }
    indexByValue.set(value, items.length);
    const title = sfFirstString(record, ['title', 'label', 'name']) || value;
    const company = sfFirstString(record, ['company', 'organisation', 'organization']);
    const location = sfFirstString(record, ['location']);
    items.push({
      value,
      label: company && company !== title ? title + ' — ' + company : title,
      url: safeUrl,
      detail: location && location !== company ? location : undefined,
    });
  }
  return items;
};

export const sfFetchReferenceItems = async (sourceId: string, valueField = 'id', filter?: string): Promise<SfReferenceItem[] | null> => {
  const cacheKey = sourceId + '::' + valueField + '::' + (filter || '');
  const cached = sfReferenceCache.get(cacheKey);
  if (sfCacheEntryFresh(cached)) return cached.items;
  // A stale-but-present empty entry still blocks re-fetching until replaced: drop it
  // here so a save that just changed the server's answer is seen on the next fetch.
  if (cached) sfReferenceCache.delete(cacheKey);
  const inFlight = sfReferencePending.get(cacheKey);
  if (inFlight) return inFlight;

  const request = (async () => {
    try {
      const url = filter
        ? `/api/tool-executor/tools/reference-data/${encodeURIComponent(sourceId)}?filter=${encodeURIComponent(filter)}`
        : `/api/tool-executor/tools/reference-data/${encodeURIComponent(sourceId)}`;
      const response = await fetch(url, withAuthHeaders());
      if (!response.ok) return null;
      const items = sfReferenceItemsFrom(await response.json(), valueField);
      sfReferenceCache.set(cacheKey, { items, cachedAt: Date.now() });
      return items;
    } catch {
      // A picker that cannot load its options still renders: it falls back to manual entry
      // rather than blocking the whole form. The failure is reported (null) and NOT cached,
      // so a transient backend error does not leave the picker empty until a full reload —
      // the next mount retries.
      return null;
    } finally {
      sfReferencePending.delete(cacheKey);
    }
  })();
  sfReferencePending.set(cacheKey, request);
  return request;
};

export const sfGetReferenceLabel = (key: string, schema?: SchemaRecord): string => (
  String(schema?.['x-referenceLabel'] || schema?.title || schema?.label || key)
);

export const sfIsFileUploadSchema = (schema?: SchemaRecord): boolean => {
  if (!schema || schema.type !== 'object') return false;
  const props = sfGetSchemaProperties(schema);
  return Boolean(props.name && props.mimeType && props.content);
};

export const sfReadFileAsUploadValue = (file: File): Promise<{ name: string; mimeType: string; content: string }> => {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error || new Error('Failed to read file'));
    reader.onload = () => {
      const result = String(reader.result || '');
      const isText = /^text\/|json|xml/.test(file.type) || /\.(md|txt)$/i.test(file.name);
      const content = isText ? result : result.split(',')[1] || '';
      resolve({ name: file.name, mimeType: file.type || 'application/octet-stream', content });
    };
    if (/^text\/|json|xml/.test(file.type) || /\.(md|txt)$/i.test(file.name)) {
      reader.readAsText(file);
    } else {
      reader.readAsDataURL(file);
    }
  });
};

export const sfFormatTextValue = (value: unknown): string => {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
};

export const sfFormatNumberValue = (value: unknown): number | '' => (
  typeof value === 'number' ? value : ''
);

export const sfHumanizeKey = (key: string): string => {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  const acronyms = new Set(['API', 'URL', 'ID', 'JSON', 'HTML', 'SEO', 'CRM', 'HTTP', 'UUID', 'CSV', 'PDF', 'XML', 'RSS', 'SSL', 'TLS']);
  return words.map((word) => {
    const upper = word.toUpperCase();
    return acronyms.has(upper) ? upper : word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
  }).join(' ');
};

/**
 * Fallback label for an enum option that is a bare identifier.
 *
 * Only used when the schema supplies no `{ value, label }` pair. Note that
 * tidying the punctuation is all this does: `eq-assessment` becomes "Eq
 * Assessment", which is not an explanation. A skill whose options need real
 * wording must declare labels in its schema rather than rely on this.
 */
export const sfHumanizeEnumValue = (value: unknown): string => {
  const text = sfFormatTextValue(value);
  if (!text) return '';
  return sfHumanizeKey(text);
};

export interface SchemaFieldsProps {
  schema: SchemaRecord;
  values: Record<string, unknown>;
  onChange: (key: string, value: unknown) => void;
  namePrefix?: string;
}

type SfReferenceState = { loading: boolean; items: SfReferenceItem[]; failed: boolean };

const sfEmptyReferenceState: SfReferenceState = { loading: false, items: [], failed: false };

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
const SfReferencePicker = ({ fieldId, schema, multiple, value, filter: referenceFilter, onChange }: SfReferencePickerProps) => {
  const sourceId = sfGetReferenceSource(schema);
  const valueField = sfGetReferenceValueField(schema);
  const sourceLabel = sfGetReferenceSourceLabel(schema);
  const [state, setState] = useState<SfReferenceState>(sfEmptyReferenceState);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (!sourceId) {
      setState(sfEmptyReferenceState);
      return () => { active = false; };
    }
    setState({ loading: true, items: [], failed: false });
    // The picker heals itself: fast backoff, then a steady poll, until the source
    // answers or the form unmounts. Recovery never waits on the user.
    const attemptFetch = (n: number) => {
      void sfFetchReferenceItems(sourceId, valueField, referenceFilter).then((items) => {
        if (!active) return;
        if (items) {
          setState({ loading: false, items, failed: false });
          return;
        }
        // Surface the failure immediately — "couldn't load, retrying" — rather than
        // leaving the user on an indefinite "Loading..." through the backoff waits.
        setState({ loading: false, items: [], failed: true });
        const { delaysMs, pollMs } = sfReferenceRetryConfig;
        const delay = n <= delaysMs.length ? delaysMs[n - 1] : pollMs;
        // A zero delay retries immediately; retries stop only when the backoff list
        // is spent AND polling is disabled (pollMs <= 0).
        if (n > delaysMs.length && pollMs <= 0) return; // polling disabled: terminal failure (tests)
        timer = setTimeout(() => attemptFetch(n + 1), delay);
      });
    };
    attemptFetch(1);
    // A save that just landed elsewhere in the app clears the cache and fires the
    // invalidation listeners — re-fetch now, against the empty cache, so the picker
    // shows the new record without waiting for a remount or a page reload.
    const unsubscribe = sfSubscribeReferenceInvalidation(() => {
      if (active) attemptFetch(1);
    });
    return () => { active = false; if (timer) clearTimeout(timer); unsubscribe(); };
  }, [sourceId, valueField, referenceFilter]);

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

  const options = (
    <div className="skill-reference-picker__options">
      {state.items.length === 0 ? (
        <span className="skill-reference-picker__empty">
          {state.loading ? 'Loading...' : state.failed ? "Couldn't load options." : 'No saved records yet.'}
        </span>
      ) : (
        state.items.map((item) => (
          <div key={item.value} className="skill-reference-picker__option">
            <input
              id={`${fieldId}-${item.value}`}
              type={multiple ? 'checkbox' : 'radio'}
              name={`${fieldId}-reference`}
              checked={selected.has(item.value)}
              onChange={() => toggle(item.value)}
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
        {options}
      </div>
    );
  }

  const arrayValue = Array.isArray(value) ? value : [];
  return (
    <div className="skill-reference-picker">
      <div className="skill-reference-picker__hint">{hint}</div>
      {options}
      <input type="hidden" value={arrayValue.map((item) => sfFormatTextValue(item)).join(',')} />
    </div>
  );
};

export const SchemaFields = ({ schema, values, onChange, namePrefix = 'skill-field' }: SchemaFieldsProps) => {
  const properties = sfGetSchemaProperties(schema);
  if (Object.keys(properties).length === 0) return null;

  return (
    <div className="skill-fields">
      {Object.entries(properties).map(([key, rawSchema]) => {
        const fieldSchema = (rawSchema || {}) as SchemaRecord;
        const value = values[key];
        const label = sfGetSchemaTitle(key, fieldSchema);
        const description = sfGetSchemaDescription(fieldSchema);
        const fieldId = `${namePrefix}-${key.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
        const required = Array.isArray(schema.required) && (schema.required as unknown[]).includes(key);
        const controlClass = `skill-control${sfIsLongTextSchema(key, fieldSchema) ? ' skill-control-long' : ''}`;

        let control: ReactNode;
        if (fieldSchema.type === 'boolean') {
          control = (
            <input
              id={fieldId}
              className="skill-checkbox"
              type="checkbox"
              checked={Boolean(value)}
              onChange={(e) => onChange(key, e.target.checked)}
            />
          );
        } else if (fieldSchema.type === 'number' || fieldSchema.type === 'integer') {
          control = (
            <input
              id={fieldId}
              className={controlClass}
              type="number"
              value={sfFormatNumberValue(value)}
              onChange={(e) => onChange(key, e.target.value === '' ? '' : Number(e.target.value))}
            />
          );
        } else if (Array.isArray(fieldSchema.enum)) {
          control = (
            <select
              id={fieldId}
              className={controlClass}
              value={typeof value === 'string' ? value : ''}
              onChange={(e) => onChange(key, e.target.value)}
            >
              <option value="">Select an option</option>
              {(fieldSchema.enum as EnumOption[]).map((option) => {
                const optionValue = typeof option === 'object' && option !== null ? (option as Record<string, unknown>).value : option;
                const optionLabel = typeof option === 'object' && option !== null
                  ? (option as Record<string, unknown>).label ?? option
                  : sfHumanizeEnumValue(option);
                return <option key={String(optionValue)} value={String(optionValue)}>{String(optionLabel)}</option>;
              })}
            </select>
          );
        } else if (sfIsReferenceSchema(fieldSchema)) {
          // `x-referenceFilterField` (OD-25 D6): the filter follows a sibling
          // field's live value — the characters picker narrows to the cast of
          // the script the form is for and re-fetches when that script
          // changes. The static `x-referenceFilter` applies when no sibling is
          // declared.
          const filterField = sfGetReferenceFilterField(fieldSchema);
          const filter = filterField
            ? `${filterField}=${sfFormatTextValue(values[filterField])}`
            : sfGetReferenceFilter(fieldSchema);
          control = (
            <SfReferencePicker
              fieldId={fieldId}
              schema={fieldSchema}
              multiple={fieldSchema.type === 'array'}
              value={value}
              filter={filter}
              onChange={(next) => onChange(key, next)}
            />
          );
        } else if (fieldSchema.type === 'array') {
          const arrayValue = Array.isArray(value) ? value : [];
          control = (
            <textarea
              id={fieldId}
              className={controlClass}
              rows={3}
              value={arrayValue.map((item) => sfFormatTextValue(item)).join('\n')}
              onChange={(e) => onChange(key, e.target.value.split('\n'))}
              onBlur={(e) => onChange(key, e.target.value.split('\n').map((s) => s.trim()).filter(Boolean))}
            />
          );
        } else if (sfIsFileUploadSchema(fieldSchema)) {
          const fileValue = value && typeof value === 'object' ? value as Record<string, unknown> : undefined;
          control = (
            <div className="skill-file-upload">
              <input
                id={fieldId}
                className={controlClass}
                type="file"
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  if (!file) return;
                  onChange(key, await sfReadFileAsUploadValue(file));
                }}
              />
              {fileValue?.name ? <span className="skill-file-name">Selected: {String(fileValue.name)}</span> : null}
            </div>
          );
        } else if (fieldSchema.type === 'object' && sfGetSchemaProperties(fieldSchema)) {
          const nestedValues = value && typeof value === 'object' && !Array.isArray(value)
            ? value as Record<string, unknown>
            : {};
          control = (
            <div className="skill-nested-fields">
              <SchemaFields
                schema={fieldSchema}
                values={nestedValues}
                onChange={(nestedKey, nestedValue) => onChange(key, { ...nestedValues, [nestedKey]: nestedValue })}
                namePrefix={`${namePrefix}-${key}`}
              />
            </div>
          );
        } else if (fieldSchema.type === 'string' && sfIsLongTextSchema(key, fieldSchema)) {
          control = (
            <textarea
              id={fieldId}
              className={controlClass}
              rows={3}
              value={sfFormatTextValue(value)}
              onChange={(e) => onChange(key, e.target.value)}
            />
          );
        } else {
          control = (
            <input
              id={fieldId}
              className={controlClass}
              type="text"
              value={sfFormatTextValue(value)}
              onChange={(e) => onChange(key, e.target.value)}
            />
          );
        }

        return (
          <div key={key} className="skill-field">
            <div className="skill-field-heading">
              <label htmlFor={fieldId}>{label}{required ? ' *' : ''}</label>
              {description && <span className="skill-field-description">{description}</span>}
            </div>
            {control}
          </div>
        );
      })}
    </div>
  );
};
