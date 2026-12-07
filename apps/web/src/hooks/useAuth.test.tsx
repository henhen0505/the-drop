import { Route, Routes } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { settle, setupSessionHarness, type Tab } from '../test/tabs';

const h = setupSessionHarness();

describe('ProtectedRoute', () => {
  function renderProtected(tab: Tab) {
    tab.render(
      <Routes>
        <Route path="/login" element={<div>login page</div>} />
        <Route
          path="/"
          element={
            <tab.ProtectedRoute>
              <div>secret content</div>
            </tab.ProtectedRoute>
          }
        />
      </Routes>,
    );
  }

  it('redirects to /login when there is no valid session', async () => {
    const tab = await h.openTab();
    renderProtected(tab);
    await settle();

    expect(tab.screen.getByText('login page')).toBeInTheDocument();
    expect(tab.screen.queryByText('secret content')).not.toBeInTheDocument();
  });

  it('renders the protected content once the session is restored', async () => {
    h.server.signInElsewhere('a');
    const tab = await h.openTab();
    renderProtected(tab);
    await settle();

    expect(tab.screen.getByText('secret content')).toBeInTheDocument();
  });
});

describe('AdminRoute', () => {
  function renderAdmin(tab: Tab) {
    tab.render(
      <Routes>
        <Route path="/login" element={<div>login page</div>} />
        <Route path="/" element={<div>home page</div>} />
        <Route
          path="/admin/events"
          element={
            <tab.AdminRoute>
              <div>admin content</div>
            </tab.AdminRoute>
          }
        />
      </Routes>,
      { route: '/admin/events' },
    );
  }

  it('redirects to /login when there is no valid session', async () => {
    const tab = await h.openTab();
    renderAdmin(tab);
    await settle();

    expect(tab.screen.getByText('login page')).toBeInTheDocument();
    expect(tab.screen.queryByText('admin content')).not.toBeInTheDocument();
  });

  it('redirects to / when the signed-in user is not an admin', async () => {
    h.server.signInElsewhere('a');
    const tab = await h.openTab();
    renderAdmin(tab);
    await settle();

    expect(tab.screen.getByText('home page')).toBeInTheDocument();
    expect(tab.screen.queryByText('admin content')).not.toBeInTheDocument();
  });

  it('renders the admin content for a signed-in ADMIN user', async () => {
    h.server.addAccount({ id: 'admin', displayName: 'Admin', role: 'ADMIN' });
    h.server.signInElsewhere('admin');
    const tab = await h.openTab();
    renderAdmin(tab);
    await settle();

    expect(tab.screen.getByText('admin content')).toBeInTheDocument();
  });
});
