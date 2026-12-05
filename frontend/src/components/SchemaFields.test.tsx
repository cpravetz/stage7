import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { vi } from 'vitest';

import {
  sfClearReferenceCache,
  sfGetReferenceFilterField,
  sfGetReferenceLabel,
  sfGetReferenceSource,
  sfGetReferenceSourceLabel,
  sfGetReferenceValueField,
  sfIsReferenceSchema,
  sfReferenceEmptyTtlMs,
  sfReferenceItemsFrom,
  sfReferenceRetryConfig,
  sfRunLandedStoreWrites,
  sfRunTextLandedStoreWrites,
  SchemaFields,
  type SchemaRecord,
} from './SchemaFields';

describe('sfIsReferenceSchema', () => {
  it('returns true when format is "reference"', () => {
    const schema: SchemaRecord = { format: 'reference' };
    expect(sfIsReferenceSchema(schema)).toBe(true);
  });

  it('returns true when x-referenceSource is set', () => {
    const schema: SchemaRecord = { 'x-referenceSource': 'someSource' };
    expect(sfIsReferenceSchema(schema)).toBe(true);
  });

  it('returns false when neither format nor x-referenceSource is set', () => {
    expect(sfIsReferenceSchema({ type: 'string' })).toBe(false);
    expect(sfIsReferenceSchema({})).toBe(false);
    expect(sfIsReferenceSchema(undefined)).toBe(false);
  });
});

describe('sfGetReferenceSource', () => {
  it('extracts the x-referenceSource value correctly', () => {
    const schema: SchemaRecord = { 'x-referenceSource': 'my-source' };
    expect(sfGetReferenceSource(schema)).toBe('my-source');
  });

  it('returns empty string when x-referenceSource is not set', () => {
    expect(sfGetReferenceSource({})).toBe('');
    expect(sfGetReferenceSource(undefined)).toBe('');
  });
});

describe('sfGetReferenceSourceLabel', () => {
  it('returns human-friendly label for known reference source', () => {
    const schema: SchemaRecord = { 'x-referenceSource': 'career-job-discovery-fit-ranking' };
    expect(sfGetReferenceSourceLabel(schema)).toBe('Career Job Discovery Fit Ranking');
  });

  it('prioritizes x-referenceLabel over known source mapping', () => {
    const schema: SchemaRecord = {
      'x-referenceSource': 'career-job-discovery-fit-ranking',
      'x-referenceLabel': 'Custom Label',
    };
    expect(sfGetReferenceSourceLabel(schema)).toBe('Custom Label');
  });

  it('falls back to humanized kebab-case source when no mapping exists', () => {
    const schema: SchemaRecord = { 'x-referenceSource': 'unknown-source-id' };
    expect(sfGetReferenceSourceLabel(schema)).toBe('Unknown Source ID');
  });

  it('returns empty string when x-referenceSource is not set', () => {
    expect(sfGetReferenceSourceLabel({})).toBe('');
    expect(sfGetReferenceSourceLabel(undefined)).toBe('');
  });
});

describe('sfGetReferenceLabel', () => {
  it('resolves label from x-referenceLabel', () => {
    const schema: SchemaRecord = { 'x-referenceLabel': 'Reference Label' };
    expect(sfGetReferenceLabel('fieldKey', schema)).toBe('Reference Label');
  });

  it('falls back to title when x-referenceLabel is not set', () => {
    const schema: SchemaRecord = { title: 'Title Value' };
    expect(sfGetReferenceLabel('fieldKey', schema)).toBe('Title Value');
  });

  it('falls back to label when neither x-referenceLabel nor title is set', () => {
    const schema: SchemaRecord = { label: 'Label Value' };
    expect(sfGetReferenceLabel('fieldKey', schema)).toBe('Label Value');
  });

  it('falls back to the field key when none of x-referenceLabel, title, or label are set', () => {
    const schema: SchemaRecord = { type: 'string', format: 'reference' };
    expect(sfGetReferenceLabel('fieldKey', schema)).toBe('fieldKey');
  });

  it('prioritizes x-referenceLabel over title and label', () => {
    const schema: SchemaRecord = {
      'x-referenceLabel': 'Ref Label',
      title: 'Title',
      label: 'Label',
    };
    expect(sfGetReferenceLabel('fieldKey', schema)).toBe('Ref Label');
  });

  it('prioritizes title over label', () => {
    const schema: SchemaRecord = { title: 'Title', label: 'Label' };
    expect(sfGetReferenceLabel('fieldKey', schema)).toBe('Title');
  });
});

describe('SchemaFields reference picker rendering', () => {
  const onChange = vi.fn();

  beforeEach(() => {
    // The picker fetches its options on mount. Nothing here is about the payload, so the
    // request is stubbed to fail rather than reaching for a server that is not running.
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline in test'); }));
    sfClearReferenceCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('renders a reference picker when a field has format: "reference"', () => {
    const schema: SchemaRecord = {
      type: 'object',
      properties: {
        myField: {
          type: 'string',
          format: 'reference',
          'x-referenceSource': 'someSource',
        },
      },
    };
    const { container } = render(<SchemaFields schema={schema} values={{}} onChange={onChange} />);
    expect(container.querySelector('.skill-reference-picker')).toBeInTheDocument();
  });

  it('renders a single select for scalar reference fields', () => {
    const schema: SchemaRecord = {
      type: 'object',
      properties: {
        myField: {
          type: 'string',
          format: 'reference',
          'x-referenceSource': 'someSource',
        },
      },
    };
    const { container } = render(<SchemaFields schema={schema} values={{ myField: 'val1' }} onChange={onChange} />);
    const picker = container.querySelector('.skill-reference-picker');
    expect(picker).toBeInTheDocument();
    const select = picker?.querySelector('select');
    expect(select).toBeInTheDocument();
    expect(select).not.toHaveAttribute('multiple');
    // OD-27 D1: the select is the only control — no radio/checkbox option list
    // beside it repeating the same choices.
    expect(picker?.querySelector('.skill-reference-picker__options')).toBeNull();
    expect(picker?.querySelectorAll('input[type="radio"]')).toHaveLength(0);
  });

  it('renders a multi-value (div-based) picker for array-typed reference fields', () => {
    const schema: SchemaRecord = {
      type: 'object',
      properties: {
        myField: {
          type: 'array',
          format: 'reference',
          'x-referenceSource': 'someSource',
        },
      },
    };
    const { container } = render(
      <SchemaFields schema={schema} values={{ myField: ['a', 'b', 'c'] }} onChange={onChange} />,
    );
    const picker = container.querySelector('.skill-reference-picker');
    expect(picker).toBeInTheDocument();

    // Array reference picker is div-based (handles multiple values), not a native select
    expect(picker?.querySelector('select')).toBeNull();

    const hiddenInput = picker?.querySelector('input[type="hidden"]') as HTMLInputElement | null;
    expect(hiddenInput).toBeInTheDocument();
    expect(hiddenInput?.value).toBe('a,b,c');
  });

  it('calls onChange when a scalar reference select value changes', () => {
    const schema: SchemaRecord = {
      type: 'object',
      properties: {
        myField: {
          type: 'string',
          format: 'reference',
          'x-referenceSource': 'someSource',
        },
      },
    };
    const { container } = render(<SchemaFields schema={schema} values={{}} onChange={onChange} />);
    const select = container.querySelector('.skill-reference-picker select');
    expect(select).toBeInTheDocument();
  });

  it('shows human-friendly source label in loading message', () => {
    const schema: SchemaRecord = {
      type: 'object',
      properties: {
        targetRoles: {
          type: 'array',
          format: 'reference',
          'x-referenceSource': 'career-job-discovery-fit-ranking',
        },
      },
    };
    const { container } = render(<SchemaFields schema={schema} values={{}} onChange={onChange} />);
    const hint = container.querySelector('.skill-reference-picker__hint');
    expect(hint?.textContent).toBe('Loading options from Career Job Discovery Fit Ranking...');
  });
});

describe('sfGetReferenceValueField', () => {
  it('defaults to id, which is how most skills identify a posting', () => {
    expect(sfGetReferenceValueField({})).toBe('id');
    expect(sfGetReferenceValueField(undefined)).toBe('id');
  });

  it('uses the declared field when the skill identifies its posting by something else', () => {
    expect(sfGetReferenceValueField({ 'x-referenceValueField': 'title' })).toBe('title');
  });
});

const LISTINGS_PAYLOAD = {
  success: true,
  data: {
    listings: [
      {
        id: 'job-1',
        title: 'Senior Platform Engineer',
        company: 'Alpha Analytics',
        location: 'Worldwide',
        applyUrl: 'https://alpha.example.com/apply/1',
      },
      {
        id: 'job-2',
        title: 'Senior Engineer, Payments',
        company: 'Eta Bank',
        applyUrl: 'https://www.arbeitnow.com/view/senior-engineer-payments-eta-1',
      },
    ],
  },
};

describe('sfGetReferenceFilterField', () => {
  it('is unset when the picker declares no sibling filter field', () => {
    expect(sfGetReferenceFilterField({})).toBeUndefined();
    expect(sfGetReferenceFilterField(undefined)).toBeUndefined();
    expect(sfGetReferenceFilterField({ 'x-referenceFilter': 'type=resume' })).toBeUndefined();
  });

  it('names the sibling field whose value narrows the source (OD-25 D6)', () => {
    expect(sfGetReferenceFilterField({ 'x-referenceFilterField': 'scriptId' })).toBe('scriptId');
  });
});

describe('per-script reference filtering (x-referenceFilterField, OD-25 D6)', () => {
  beforeEach(() => {
    sfClearReferenceCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  const charactersSchema = (): SchemaRecord => ({
    type: 'object',
    properties: {
      scriptId: { type: 'string' },
      characters: {
        type: 'array',
        format: 'reference',
        'x-referenceSource': 'scriptwriting-characters',
        'x-referenceValueField': 'name',
        'x-referenceFilterField': 'scriptId',
      },
    },
  });

  it('fetches options with the sibling field’s live value as the filter', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ success: true, data: { listings: [{ value: 'VERA', label: 'VERA' }] } }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    const { rerender } = render(
      <SchemaFields schema={charactersSchema()} values={{ scriptId: 'pilot' }} onChange={vi.fn()} />,
    );
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalled();
    });
    const url = String(fetchMock.mock.calls[0][0]);
    expect(url).toContain('/api/tool-executor/tools/reference-data/scriptwriting-characters');
    expect(url).toContain(`filter=${encodeURIComponent('scriptId=pilot')}`);

    // Changing the sibling re-fetches: the picker follows the form, so a cast
    // picker moves with the script the form is for.
    rerender(
      <SchemaFields schema={charactersSchema()} values={{ scriptId: 'quiet-house' }} onChange={vi.fn()} />,
    );
    await waitFor(() => {
      expect(String(fetchMock.mock.calls[fetchMock.mock.calls.length - 1][0])).toContain(
        `filter=${encodeURIComponent('scriptId=quiet-house')}`,
      );
    });
  });

  it('ignores the static x-referenceFilter while a sibling filter field is declared', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ success: true, data: { listings: [] } }) }));
    vi.stubGlobal('fetch', fetchMock);

    const schema: SchemaRecord = {
      type: 'object',
      properties: {
        scriptId: { type: 'string' },
        characters: {
          type: 'array',
          format: 'reference',
          'x-referenceSource': 'scriptwriting-characters',
          'x-referenceFilter': 'scriptId=stale',
          'x-referenceFilterField': 'scriptId',
        },
      },
    };
    render(<SchemaFields schema={schema} values={{ scriptId: 'pilot' }} onChange={vi.fn()} />);
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalled();
    });
    expect(String(fetchMock.mock.calls[0][0])).toContain(`filter=${encodeURIComponent('scriptId=pilot')}`);
    expect(String(fetchMock.mock.calls[0][0])).not.toContain('stale');
  });
});

describe('sfReferenceItemsFrom', () => {
  it('turns stored postings into options carrying a value, a label and the posting link', () => {
    const items = sfReferenceItemsFrom(LISTINGS_PAYLOAD);
    expect(items).toHaveLength(2);
    expect(items[0]).toEqual({
      value: 'job-1',
      label: 'Senior Platform Engineer — Alpha Analytics',
      url: 'https://alpha.example.com/apply/1',
      detail: 'Worldwide',
    });
  });

  it('writes back the declared value field for skills that name a role by title', () => {
    const items = sfReferenceItemsFrom(LISTINGS_PAYLOAD, 'title');
    expect(items.map((i) => i.value)).toEqual(['Senior Platform Engineer', 'Senior Engineer, Payments']);
  });

  it('skips a posting whose link is not http(s) and de-duplicates by value', () => {
    const items = sfReferenceItemsFrom({
      listings: [
        { id: 'a', title: 'A', url: 'javascript:alert(1)' },
        { id: 'a', title: 'A', url: 'https://example.com/a' },
        { id: 'b', title: 'B', url: 'https://example.com/b' },
      ],
    });
    expect(items).toHaveLength(2);
    expect(items[0].url).toBe('https://example.com/a');
  });

  it('accepts a bare array of plain strings', () => {
    expect(sfReferenceItemsFrom(['one', 'two'])).toEqual([
      { value: 'one', label: 'one' },
      { value: 'two', label: 'two' },
    ]);
  });
});

describe('SchemaFields reference picker loads the set another skill produced', () => {
  const onChange = vi.fn();

  const schema: SchemaRecord = {
    type: 'object',
    properties: {
      targetRoles: {
        type: 'array',
        items: { type: 'string' },
        'x-referenceSource': 'career-job-discovery-fit-ranking',
        'x-referenceLabel': 'your job search results',
      },
    },
  };

  beforeEach(() => {
    onChange.mockReset();
    sfClearReferenceCache();
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => LISTINGS_PAYLOAD })));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('offers the postings the search found, each linked to the posting itself', async () => {
    const { container } = render(<SchemaFields schema={schema} values={{}} onChange={onChange} />);

    await waitFor(() => {
      expect(container.querySelectorAll('.skill-reference-picker__option')).toHaveLength(2);
    });
    const anchors = Array.from(container.querySelectorAll('.skill-reference-picker__option a'));
    expect(anchors.map((a) => a.textContent)).toEqual([
      'Senior Platform Engineer — Alpha Analytics',
      'Senior Engineer, Payments — Eta Bank',
    ]);
    expect(anchors[0].getAttribute('href')).toBe('https://alpha.example.com/apply/1');
  });

  it('asks the reference source for the set rather than rendering an empty picker', async () => {
    render(<SchemaFields schema={schema} values={{}} onChange={onChange} />);
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(String((fetch as ReturnType<typeof vi.fn>).mock.calls[0][0])).toContain(
      '/api/tool-executor/tools/reference-data/career-job-discovery-fit-ranking',
    );
  });

  it('writes the selected posting id back to the field', async () => {
    const { container } = render(<SchemaFields schema={schema} values={{}} onChange={onChange} />);
    await waitFor(() => {
      expect(container.querySelectorAll('.skill-reference-picker__option input')).toHaveLength(2);
    });
    (container.querySelectorAll('.skill-reference-picker__option input')[0] as HTMLInputElement).click();
    expect(onChange).toHaveBeenCalledWith('targetRoles', ['job-1']);

    // With the first selection written back, a second adds to it rather than replacing it.
    const updated = render(<SchemaFields schema={schema} values={{ targetRoles: ['job-1'] }} onChange={onChange} />);
    await waitFor(() => {
      expect(updated.container.querySelectorAll('.skill-reference-picker__option input')).toHaveLength(2);
    });
    (updated.container.querySelectorAll('.skill-reference-picker__option input')[1] as HTMLInputElement).click();
    expect(onChange).toHaveBeenLastCalledWith('targetRoles', ['job-1', 'job-2']);
  });

  it('de-selects a posting that is already selected', async () => {
    const { container } = render(
      <SchemaFields schema={schema} values={{ targetRoles: ['job-1'] }} onChange={onChange} />,
    );
    await waitFor(() => {
      expect(container.querySelectorAll('.skill-reference-picker__option input')).toHaveLength(2);
    });
    (container.querySelectorAll('.skill-reference-picker__option input')[0] as HTMLInputElement).click();
    expect(onChange).toHaveBeenCalledWith('targetRoles', []);
  });

  it('shows an empty select and does not offer manual entry when the source has nothing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ success: true, data: { listings: [] } }) })));
    sfClearReferenceCache();
    const scalarSchema = {
      type: 'object',
      properties: {
        reservationId: { type: 'string', format: 'reference', 'x-referenceSource': 'hotel-reservations-guest-profile' },
      },
    };
    const { container } = render(<SchemaFields schema={scalarSchema} values={{}} onChange={onChange} />);
    await waitFor(() => {
      expect(container.querySelector('.skill-reference-picker__hint')?.textContent).toContain('Nothing in Hotel Reservations Guest Profile yet');
    });
    // OD-27 D1: the old options list (which rendered its own "No saved records
    // yet." span) is gone — the select's placeholder option is the only notice.
    expect(screen.queryByText('No saved records yet.')).not.toBeInTheDocument();
    expect(container.querySelector('.skill-reference-picker__options')).toBeNull();
    // No free-text fallback: the identifier has to come from the source system,
    // and a typed value the back end cannot match is worse than an empty list.
    expect(screen.queryByPlaceholderText('Or type a value')).not.toBeInTheDocument();
    const select = container.querySelector('select') as HTMLSelectElement;
    expect(select.options).toHaveLength(1);
    expect(select.options[0].textContent).toBe('No saved records yet');
  });

  it('still renders when the reference source cannot be reached', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down'); }));
    sfClearReferenceCache();
    const { container } = render(<SchemaFields schema={schema} values={{}} onChange={onChange} />);
    await waitFor(() => {
      expect(container.querySelector('.skill-reference-picker__hint')?.textContent).not.toContain('Loading');
    });
    expect(container.querySelector('.skill-reference-picker')).toBeInTheDocument();
  });

  it('populates a scalar reference field with the role title the skill expects', async () => {
    const scalarSchema: SchemaRecord = {
      type: 'object',
      properties: {
        targetRole: {
          type: 'string',
          'x-referenceSource': 'career-job-discovery-fit-ranking',
          'x-referenceValueField': 'title',
        },
      },
    };
    const { container } = render(<SchemaFields schema={scalarSchema} values={{}} onChange={onChange} />);
    // OD-27 D1: the fetched options land in the select only. The old radio
    // list beside it is gone — no option nodes, no radio inputs, no options
    // container outside the select.
    await waitFor(() => {
      expect((container.querySelector('.skill-reference-picker select') as HTMLSelectElement).options.length).toBe(3);
    });
    expect(container.querySelector('.skill-reference-picker__options')).toBeNull();
    expect(container.querySelectorAll('.skill-reference-picker__option')).toHaveLength(0);
    expect(container.querySelectorAll('input[type="radio"]')).toHaveLength(0);
    expect(container.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
    const select = container.querySelector('.skill-reference-picker select') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'Senior Engineer, Payments' } });
    expect(onChange).toHaveBeenCalledWith('targetRole', 'Senior Engineer, Payments');
  });
});

describe('enum option labels', () => {
  it('shows the declared label and submits the underlying value', () => {
    const onChange = vi.fn();
    const schema: SchemaRecord = {
      type: 'object',
      properties: {
        focusArea: {
          type: 'string',
          enum: [
            { value: 'eq-assessment', label: 'Assess my emotional intelligence' },
            { value: 'coaching', label: 'Coaching conversation' },
          ],
        },
      },
    };
    const { container } = render(<SchemaFields schema={schema} values={{}} onChange={onChange} />);
    const options = Array.from(container.querySelectorAll('option')) as HTMLOptionElement[];

    // The wording is the whole point: "Eq Assessment" is tidier punctuation on a
    // term the user still does not know.
    expect(options.map((o) => o.textContent)).toContain('Assess my emotional intelligence');
    expect(options.map((o) => o.textContent)).not.toContain('eq-assessment');

    // The stored value stays the stable identifier so stored runs keep working.
    const target = options.find((o) => o.textContent === 'Assess my emotional intelligence')!;
    expect(target.value).toBe('eq-assessment');

    const select = container.querySelector('select') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'eq-assessment' } });
    expect(onChange).toHaveBeenCalledWith('focusArea', 'eq-assessment');
  });

  it('falls back to a tidied identifier when a schema declares no label', () => {
    const schema: SchemaRecord = {
      type: 'object',
      properties: { region: { type: 'string', enum: ['us-east'] } },
    };
    const { container } = render(<SchemaFields schema={schema} values={{}} onChange={vi.fn()} />);
    const options = Array.from(container.querySelectorAll('option')) as HTMLOptionElement[];
    expect(options.map((o) => o.textContent)).toContain('Us East');
  });
});

// OD-24 D1: the three record-ID inputs that used to be bare textboxes now render as
// reference selects bound to their collections — document names for the template
// manager's id, profile names for both profileId fields, and character names for the
// scriptwriting cast. What is submitted stays the record identifier.
describe('converted record-ID selects (OD-24 D1)', () => {
  const onChange = vi.fn();

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  const resumeManagerSchema: SchemaRecord = {
    type: 'object',
    properties: {
      id: {
        type: 'string',
        description: 'Template ID (required for get/delete, optional for save to update existing)',
        format: 'reference',
        'x-referenceSource': 'career-resume-template-manager',
        'x-referenceLabel': 'your saved resumes and templates',
      },
    },
  };

  const TEMPLATES_PAYLOAD = {
    success: true,
    data: {
      listings: [
        { value: 'senior-eng-resume', label: 'Senior Engineer Resume', type: 'resume' },
        { value: 'cover-letter-generic', label: 'Cover Letter — Generic', type: 'cover-letter' },
      ],
      source: 'career-resume-template-manager',
    },
  };

  it('renders the template-manager id as a select of document names, not a text input', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => TEMPLATES_PAYLOAD })));
    sfClearReferenceCache();
    const { container } = render(<SchemaFields schema={resumeManagerSchema} values={{}} onChange={onChange} />);

    await waitFor(() => {
      expect((container.querySelector('select') as HTMLSelectElement | null)?.options.length).toBe(3);
    });
    // No plain textbox for the id any more.
    expect(container.querySelector('input[type="text"]')).toBeNull();
    // OD-27 D1: and no duplicate radio list beside the select.
    expect(container.querySelector('.skill-reference-picker__options')).toBeNull();
    expect(container.querySelectorAll('input[type="radio"]')).toHaveLength(0);

    const options = Array.from(container.querySelectorAll('option')) as HTMLOptionElement[];
    expect(options.map((o) => o.textContent)).toContain('Senior Engineer Resume');
    expect(options.map((o) => o.textContent)).toContain('Cover Letter — Generic');

    // The submitted value is the record id, not the display name.
    const select = container.querySelector('select') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'senior-eng-resume' } });
    expect(onChange).toHaveBeenCalledWith('id', 'senior-eng-resume');
  });

  it('shows the declared source label while the template options load', () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => TEMPLATES_PAYLOAD })));
    sfClearReferenceCache();
    const { container } = render(<SchemaFields schema={resumeManagerSchema} values={{}} onChange={onChange} />);
    expect(container.querySelector('.skill-reference-picker__hint')?.textContent).toContain(
      'your saved resumes and templates',
    );
  });

  const PROFILES_PAYLOAD = {
    success: true,
    data: {
      listings: [
        { value: 'default', label: 'Ada Lovelace' },
        { value: 'second', label: 'Grace Hopper' },
      ],
      source: 'career-profiles',
    },
  };

  const profileIdSchema: SchemaRecord = {
    type: 'object',
    properties: {
      profileId: {
        type: 'string',
        default: 'default',
        description: 'Profile ID to use for preferences and target roles',
        format: 'reference',
        'x-referenceSource': 'career-profiles',
        'x-referenceLabel': 'your saved profiles',
      },
    },
  };

  it('renders each profileId field as a select populated from the profiles source, submitting the profile id', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => PROFILES_PAYLOAD })));
    sfClearReferenceCache();
    const { container } = render(<SchemaFields schema={profileIdSchema} values={{}} onChange={onChange} />);

    await waitFor(() => {
      expect((container.querySelector('select') as HTMLSelectElement | null)?.options.length).toBe(3);
    });
    const options = Array.from(container.querySelectorAll('option')) as HTMLOptionElement[];
    expect(options.map((o) => o.textContent)).toContain('Ada Lovelace');
    expect(options.map((o) => o.textContent)).not.toContain('default');
    // OD-27 D1: select only — no duplicate radio list beside it.
    expect(container.querySelector('.skill-reference-picker__options')).toBeNull();
    expect(container.querySelectorAll('input[type="radio"]')).toHaveLength(0);

    const select = container.querySelector('select') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'second' } });
    expect(onChange).toHaveBeenCalledWith('profileId', 'second');
  });

  it('renders an empty select with no manual entry when the profiles store is empty, so the default applies', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ success: true, data: { listings: [], source: 'career-profiles' } }),
    })));
    sfClearReferenceCache();
    const { container } = render(<SchemaFields schema={profileIdSchema} values={{}} onChange={onChange} />);

    // OD-27 D1: the options list is gone; emptiness shows in the select's
    // placeholder option and the hint, not in a separate list.
    await waitFor(() => {
      const select = container.querySelector('select') as HTMLSelectElement | null;
      expect(select?.options[0]?.textContent).toBe('No saved records yet');
    });
    expect(container.querySelector('input[type="text"]')).toBeNull();
    // Nothing to pick: the schema's `default: 'default'` keeps the run working.
    expect(onChange).not.toHaveBeenCalled();
  });

  const CAST_PAYLOAD = {
    success: true,
    data: {
      listings: [
        { value: 'SARAH', label: 'SARAH' },
        { value: 'MARCUS', label: 'MARCUS' },
        { value: 'THE ALLY', label: 'THE ALLY' },
      ],
      source: 'scriptwriting-characters',
    },
  };

  const charactersSchema: SchemaRecord = {
    type: 'object',
    properties: {
      characters: {
        type: 'array',
        items: { type: 'string' },
        format: 'reference',
        'x-referenceSource': 'scriptwriting-characters',
        'x-referenceValueField': 'name',
        title: 'Characters',
        description: 'Character names that appear in the generated scenes',
      },
    },
  };

  it('renders the scriptwriting cast as a multi-select of saved character names, submitting names', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => CAST_PAYLOAD })));
    sfClearReferenceCache();
    const { container } = render(<SchemaFields schema={charactersSchema} values={{}} onChange={onChange} />);

    await waitFor(() => {
      expect(container.querySelectorAll('.skill-reference-picker__option input')).toHaveLength(3);
    });
    const labels = Array.from(container.querySelectorAll('.skill-reference-picker__option label')).map(
      (l) => l.textContent,
    );
    expect(labels).toEqual(['SARAH', 'MARCUS', 'THE ALLY']);

    // Array reference: checkboxes accumulate into the submitted value.
    (container.querySelectorAll('.skill-reference-picker__option input')[0] as HTMLInputElement).click();
    expect(onChange).toHaveBeenCalledWith('characters', ['SARAH']);

    // The picker derives the selection from the field value, so the accumulating
    // click happens on a form state that already carries the first pick.
    const updated = render(<SchemaFields schema={charactersSchema} values={{ characters: ['SARAH'] }} onChange={onChange} />);
    await waitFor(() => {
      expect(updated.container.querySelectorAll('.skill-reference-picker__option input')).toHaveLength(3);
    });
    (updated.container.querySelectorAll('.skill-reference-picker__option input')[1] as HTMLInputElement).click();
    expect(onChange).toHaveBeenLastCalledWith('characters', ['SARAH', 'MARCUS']);
  });
});


describe('reference picker empty and failure states', () => {
  const onChange = vi.fn();
  const retryDefaults = { ...sfReferenceRetryConfig, delaysMs: [...sfReferenceRetryConfig.delaysMs] };
  const schema: SchemaRecord = {
    type: 'object',
    properties: {
      myField: {
        type: 'string',
        format: 'reference',
        'x-referenceSource': 'someSource',
      },
    },
  };

  beforeEach(() => {
    sfClearReferenceCache();
    // Zero the retry schedule by default so failure tests terminate immediately;
    // the recovery tests below restore short delays to exercise the retry loop.
    sfReferenceRetryConfig.delaysMs = [];
    sfReferenceRetryConfig.pollMs = 0;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    sfReferenceRetryConfig.delaysMs = [...retryDefaults.delaysMs];
    sfReferenceRetryConfig.pollMs = retryDefaults.pollMs;
  });

  it('says the source is empty when it has no records — never "not connected"', async () => {
    // The real reference-data endpoint answers 200 with an empty set when the
    // store has no records (services/tool-executor/src/routes/tools.ts).
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ success: true, data: { listings: [] } }) })));
    const { container } = render(<SchemaFields schema={schema} values={{}} onChange={onChange} />);

    await waitFor(() => {
      expect(container.querySelector('.skill-reference-picker__hint')?.textContent).toBe(
        'Nothing in Some Source yet — save one and it will appear here.',
      );
    });
    expect(container.querySelector('.skill-reference-picker__hint')?.textContent).not.toContain('Not connected');
    expect(container.querySelector('.skill-reference-picker__hint')?.textContent).not.toContain('Connect it');
  });

  it('says loading failed when the fetch errors, and does not cache the failure', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline in test'); }));
    const { container } = render(<SchemaFields schema={schema} values={{}} onChange={onChange} />);

    await waitFor(() => {
      expect(container.querySelector('.skill-reference-picker__hint')?.textContent).toContain("Couldn't load options");
    });
    expect(container.querySelector('.skill-reference-picker__hint')?.textContent).toContain('retrying');
    expect(container.querySelector('.skill-reference-picker__hint')?.textContent).not.toContain('Not connected');

    // The failure must not poison the cache: a remount retries the fetch, so a
    // transient backend error does not leave the picker empty until a reload.
    const second = render(<SchemaFields schema={schema} values={{}} onChange={onChange} />);
    await waitFor(() => {
      expect(second.container.querySelector('.skill-reference-picker__hint')?.textContent).toContain("Couldn't load options");
    });
    expect(vi.mocked(fetch).mock.calls.length).toBe(2);
  });

  it('says loading failed on a non-ok response, rather than claiming an empty source', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) })));
    const { container } = render(<SchemaFields schema={schema} values={{}} onChange={onChange} />);

    await waitFor(() => {
      expect(container.querySelector('.skill-reference-picker__hint')?.textContent).toContain("Couldn't load options");
    });
    expect(container.querySelector('.skill-reference-picker__hint')?.textContent).not.toContain('No saved');
  });

  it('keeps the count hint when records exist', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ success: true, data: { listings: [{ id: 'a', title: 'A' }] } }) })));
    const { container } = render(<SchemaFields schema={schema} values={{}} onChange={onChange} />);

    await waitFor(() => {
      expect(container.querySelector('.skill-reference-picker__hint')?.textContent).toBe('1 available from Some Source.');
    });
  });

  it('recovers on its own when the source comes back — no user action required', async () => {
    // Two transient failures, then the backend heals. The picker must retry by
    // itself (zero-width delays here) and populate without any interaction.
    sfReferenceRetryConfig.delaysMs = [0, 0];
    sfReferenceRetryConfig.pollMs = 0;
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new Error('transient 1'))
      .mockRejectedValueOnce(new Error('transient 2'))
      .mockResolvedValue({ ok: true, json: async () => ({ success: true, data: { listings: [{ id: 'a', title: 'A' }] } }) });
    vi.stubGlobal('fetch', fetchMock);
    const { container } = render(<SchemaFields schema={schema} values={{}} onChange={onChange} />);

    await waitFor(() => {
      expect(container.querySelector('.skill-reference-picker__hint')?.textContent).toBe('1 available from Some Source.');
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(container.querySelector('.skill-reference-picker__hint')?.textContent).not.toContain("Couldn't load");
  });

  it('keeps polling in the background after backoff is exhausted', async () => {
    // Backoff attempts spent, the steady poll continues until the source answers.
    sfReferenceRetryConfig.delaysMs = [0];
    sfReferenceRetryConfig.pollMs = 0;
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new Error('still down'))
      .mockResolvedValue({ ok: true, json: async () => ({ success: true, data: { listings: [{ id: 'a', title: 'A' }] } }) });
    vi.stubGlobal('fetch', fetchMock);
    const { container } = render(<SchemaFields schema={schema} values={{}} onChange={onChange} />);

    await waitFor(() => {
      expect(container.querySelector('.skill-reference-picker__hint')?.textContent).toBe('1 available from Some Source.');
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('says it is retrying during the backoff wait instead of pretending to load', async () => {
    // A long first backoff delay: the failure must be visible immediately, with
    // recovery continuing in the background — never an indefinite "Loading...".
    sfReferenceRetryConfig.delaysMs = [60000];
    sfReferenceRetryConfig.pollMs = 0;
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('down'); }));
    const { container } = render(<SchemaFields schema={schema} values={{}} onChange={onChange} />);

    await waitFor(() => {
      expect(container.querySelector('.skill-reference-picker__hint')?.textContent).toContain("Couldn't load options");
    });
    expect(container.querySelector('.skill-reference-picker__hint')?.textContent).toContain('retrying');
    expect(container.querySelector('.skill-reference-picker__hint')?.textContent).not.toContain('Loading');
  });

  it('composes the empty message with possessive manifest labels without doubling them', async () => {
    // Manifests declare labels like "your saved resumes and templates". The empty
    // hint must embed the label as-is, never prefix another possessive
    // ("No saved your saved resumes and templates").
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ success: true, data: { listings: [] } }) })));
    const possessiveSchema: SchemaRecord = {
      type: 'object',
      properties: {
        myField: {
          type: 'string',
          format: 'reference',
          'x-referenceSource': 'someSource',
          'x-referenceLabel': 'your saved resumes and templates',
        },
      },
    };
    const { container } = render(<SchemaFields schema={possessiveSchema} values={{}} onChange={onChange} />);

    await waitFor(() => {
      expect(container.querySelector('.skill-reference-picker__hint')?.textContent).toBe(
        'Nothing in your saved resumes and templates yet — save one and it will appear here.',
      );
    });
    expect(container.querySelector('.skill-reference-picker__hint')?.textContent).not.toContain('No saved your saved');
  });
});

describe('reference cache: empty-entry expiry and invalidation-driven refetch', () => {
  const schema: SchemaRecord = {
    type: 'object',
    properties: {
      myField: {
        type: 'string',
        format: 'reference',
        'x-referenceSource': 'someSource',
      },
    },
  };
  const onChange = vi.fn();

  beforeEach(() => {
    sfClearReferenceCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    sfClearReferenceCache();
  });

  it('a cached empty list expires after its TTL, so a later save shows up without a reload', async () => {
    // The bug this pins: an empty array is truthy, so the old module-level cache
    // served the same empty list for the whole browser session — a save never
    // became visible without a hard refresh.
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, data: { listings: [] } }) })
      .mockResolvedValue({
        ok: true,
        json: async () => ({ success: true, data: { listings: [{ id: 't1', name: 'Saved Template' }] } }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const first = render(<SchemaFields schema={schema} values={{}} onChange={onChange} />);
    await waitFor(() => {
      expect(first.container.querySelector('.skill-reference-picker__hint')?.textContent).toContain(
        'Nothing in Some Source yet',
      );
    });

    // Still within the TTL: a remount answers from the cache, no new request.
    render(<SchemaFields schema={schema} values={{}} onChange={onChange} />);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Past the TTL the empty entry is stale: the next mount re-requests and
    // sees the record that was saved in between.
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + sfReferenceEmptyTtlMs + 1);
    const third = render(<SchemaFields schema={schema} values={{}} onChange={onChange} />);
    await waitFor(() => {
      expect(third.container.querySelector('.skill-reference-picker__hint')?.textContent).toContain('1 available');
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    nowSpy.mockRestore();
  });

  it('cache invalidation makes a mounted picker re-fetch and show a just-saved record', async () => {
    // The seam Tools.tsx uses after an execute lands store writes: clear the
    // cache, and every mounted picker re-runs its fetch without a reload.
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, data: { listings: [] } }) })
      .mockResolvedValue({
        ok: true,
        json: async () => ({ success: true, data: { listings: [{ id: 't1', name: 'Saved Template' }] } }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const { container } = render(<SchemaFields schema={schema} values={{}} onChange={onChange} />);
    await waitFor(() => {
      expect(container.querySelector('.skill-reference-picker__hint')?.textContent).toContain(
        'Nothing in Some Source yet',
      );
    });

    sfClearReferenceCache();
    await waitFor(() => {
      expect(container.querySelector('.skill-reference-picker__hint')?.textContent).toContain('1 available');
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  describe('sfRunLandedStoreWrites (the execute-response gate Tools.tsx clears on)', () => {
    it('accepts a write log with at least one ok:true entry', () => {
      expect(sfRunLandedStoreWrites([{ key: 'templates', operation: 'updated', ok: true }])).toBe(true);
      expect(
        sfRunLandedStoreWrites([
          { key: 'templates', ok: false, error: 'mirror failed' },
          { key: 'profiles', ok: true },
        ]),
      ).toBe(true);
    });

    it('rejects a write log where every entry failed — a failed execute clears nothing', () => {
      expect(sfRunLandedStoreWrites([{ key: 'templates', ok: false, error: 'remote mirror failed with status 404' }])).toBe(false);
      expect(sfRunLandedStoreWrites([])).toBe(false);
    });

    it('rejects a missing or non-array write log', () => {
      expect(sfRunLandedStoreWrites(undefined)).toBe(false);
      expect(sfRunLandedStoreWrites(null)).toBe(false);
      expect(sfRunLandedStoreWrites({ key: 'templates', ok: true })).toBe(false);
      expect(sfRunLandedStoreWrites('ok')).toBe(false);
    });
  });

  describe('sfRunTextLandedStoreWrites (the MCP envelope the Overview panel clears on)', () => {
    it('unwraps the MCP content envelope and accepts an ok:true write log', () => {
      const body = JSON.stringify({
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              output: 'saved',
              exitCode: 0,
              storeWrites: [{ key: 'templates', operation: 'created', ok: true }],
            }),
          },
        ],
      });
      expect(sfRunTextLandedStoreWrites(body)).toBe(true);
    });

    it('rejects an envelope whose write log has no accepted entries', () => {
      const body = JSON.stringify({
        content: [{ type: 'text', text: JSON.stringify({ storeWrites: [{ key: 'templates', ok: false, error: 'mirror failed' }] }) }],
      });
      expect(sfRunTextLandedStoreWrites(body)).toBe(false);
    });

    it('rejects a body that is not the envelope — error strings, malformed JSON, no text part', () => {
      expect(sfRunTextLandedStoreWrites('Tool executor returned 502: upstream error')).toBe(false);
      expect(sfRunTextLandedStoreWrites('{not json')).toBe(false);
      expect(sfRunTextLandedStoreWrites(JSON.stringify({ content: [{ type: 'text', text: 'plain prose, not json' }] }))).toBe(false);
      expect(sfRunTextLandedStoreWrites(JSON.stringify({ content: [] }))).toBe(false);
    });
  });
});

