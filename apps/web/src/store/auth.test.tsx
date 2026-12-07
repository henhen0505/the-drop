import { act, fireEvent, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { settle, setupSessionHarness, type Tab } from '../test/tabs';

const h = setupSessionHarness();

/** The bearer the tab's next request carries: what its token store holds. */
async function nextBearerOwner(tab: Tab): Promise<string | null> {
  await act(() => tab.api.apiClient.get('/genres'));
  return tab.requests('/genres').at(-1)!.bearerSub;
}

describe('AuthProvider silent refresh on mount', () => {
  it('restores the session when the refresh cookie is still valid', async () => {
    h.server.signInElsewhere('a');
    const tab = await h.openTab();
    tab.render();
    expect(tab.session()).toBe('loading');

    await settle();

    expect(tab.session()).toBe('user:a');
    expect(await nextBearerOwner(tab)).toBe('a');
  });

  it('leaves the user signed out when there is no refresh cookie', async () => {
    const tab = await h.openTab();
    tab.render();
    await settle();

    expect(tab.requests('/auth/refresh').map((r) => r.status)).toEqual([401]);
    expect(tab.session()).toBe('anon');
    expect(await nextBearerOwner(tab)).toBeNull();
  });
});

describe('AuthProvider login/logout', () => {
  it('login keeps the token in memory and populates the user', async () => {
    const tab = await h.openTab();
    tab.render();
    await settle();

    await act(() => tab.auth().login('a@x.com', 'pw'));
    await settle();

    expect(tab.session()).toBe('user:a');
    expect(await nextBearerOwner(tab)).toBe('a');
  });

  it('logout clears the token and the user', async () => {
    const tab = await h.openTab();
    tab.render();
    await settle();
    await act(() => tab.auth().login('a@x.com', 'pw'));
    await settle();

    await act(() => tab.auth().logout());
    await settle();

    expect(tab.session()).toBe('anon');
    expect(await nextBearerOwner(tab)).toBeNull();
  });
});

describe('AuthProvider reload and StrictMode', () => {
  it('sends one refresh, with the CSRF header, when StrictMode double-mounts', async () => {
    h.server.signInElsewhere('a');
    const tab = await h.openTab();
    tab.render(null, { strict: true });
    await settle();

    expect(tab.session()).toBe('user:a');
    expect(tab.requests('/auth/refresh').map((r) => r.csrf)).toEqual([true]);
  });

  it('restores the session after a reload, because the CSRF header is always sent', async () => {
    const first = await h.openTab();
    first.render();
    await settle();
    await act(() => first.auth().login('a@x.com', 'pw'));
    await settle();
    first.unmount();

    const reloaded = await h.openTab();
    reloaded.render();
    await settle();

    expect(reloaded.session()).toBe('user:a');
    expect(reloaded.requests('/auth/refresh').map((r) => [r.csrf, r.status])).toEqual([
      [true, 200],
    ]);
  });

  it('Retry sends the CSRF header on the refresh and on the logout', async () => {
    const tab = await h.openTab();
    tab.render(<tab.Header />);
    await settle();
    await act(() => tab.auth().login('a@x.com', 'pw'));
    await settle();
    h.server.fault('/auth/logout', 'network');
    fireEvent.click(tab.screen.getByRole('button', { name: 'Log out' }));
    await settle();
    const mark = h.server.log.length;

    fireEvent.click(within(tab.screen.getByRole('alert')).getByRole('button', { name: 'Retry' }));
    await settle();

    const sent = h.server.log.slice(mark);
    expect(sent.some((r) => r.path === '/auth/refresh')).toBe(true);
    expect(sent.some((r) => r.path === '/auth/logout')).toBe(true);
    expect(sent.filter((r) => r.path.startsWith('/auth/')).every((r) => r.csrf)).toBe(true);
  });
});
