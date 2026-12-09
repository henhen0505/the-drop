import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import MockAdapter from 'axios-mock-adapter';
import { apiClient } from '../../services/api';
import { AuthContext, type AuthContextValue } from '../../store/auth-context';
import AdminUserDetail from './AdminUserDetail';

const ADMIN_ID = '99999999-9999-4999-8999-999999999999';
const TARGET_ID = 'abcdefab-abcd-4bcd-8bcd-abcdefabcdef';

const authValue: AuthContextValue = {
  user: {
    id: ADMIN_ID,
    email: 'a@example.com',
    displayName: 'Admin',
    role: 'ADMIN',
    avatarUrl: null,
  },
  isAuthenticated: true,
  isLoading: false,
  login: vi.fn(),
  register: vi.fn(),
  logout: vi.fn(),
  canSignIn: false,
  updateUser: vi.fn(),
  logoutPending: false,
  logoutFailed: false,
  retryLogout: vi.fn(),
  loginWithGoogle: vi.fn(),
};

function detail(overrides: Record<string, unknown> = {}) {
  return {
    id: TARGET_ID,
    email: 'target@example.com',
    displayName: '<b>Target</b>',
    avatarUrl: null,
    role: 'USER',
    emailVerified: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    roleChangedAt: null,
    authMethods: { password: true, google: false },
    submissions: { pending: 0, approved: 0, rejected: 0, merged: 0 },
    promoterVetting: null,
    roleHistory: [],
    ...overrides,
  };
}

describe('AdminUserDetail', () => {
  let apiMock: MockAdapter;
  let queryClient: QueryClient;

  beforeEach(() => {
    apiMock = new MockAdapter(apiClient);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(() => {
    apiMock.restore();
  });

  // The URL uses an upper-case id; the API returns the canonical lower-case one.
  function renderPage(urlId: string = TARGET_ID.toUpperCase(), auth: AuthContextValue = authValue) {
    return render(
      <MemoryRouter initialEntries={[`/admin/users/${urlId}`]}>
        <QueryClientProvider client={queryClient}>
          <AuthContext.Provider value={auth}>
            <Routes>
              <Route path="/admin/users/:id" element={<AdminUserDetail />} />
            </Routes>
          </AuthContext.Provider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
  }

  it('renders user-supplied strings as text', async () => {
    apiMock.onGet(/\/admin\/users\/.+/).reply(200, { data: detail() });
    renderPage();
    expect(await screen.findByText('<b>Target</b>')).toBeInTheDocument();
    expect(screen.queryByText('Target', { selector: 'b' })).toBeNull();
  });

  it('shows the role button for a USER target', async () => {
    apiMock.onGet(/\/admin\/users\/.+/).reply(200, { data: detail() });
    renderPage();
    expect(await screen.findByRole('button', { name: 'Make promoter' })).toBeInTheDocument();
  });

  it('hides the role button for an ADMIN target', async () => {
    apiMock.onGet(/\/admin\/users\/.+/).reply(200, { data: detail({ role: 'ADMIN' }) });
    renderPage();
    await screen.findByText('<b>Target</b>');
    expect(screen.queryByRole('button', { name: /promoter/i })).toBeNull();
  });

  it('hides the role button when the fetched user is the signed-in user', async () => {
    apiMock
      .onGet(/\/admin\/users\/.+/)
      .reply(200, { data: detail({ id: ADMIN_ID, role: 'USER' }) });
    renderPage(ADMIN_ID.toUpperCase());
    await screen.findByText('<b>Target</b>');
    expect(screen.queryByRole('button', { name: /promoter/i })).toBeNull();
  });

  it('keeps the dialog and typed reason open and shows the server message on 409', async () => {
    apiMock.onGet(/\/admin\/users\/.+/).reply(200, { data: detail() });
    apiMock.onPut(`/admin/users/${TARGET_ID}/role`).reply(409, {
      error: {
        code: 'CONFLICT',
        message: 'Another admin changed this user at the same time; retry',
      },
    });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Make promoter' }));
    fireEvent.change(screen.getByLabelText('Reason (optional)'), {
      target: { value: '  Vouched by venue  ' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Change role' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/retry/);
    expect(screen.getByLabelText('Reason (optional)')).toHaveValue('  Vouched by venue  ');
    expect(JSON.parse(apiMock.history.put[0]?.data)).toEqual({
      role: 'PROMOTER',
      reason: 'Vouched by venue',
    });
  });

  it('disables submit when the trimmed reason is over 500 characters', async () => {
    apiMock.onGet(/\/admin\/users\/.+/).reply(200, { data: detail() });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Make promoter' }));
    fireEvent.change(screen.getByLabelText('Reason (optional)'), {
      target: { value: 'x'.repeat(501) },
    });
    expect(screen.getByRole('button', { name: 'Change role' })).toBeDisabled();
  });

  it('closes the dialog and reports no change when roleChangedAt is unchanged', async () => {
    apiMock.onGet(/\/admin\/users\/.+/).reply(200, { data: detail() });
    apiMock
      .onPut(`/admin/users/${TARGET_ID}/role`)
      .reply(200, { data: detail({ role: 'PROMOTER' }) });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Make promoter' }));
    fireEvent.click(screen.getByRole('button', { name: 'Change role' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByRole('status')).toHaveTextContent('nothing changed');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('refreshes after a save on an upper-case URL id and flips the button', async () => {
    const promoted = detail({ role: 'PROMOTER', roleChangedAt: '2026-02-01T00:00:00.000Z' });
    apiMock
      .onGet(`/admin/users/${TARGET_ID}`)
      .replyOnce(200, { data: detail() })
      .onGet(`/admin/users/${TARGET_ID}`)
      .reply(200, { data: promoted });
    apiMock.onPut(`/admin/users/${TARGET_ID}/role`).reply(200, { data: promoted });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Make promoter' }));
    fireEvent.click(screen.getByRole('button', { name: 'Change role' }));

    expect(await screen.findByRole('status')).toHaveTextContent('Role changed to PROMOTER.');
    expect(await screen.findByRole('button', { name: 'Remove promoter' })).toBeInTheDocument();
    expect(apiMock.history.get).toHaveLength(2);
  });

  it('demotes a PROMOTER to USER and shows the from/to roles', async () => {
    const promoter = detail({ role: 'PROMOTER', roleChangedAt: '2026-02-01T00:00:00.000Z' });
    const demoted = detail({ role: 'USER', roleChangedAt: '2026-03-01T00:00:00.000Z' });
    apiMock
      .onGet(`/admin/users/${TARGET_ID}`)
      .replyOnce(200, { data: promoter })
      .onGet(`/admin/users/${TARGET_ID}`)
      .reply(200, { data: demoted });
    apiMock.onPut(`/admin/users/${TARGET_ID}/role`).reply(200, { data: demoted });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Remove promoter' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('PROMOTER to USER');
    fireEvent.click(screen.getByRole('button', { name: 'Change role' }));

    expect(await screen.findByRole('status')).toHaveTextContent('Role changed to USER.');
    expect(JSON.parse(apiMock.history.put[0]?.data)).toEqual({ role: 'USER' });
    expect(await screen.findByRole('button', { name: 'Make promoter' })).toBeInTheDocument();
  });

  it('hides the role button when the signed-in user is unknown', async () => {
    apiMock.onGet(/\/admin\/users\/.+/).reply(200, { data: detail() });
    renderPage(TARGET_ID, { ...authValue, user: null });
    await screen.findByText('<b>Target</b>');
    expect(screen.queryByRole('button', { name: /promoter/i })).toBeNull();
  });

  it('retries after a 409', async () => {
    apiMock.onGet(/\/admin\/users\/.+/).reply(200, { data: detail() });
    apiMock
      .onPut(`/admin/users/${TARGET_ID}/role`)
      .replyOnce(409, {
        error: { code: 'CONFLICT', message: 'Another admin changed this user; retry' },
      })
      .onPut(`/admin/users/${TARGET_ID}/role`)
      .reply(200, {
        data: detail({ role: 'PROMOTER', roleChangedAt: '2026-02-01T00:00:00.000Z' }),
      });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Make promoter' }));
    fireEvent.click(screen.getByRole('button', { name: 'Change role' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/retry/);

    fireEvent.click(screen.getByRole('button', { name: 'Change role' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(apiMock.history.put).toHaveLength(2);
  });

  it('ignores Cancel while a save is in flight, and a later save still sends', async () => {
    const promoted = detail({ role: 'PROMOTER', roleChangedAt: '2026-02-01T00:00:00.000Z' });
    const demoted = detail({ role: 'USER', roleChangedAt: '2026-03-01T00:00:00.000Z' });
    apiMock
      .onGet(`/admin/users/${TARGET_ID}`)
      .replyOnce(200, { data: detail() })
      .onGet(`/admin/users/${TARGET_ID}`)
      .replyOnce(200, { data: promoted })
      .onGet(`/admin/users/${TARGET_ID}`)
      .reply(200, { data: demoted });
    apiMock
      .onPut(`/admin/users/${TARGET_ID}/role`)
      .replyOnce(200, { data: promoted })
      .onPut(`/admin/users/${TARGET_ID}/role`)
      .reply(200, { data: demoted });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Make promoter' }));
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Change role' }));
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    });
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(await screen.findByRole('button', { name: 'Remove promoter' }));
    fireEvent.click(screen.getByRole('button', { name: 'Change role' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(apiMock.history.put).toHaveLength(2);
  });

  it('sends one PUT when the confirm button is clicked twice in the same tick', async () => {
    apiMock.onGet(/\/admin\/users\/.+/).reply(200, { data: detail() });
    apiMock
      .onPut(`/admin/users/${TARGET_ID}/role`)
      .reply(200, { data: detail({ role: 'PROMOTER' }) });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Make promoter' }));
    const confirm = screen.getByRole('button', { name: 'Change role' });
    act(() => {
      fireEvent.click(confirm);
      fireEvent.click(confirm);
    });

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(apiMock.history.put).toHaveLength(1);
  });

  describe('RW-8: the sign-in link', () => {
    const LINK = 'https://app.example/sign-in-code#code=ABCDEFGHJK';
    const EXPIRES = '2026-12-09T21:00:00.000Z';

    it('is hidden when the user has no password', async () => {
      apiMock
        .onGet(/\/admin\/users\/.+/)
        .reply(200, { data: detail({ authMethods: { password: false, google: true } }) });
      renderPage();
      await screen.findByText('Sign-in methods');
      expect(screen.queryByText('Sign-in link')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Create sign-in link' })).not.toBeInTheDocument();
    });

    it('is hidden for an ADMIN-role user, whoever is looking', async () => {
      apiMock.onGet(/\/admin\/users\/.+/).reply(200, { data: detail({ role: 'ADMIN' }) });
      renderPage();
      await screen.findByText('Sign-in methods');
      expect(screen.queryByRole('button', { name: 'Create sign-in link' })).not.toBeInTheDocument();
    });

    it('creates the link once and shows it, the account email, the warning and the message to paste', async () => {
      apiMock.onGet(/\/admin\/users\/.+/).reply(200, { data: detail() });
      apiMock.onPost(`/admin/users/${TARGET_ID}/device-enrolment`).reply(201, {
        data: { link: LINK, accountEmail: 'target@example.com', expiresAt: EXPIRES },
      });
      renderPage();

      fireEvent.click(await screen.findByRole('button', { name: 'Create sign-in link' }));

      const field = await screen.findByLabelText('Sign-in link');
      expect(field).toHaveValue(LINK);
      expect(field).toHaveAttribute('readonly');
      expect(
        screen.getByText(
          "Send this link only to target@example.com, the account's registered address, never to an address given in the request.",
        ),
      ).toBeInTheDocument();
      expect(
        screen.getByText(
          "This link doesn't sign you in. You'll still enter your password. Only open it if you asked The Drop for help, and check that the address is https://app.example.",
        ),
      ).toBeInTheDocument();
      expect(screen.getByText(/Expires /)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Copy' })).toBeInTheDocument();
    });

    it('Copy puts the link on the clipboard', async () => {
      const writeText = vi.fn(() => Promise.resolve());
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
      apiMock.onGet(/\/admin\/users\/.+/).reply(200, { data: detail() });
      apiMock.onPost(`/admin/users/${TARGET_ID}/device-enrolment`).reply(201, {
        data: { link: LINK, accountEmail: 'target@example.com', expiresAt: EXPIRES },
      });
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: 'Create sign-in link' }));

      fireEvent.click(await screen.findByRole('button', { name: 'Copy' }));

      await waitFor(() => expect(writeText).toHaveBeenCalledWith(LINK));
    });

    it('N-7: a relative link is shown as text and does not crash the page', async () => {
      apiMock.onGet(/\/admin\/users\/.+/).reply(200, { data: detail() });
      apiMock.onPost(`/admin/users/${TARGET_ID}/device-enrolment`).reply(201, {
        data: {
          link: '/sign-in-code#code=ABCDEFGHJK',
          accountEmail: 'target@example.com',
          expiresAt: EXPIRES,
        },
      });
      renderPage();

      fireEvent.click(await screen.findByRole('button', { name: 'Create sign-in link' }));

      expect(await screen.findByLabelText('Sign-in link')).toHaveValue(
        '/sign-in-code#code=ABCDEFGHJK',
      );
      expect(screen.getByRole('button', { name: 'Copy' })).toBeInTheDocument();
    });

    it('an error shows its message and no link', async () => {
      const message =
        'This account already added 2 new devices in the last 24 hours. Try again later.';
      apiMock.onGet(/\/admin\/users\/.+/).reply(200, { data: detail() });
      apiMock
        .onPost(`/admin/users/${TARGET_ID}/device-enrolment`)
        .reply(429, { error: { code: 'RATE_LIMITED', message } });
      renderPage();

      fireEvent.click(await screen.findByRole('button', { name: 'Create sign-in link' }));

      expect(await screen.findByText(message)).toBeInTheDocument();
      expect(screen.queryByLabelText('Sign-in link')).not.toBeInTheDocument();
    });

    it('a failure that is not an API error shows the generic message', async () => {
      apiMock.onGet(/\/admin\/users\/.+/).reply(200, { data: detail() });
      apiMock.onPost(`/admin/users/${TARGET_ID}/device-enrolment`).networkError();
      renderPage();

      fireEvent.click(await screen.findByRole('button', { name: 'Create sign-in link' }));

      expect(await screen.findByText("Couldn't create a sign-in link.")).toBeInTheDocument();
    });
  });
});
