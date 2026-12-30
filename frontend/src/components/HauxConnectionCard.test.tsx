import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import HauxConnectionCard from './HauxConnectionCard';

const connection = { configured: true, connectionId: 'conn_test', hookUrl: 'https://haux.example/hooks' };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('HauxConnectionCard', () => {
  it('republishes skill declarations without registering or rotating', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(connection), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetcher);
    render(<HauxConnectionCard />);

    fireEvent.click(await screen.findByRole('button', { name: 'Republish skills' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Skills and their configuration were republished');
    expect(fetcher.mock.calls[1]).toEqual(['/api/tool-executor/haux/connection/declaration', expect.objectContaining({ method: 'POST', body: '{}' })]);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('shows a refusal without claiming a refresh succeeded', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(connection), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'invalid declaration' }), { status: 422 }));
    vi.stubGlobal('fetch', fetcher);
    render(<HauxConnectionCard />);

    fireEvent.click(await screen.findByRole('button', { name: 'Republish skills' }));
    await waitFor(() => expect(screen.getByText(/422/)).toBeInTheDocument());
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Republish skills' })).toBeEnabled();
  });
});
