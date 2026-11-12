import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import MockAdapter from 'axios-mock-adapter';
import { apiClient } from '../../services/api';
import AdminPromoterApplications from './AdminPromoterApplications';

const APP_ID = 'abcdefab-abcd-4bcd-8bcd-abcdefabcdef';

function application(overrides: Record<string, unknown> = {}) {
  return {
    id: APP_ID,
    organizationName: '<i>Night Owls</i>',
    websiteUrl: 'https://example.com',
    socialUrl: 'javascript:alert(1)',
    message: '<script>x</script>',
    status: 'PENDING',
    reviewNotes: null,
    reviewedAt: null,
    createdAt: '2026-11-01T00:00:00.000Z',
    applicant: {
      id: '11111111-1111-4111-8111-111111111111',
      email: 'a@example.com',
      displayName: 'Alex',
      role: 'USER',
      createdAt: '2026-01-01T00:00:00.000Z',
      submissions: { approved: 2, rejected: 1 },
    },
    reviewedBy: null,
    ...overrides,
  };
}

/** The confirm button inside the open dialog (the card has a same-named button too). */
function dialogButton(name: string): HTMLElement {
  const dialog = screen.getByRole('dialog');
  const button = Array.from(dialog.querySelectorAll('button')).find(
    (candidate) => candidate.textContent === name,
  );
  if (!button) throw new Error(`No ${name} button in dialog`);
  return button;
}

describe('AdminPromoterApplications', () => {
  let apiMock: MockAdapter;

  beforeEach(() => {
    apiMock = new MockAdapter(apiClient);
  });

  afterEach(() => {
    apiMock.restore();
  });

  function renderPage() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <AdminPromoterApplications />
        </QueryClientProvider>
      </MemoryRouter>,
    );
  }

  function listReply(items: unknown[] = [application()]) {
    apiMock.onGet('/admin/promoter-applications').reply(200, { data: items, cursor: null });
  }

  it('renders applicant text as text and unsafe links as plain text', async () => {
    listReply();
    renderPage();
    expect(await screen.findByText('<i>Night Owls</i>')).toBeInTheDocument();
    expect(screen.getByText('<script>x</script>')).toBeInTheDocument();

    const site = screen.getByRole('link', { name: 'https://example.com' });
    expect(site).toHaveAttribute('rel', 'noopener noreferrer nofollow');
    expect(site).toHaveAttribute('target', '_blank');
    expect(screen.getByText('javascript:alert(1)').closest('a')).toBeNull();
  });

  it('labels the notes field "Visible to the applicant" and sends trimmed notes', async () => {
    listReply();
    apiMock.onPatch(`/admin/promoter-applications/${APP_ID}`).reply(200, { data: application() });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Reject' }));
    fireEvent.change(screen.getByLabelText('Visible to the applicant'), {
      target: { value: '  Add a link  ' },
    });
    fireEvent.click(dialogButton('Reject'));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(JSON.parse(apiMock.history.patch[0]?.data)).toEqual({
      status: 'REJECTED',
      reviewNotes: 'Add a link',
    });
  });

  it('omits reviewNotes when blank', async () => {
    listReply();
    apiMock.onPatch(`/admin/promoter-applications/${APP_ID}`).reply(200, { data: application() });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    fireEvent.change(screen.getByLabelText('Visible to the applicant'), {
      target: { value: '   ' },
    });
    fireEvent.click(dialogButton('Approve'));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(JSON.parse(apiMock.history.patch[0]?.data)).toEqual({ status: 'APPROVED' });
  });

  it('keeps the dialog open with the server message on a retryable 409, then retries', async () => {
    listReply();
    apiMock
      .onPatch(`/admin/promoter-applications/${APP_ID}`)
      .replyOnce(409, {
        error: { code: 'CONFLICT', message: 'Another admin changed this user; retry' },
      })
      .onPatch(`/admin/promoter-applications/${APP_ID}`)
      .reply(200, { data: application({ status: 'APPROVED' }) });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    fireEvent.click(dialogButton('Approve'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/retry/);
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    fireEvent.click(dialogButton('Approve'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(apiMock.history.patch).toHaveLength(2);
  });

  it('ignores Cancel pressed in the same tick as confirm', async () => {
    listReply();
    apiMock
      .onPatch(`/admin/promoter-applications/${APP_ID}`)
      .reply(200, { data: application({ status: 'APPROVED' }) });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    act(() => {
      fireEvent.click(dialogButton('Approve'));
      fireEvent.click(dialogButton('Cancel'));
    });
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(apiMock.history.patch).toHaveLength(1);
  });

  it('sends one PATCH when confirm is clicked twice in the same tick', async () => {
    listReply();
    apiMock
      .onPatch(`/admin/promoter-applications/${APP_ID}`)
      .reply(200, { data: application({ status: 'APPROVED' }) });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    const confirm = dialogButton('Approve');
    act(() => {
      fireEvent.click(confirm);
      fireEvent.click(confirm);
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(apiMock.history.patch).toHaveLength(1);
  });

  it('shows review notes and reviewer on the rejected tab, without action buttons', async () => {
    apiMock.onGet('/admin/promoter-applications').reply((config) => {
      const rejected = config.params?.status === 'REJECTED';
      return [
        200,
        {
          data: rejected
            ? [
                application({
                  status: 'REJECTED',
                  reviewNotes: 'Needs a real site',
                  reviewedAt: '2026-11-02T00:00:00.000Z',
                  reviewedBy: { id: 'r1', displayName: 'Root' },
                }),
              ]
            : [],
          cursor: null,
        },
      ];
    });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Rejected' }));
    expect(await screen.findByText(/Needs a real site/)).toBeInTheDocument();
    expect(screen.getByText(/by Root/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  });
});
