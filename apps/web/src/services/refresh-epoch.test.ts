import { describe, expect, it } from 'vitest';
import { waitFor } from '@testing-library/react';
import type { Hold } from '../test/fake-auth-server';
import { setupSessionHarness, type Tab } from '../test/tabs';

// A token refresh that outlives its session is discarded (plan I2). Logout under the
// non-re-entrant lock is covered end to end by S5a in store/session-logout.test.tsx.

const h = setupSessionHarness();

async function session(tab: Tab, userId: string): Promise<string> {
  const response = await tab.api.apiClient.post<{ data: { accessToken: string } }>('/auth/login', {
    email: `${userId}@x.com`,
    password: 'pw',
  });
  const token = response.data.data.accessToken;
  tab.store.beginSession(token, userId);
  return token;
}

async function arrival(hold: Hold): Promise<void> {
  await waitFor(() => expect(hold.isWaiting(), 'the held request was never sent').toBe(true));
}

describe('a token refresh that outlives its session is discarded', () => {
  it('a logout while the refresh is out leaves no token, and the next call has no Authorization', async () => {
    const tab = await h.openTab();
    await session(tab, 'a');
    h.server.expireAccessTokens();
    const refresh = h.server.hold('/auth/refresh');
    const request = tab.api.apiClient.get('/notifications').catch((e: unknown) => e);
    await arrival(refresh);

    tab.store.endLocalSession();
    refresh.release();

    expect(await request).toBeInstanceOf(tab.api.StaleSessionError);
    expect(tab.store.getAccessToken()).toBeNull();
    await tab.api.apiClient.get('/genres');
    expect(tab.requests('/genres')[0]!.bearer).toBeNull();
  });

  it("a login as B while A's refresh is out keeps B's token", async () => {
    const tab = await h.openTab();
    await session(tab, 'a');
    h.server.expireAccessTokens();
    const refresh = h.server.hold('/auth/refresh');
    const request = tab.api.apiClient.get('/notifications').catch((e: unknown) => e);
    await arrival(refresh);

    const tokenB = await session(tab, 'b');
    refresh.release();

    expect(await request).toBeInstanceOf(tab.api.StaleSessionError);
    expect(tab.store.getAccessToken()).toBe(tokenB);
  });

  it('a refresh asked for after a logout gets its own request', async () => {
    h.server.signInElsewhere('a');
    const tab = await h.openTab();
    const first = h.server.hold('/auth/refresh');
    const stale = tab.api
      .fetchFreshAccessToken(tab.store.getSessionEpoch())
      .catch((e: unknown) => e);
    await arrival(first);

    tab.store.endLocalSession();
    const fresh = tab.api.fetchFreshAccessToken(tab.store.getSessionEpoch());
    first.release();

    expect(await stale).toBeInstanceOf(tab.api.StaleSessionError);
    expect(h.server.ownerOf(await fresh)).toBe('a');
    expect(tab.requests('/auth/refresh')).toHaveLength(2);
  });
});
