import '@testing-library/jest-dom';
import { render, waitFor } from '@testing-library/react';
import { vi } from 'vitest';

import {
  sfClearReferenceCache,
  sfReferenceRetryConfig,
  SchemaFields,
  type SchemaRecord,
} from './SchemaFields';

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
