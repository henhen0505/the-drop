import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import MockAdapter from 'axios-mock-adapter';
import { apiClient } from '../../services/api';
import { PromoterSection } from './PromoterSection';

function application(overrides: Record<string, unknown> = {}) {
  return {
    id: 'a1',
    organizationName: 'Night Owls',
    websiteUrl: 'https://example.com',
    socialUrl: null,
    message: null,
    status: 'PENDING',
    reviewNotes: null,
    reviewedAt: null,
    createdAt: '2026-11-01T00:00:00.000Z',
    ...overrides,
  };
}

function status(overrides: Record<string, unknown> = {}) {
  return {
    role: 'USER',
    application: null,
    vetting: null,
    canApply: true,
    reapplyAfter: null,
    ...overrides,
  };
}

describe('PromoterSection', () => {
  let apiMock: MockAdapter;

  beforeEach(() => {
    apiMock = new MockAdapter(apiClient);
  });

  afterEach(() => {
    apiMock.restore();
  });

  function renderSection(data: unknown) {
    apiMock.onGet('/users/me/promoter').reply(200, { data });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <PromoterSection />
        </QueryClientProvider>
      </MemoryRouter>,
    );
  }

  it('offers the apply link when there is no application', async () => {
    renderSection(status());
    const link = await screen.findByRole('link', { name: 'Become a promoter' });
    expect(link).toHaveAttribute('href', '/promoter/apply');
  });

  it('shows a pending application with no apply link', async () => {
    renderSection(status({ application: application(), canApply: false }));
    expect(await screen.findByText(/is under review/)).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('shows rejection notes as text and the cooldown date, without an apply link', async () => {
    renderSection(
      status({
        application: application({
          status: 'REJECTED',
          reviewNotes: '<b>Add a real link</b>',
          reviewedAt: '2026-11-05T00:00:00.000Z',
        }),
        canApply: false,
        reapplyAfter: '2026-12-05T12:00:00.000Z',
      }),
    );
    expect(await screen.findByText(/<b>Add a real link<\/b>/)).toBeInTheDocument();
    expect(screen.getByText(/You can apply again after Dec 5, 2026/)).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('offers re-applying once the cooldown has passed', async () => {
    renderSection(
      status({
        application: application({ status: 'REJECTED', reviewedAt: '2026-01-01T00:00:00.000Z' }),
      }),
    );
    expect(await screen.findByRole('link', { name: 'Apply again' })).toBeInTheDocument();
  });

  it('shows vetting progress for a promoter', async () => {
    renderSection(
      status({
        role: 'PROMOTER',
        canApply: false,
        application: application({ status: 'APPROVED' }),
        vetting: { threshold: 3, approvedSincePromotion: 1, vetted: false },
      }),
    );
    expect(await screen.findByText(/1 of 3 approved submissions/)).toBeInTheDocument();
    const bar = screen.getByLabelText('Vetting progress');
    expect(bar).toHaveAttribute('max', '3');
    expect(bar).toHaveAttribute('value', '1');
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('renders nothing for an admin', async () => {
    const { container } = renderSection(status({ role: 'ADMIN', canApply: false }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(container).toBeEmptyDOMElement();
  });
});
