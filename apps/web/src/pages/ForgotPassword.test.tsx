import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { act, fireEvent, render, screen } from '@testing-library/react';
import MockAdapter from 'axios-mock-adapter';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { apiClient } from '../services/api';
import ForgotPassword from './ForgotPassword';

const SENT = /If an account exists for that email, we've sent a link to reset your password\./;

describe('ForgotPassword', () => {
  let apiMock: MockAdapter;

  beforeEach(() => {
    apiMock = new MockAdapter(apiClient);
    render(
      <MemoryRouter initialEntries={['/forgot-password']}>
        <Routes>
          <Route path="/forgot-password" element={<ForgotPassword />} />
        </Routes>
      </MemoryRouter>,
    );
  });

  afterEach(() => {
    apiMock.restore();
  });

  async function submit(email: string) {
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: email } });
    fireEvent.submit(screen.getByRole('button', { name: /send reset link/i }).closest('form')!);
    await act(async () => undefined);
  }

  it('a 200 shows the generic text, hides the form and posts the email', async () => {
    apiMock.onPost('/auth/forgot-password').reply(200, { data: { message: 'ok' } });
    await submit('a@x.com');

    expect(screen.getByText(SENT)).toHaveTextContent('The link expires in 1 hour.');
    expect(screen.queryByLabelText('Email')).not.toBeInTheDocument();
    expect(JSON.parse(apiMock.history.post[0]!.data as string)).toEqual({ email: 'a@x.com' });
    expect(screen.getByRole('link', { name: 'Back to log in' })).toHaveAttribute('href', '/login');
  });

  it.each([
    ['a@x.com', { data: { message: 'If the email exists, a reset link was sent.' } }],
    ['nobody@x.com', { data: { message: 'Something else entirely' } }],
  ])('shows the same text for %s whatever the server body says', async (email, body) => {
    apiMock.onPost('/auth/forgot-password').reply(200, body);
    await submit(email);

    expect(screen.getByText(SENT).textContent).toBe(
      "If an account exists for that email, we've sent a link to reset your password. The link expires in 1 hour.",
    );
    expect(screen.queryByText('Something else entirely')).not.toBeInTheDocument();
  });

  it('a 429 shows the server message and keeps the form', async () => {
    apiMock
      .onPost('/auth/forgot-password')
      .reply(429, { error: { code: 'RATE_LIMITED', message: 'Too many requests' } });
    await submit('a@x.com');

    expect(screen.getByText('Too many requests')).toBeInTheDocument();
    expect(screen.getByLabelText('Email')).toBeInTheDocument();
  });

  it('a network error shows the generic failure and keeps the form', async () => {
    apiMock.onPost('/auth/forgot-password').networkError();
    await submit('a@x.com');

    expect(screen.getByText('Something went wrong. Please try again.')).toBeInTheDocument();
    expect(screen.getByLabelText('Email')).toBeInTheDocument();
  });

  it('a 5xx shows the generic failure and keeps the form', async () => {
    apiMock
      .onPost('/auth/forgot-password')
      .reply(500, { error: { code: 'INTERNAL', message: 'boom' } });
    await submit('a@x.com');

    expect(screen.getByText('Something went wrong. Please try again.')).toBeInTheDocument();
    expect(screen.queryByText('boom')).not.toBeInTheDocument();
  });

  it('disables the button while the request is in flight', async () => {
    let finish: () => void = () => undefined;
    apiMock.onPost('/auth/forgot-password').reply(
      () =>
        new Promise((resolve) => {
          finish = () => resolve([200, { data: { message: 'ok' } }]);
        }),
    );
    await submit('a@x.com');
    expect(screen.getByRole('button')).toBeDisabled();

    await act(async () => finish());
    expect(screen.getByText(SENT)).toBeInTheDocument();
  });
});
