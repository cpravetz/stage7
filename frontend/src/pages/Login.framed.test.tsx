import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Login from './Login';

const originalTop = Object.getOwnPropertyDescriptor(window, 'top');

function frameTheWindow(): void {
  // window.self !== window.top makes Login treat this as an Haux frame.
  Object.defineProperty(window, 'top', { value: {}, configurable: true });
}

afterEach(() => {
  if (originalTop) Object.defineProperty(window, 'top', originalTop);
  vi.unstubAllGlobals();
});

describe('Login page inside a Haux frame', () => {
  it('stays on the sign-in page and offers the app in a new tab', async () => {
    frameTheWindow();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ token: 'frame-token', user: { id: 'u1', email: 'a@b.c', name: 'A', roles: [] } }),
    }));

    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <Login />
      </MemoryRouter>,
    );

    await user.type(screen.getByPlaceholderText('Email'), 'a@b.c');
    await user.type(screen.getByPlaceholderText('Password'), 'password123');
    await user.click(screen.getByRole('button', { name: 'Sign In' }));

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Signed in to stage7' })).toBeInTheDocument());
    expect(localStorage.getItem('token')).toBe('frame-token');
    expect(screen.getByRole('button', { name: 'Open stage7' })).toBeInTheDocument();
    // The frame must not navigate into the app shell.
    expect(screen.queryByRole('heading', { name: 'stage7' })).not.toBeInTheDocument();
  });
});