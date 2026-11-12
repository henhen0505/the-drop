import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import MockAdapter from 'axios-mock-adapter';
import { apiClient } from '../services/api';
import PromoterApply from './PromoterApply';

const OPEN_STATUS = {
  role: 'USER',
  application: null,
  vetting: null,
  canApply: true,
  reapplyAfter: null,
};

describe('PromoterApply', () => {
  let apiMock: MockAdapter;

  beforeEach(() => {
    apiMock = new MockAdapter(apiClient);
  });

  afterEach(() => {
    apiMock.restore();
  });

  function renderPage(status: unknown = OPEN_STATUS) {
    apiMock.onGet('/users/me/promoter').reply(200, { data: status });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <PromoterApply />
        </QueryClientProvider>
      </MemoryRouter>,
    );
  }

  async function fill(org: string, website = '', social = '') {
    fireEvent.change(await screen.findByLabelText('Organization name'), {
      target: { value: org },
    });
    fireEvent.change(screen.getByLabelText('Website'), { target: { value: website } });
    fireEvent.change(screen.getByLabelText('Social link'), { target: { value: social } });
  }

  it('requires at least one link and sends nothing', async () => {
    renderPage();
    await fill('Night Owls');
    fireEvent.click(screen.getByRole('button', { name: 'Submit application' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/at least one link/i);
    expect(apiMock.history.post).toHaveLength(0);
  });

  it('rejects a non-http link client-side', async () => {
    renderPage();
    await fill('Night Owls', 'javascript:alert(1)');
    fireEvent.click(screen.getByRole('button', { name: 'Submit application' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/http/);
    expect(apiMock.history.post).toHaveLength(0);
  });

  it('rejects an http link without "//", which the server would refuse', async () => {
    renderPage();
    await fill('Night Owls', '', 'http:example.com');
    fireEvent.click(screen.getByRole('button', { name: 'Submit application' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/http/);
    expect(apiMock.history.post).toHaveLength(0);
  });

  it('keeps the sent screen when the status refetch after submit fails', async () => {
    renderPage();
    apiMock.onPost('/users/me/promoter-application').reply(201, { data: {} });
    await fill('Night Owls', 'https://example.com');
    apiMock.onGet('/users/me/promoter').reply(500, { error: { message: 'down' } });
    fireEvent.click(screen.getByRole('button', { name: 'Submit application' }));
    expect(await screen.findByText('Application sent')).toBeInTheDocument();
    await waitFor(() => expect(apiMock.history.get.length).toBeGreaterThan(1));
    expect(screen.getByText('Application sent')).toBeInTheDocument();
  });

  it('requires an organization name', async () => {
    renderPage();
    await fill('   ', 'https://example.com');
    fireEvent.click(screen.getByRole('button', { name: 'Submit application' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Organization name/);
    expect(apiMock.history.post).toHaveLength(0);
  });

  it('submits trimmed values and omits blank optional fields', async () => {
    apiMock.onPost('/users/me/promoter-application').reply(201, { data: { id: 'a1' } });
    renderPage();
    await fill('  Night Owls  ', '', ' https://example.com/x ');
    fireEvent.click(screen.getByRole('button', { name: 'Submit application' }));

    expect(await screen.findByText('Application sent')).toBeInTheDocument();
    expect(JSON.parse(apiMock.history.post[0]?.data)).toEqual({
      organizationName: 'Night Owls',
      socialUrl: 'https://example.com/x',
    });
  });

  it('shows the server message on 409 and lets the user retry (guard not stuck)', async () => {
    apiMock
      .onPost('/users/me/promoter-application')
      .replyOnce(409, {
        error: { code: 'CONFLICT', message: 'You already have a pending application' },
      })
      .onPost('/users/me/promoter-application')
      .reply(201, { data: { id: 'a1' } });
    renderPage();
    await fill('Night Owls', 'https://example.com');
    fireEvent.click(screen.getByRole('button', { name: 'Submit application' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('already have a pending');

    fireEvent.click(screen.getByRole('button', { name: 'Submit application' }));
    expect(await screen.findByText('Application sent')).toBeInTheDocument();
    expect(apiMock.history.post).toHaveLength(2);
  });

  it('sends one POST when submitted twice in the same tick', async () => {
    apiMock.onPost('/users/me/promoter-application').reply(201, { data: { id: 'a1' } });
    renderPage();
    await fill('Night Owls', 'https://example.com');
    const form = screen.getByRole('button', { name: 'Submit application' }).closest('form')!;
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    await waitFor(() => expect(screen.getByText('Application sent')).toBeInTheDocument());
    expect(apiMock.history.post).toHaveLength(1);
  });

  it('shows the cooldown date instead of the form when applying is blocked', async () => {
    renderPage({
      ...OPEN_STATUS,
      canApply: false,
      reapplyAfter: '2026-12-05T12:00:00.000Z',
      application: { status: 'REJECTED' },
    });
    expect(await screen.findByText(/You can apply again after Dec 5, 2026/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Organization name')).toBeNull();
  });
});
