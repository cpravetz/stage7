import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it } from 'vitest';
import { useAuthStore } from '../stores/authStore';
import Logout from './Logout';

describe('Logout page (backend-owned sign-out surface)', () => {
  beforeEach(() => {
    localStorage.setItem('token', 'test-token');
    useAuthStore.setState({ token: 'test-token', user: null });
  });

  it('clears only the stage7 session when Sign out is pressed', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <Logout />
      </MemoryRouter>,
    );

    await user.click(screen.getByRole('button', { name: 'Sign out' }));

    expect(useAuthStore.getState().token).toBeNull();
    expect(localStorage.getItem('token')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Signed out' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Sign in again' })).toHaveAttribute('href', '/login');
  });

  it('shows the signed-out state when there is no session', () => {
    useAuthStore.setState({ token: null });
    render(
      <MemoryRouter>
        <Logout />
      </MemoryRouter>,
    );

    expect(screen.getByRole('heading', { name: 'Signed out' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sign out' })).not.toBeInTheDocument();
  });
});