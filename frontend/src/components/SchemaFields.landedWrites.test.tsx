import '@testing-library/jest-dom';
import { render, waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import {
  sfClearReferenceCache,
  sfReferenceEmptyTtlMs,
  sfRunLandedStoreWrites,
  sfRunTextLandedStoreWrites,
  SchemaFields,
  type SchemaRecord,
} from './SchemaFields';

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

