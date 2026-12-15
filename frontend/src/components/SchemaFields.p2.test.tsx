import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { vi } from 'vitest';

import {
  sfClearReferenceCache,
  SchemaFields,
  type SchemaRecord,
} from './SchemaFields';

const LISTINGS_PAYLOAD = {
  success: true,
  data: {
    listings: [
      { id: 'job-1', title: 'Senior Platform Engineer', company: 'Alpha Analytics', location: 'Worldwide', applyUrl: 'https://alpha.example.com/apply/1' },
      { id: 'job-2', title: 'Senior Engineer, Payments', company: 'Eta Bank', applyUrl: 'https://www.arbeitnow.com/view/senior-engineer-payments-eta-1' },
    ],
  },
};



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
