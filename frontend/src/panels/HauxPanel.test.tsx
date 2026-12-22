import '@testing-library/jest-dom';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HauxPanel } from './HauxPanel';

const HAUX_ORIGIN = 'http://localhost:5173';

const postReady = (origin: string) => {
  act(() =>
    window.dispatchEvent(
      new MessageEvent('message', { origin, data: { version: '1', type: 'haux:ready' } }),
    ),
  );
};

const postResize = (origin: string, height: number) => {
  act(() =>
    window.dispatchEvent(
      new MessageEvent('message', {
        origin,
        data: { version: '1', type: 'haux:resize', height },
      }),
    ),
  );
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('HauxPanel states', () => {
  it('shows an explicit unconfigured state (no origin, no iframe)', () => {
    render(<HauxPanel />);

    expect(screen.getByText(/not configured/i)).toBeInTheDocument();
    expect(screen.getByText(/VITE_HAUX_ORIGIN/)).toBeInTheDocument();
    expect(screen.queryByTitle('Haux Watch')).not.toBeInTheDocument();
  });

  it('renders the iframe with the EMBED v1 URL contract when configured', () => {
    vi.stubEnv('VITE_HAUX_ORIGIN', HAUX_ORIGIN);
    render(<HauxPanel />);

    const iframe = screen.getByTitle('Haux Watch');
    const src = iframe.getAttribute('src');
    expect(src).toContain('embed=1');
    expect(src).toContain('place=watch');
    expect(src).toContain(`hostOrigin=${encodeURIComponent(window.location.origin)}`);
    expect(screen.getByText(/Connecting to Haux Watch/)).toBeInTheDocument();
  });

  it('reaches the connected state when the frame posts haux:ready', () => {
    vi.stubEnv('VITE_HAUX_ORIGIN', HAUX_ORIGIN);
    render(<HauxPanel />);

    postReady(HAUX_ORIGIN);

    expect(screen.getByText(/Connected to Haux Watch/)).toBeInTheDocument();
    expect(screen.getByTitle('Haux Watch')).toBeInTheDocument();
  });

  it('applies a haux:resize height to the iframe', () => {
    vi.stubEnv('VITE_HAUX_ORIGIN', HAUX_ORIGIN);
    render(<HauxPanel />);

    postResize(HAUX_ORIGIN, 812);

    expect(screen.getByTitle('Haux Watch').getAttribute('style')).toContain('812px');
  });

  it('shows the unavailable state with a link-out after the ready watchdog times out — never a blank frame', () => {
    vi.useFakeTimers();
    vi.stubEnv('VITE_HAUX_ORIGIN', HAUX_ORIGIN);
    render(<HauxPanel />);

    act(() => vi.advanceTimersByTime(15000));

    expect(screen.getByText(/isn.t reachable/i)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Open Haux in a new tab/i })).toHaveAttribute(
      'href',
      HAUX_ORIGIN,
    );
    // The dead frame is unmounted, but the state is explicit, not blank.
    expect(screen.queryByTitle('Haux Watch')).not.toBeInTheDocument();
  });

  it('recovers from unavailable to connected after a retry and a late haux:ready', () => {
    vi.useFakeTimers();
    vi.stubEnv('VITE_HAUX_ORIGIN', HAUX_ORIGIN);
    render(<HauxPanel />);

    act(() => vi.advanceTimersByTime(15000));
    expect(screen.getByText(/isn.t reachable/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    postReady(HAUX_ORIGIN);

    expect(screen.getByText(/Connected to Haux Watch/)).toBeInTheDocument();
  });
});
