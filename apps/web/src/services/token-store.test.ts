import { beforeEach, describe, expect, it } from 'vitest';
import * as tokenStore from './token-store';
import { jwt } from '../test/fake-auth-server';

// S23: the session record (plan I1, I2, I4). The token and its owner are written and cleared
// together, and a refreshed token is committed only for the same owner in the same epoch.

const store = tokenStore;

describe('session record', () => {
  beforeEach(() => {
    store.endLocalSession();
  });

  it('beginSession sets the owner and the token and bumps the epoch, synchronously', () => {
    const before = store.getSessionEpoch();
    store.beginSession(jwt('a'), 'a');

    expect(store.getSessionUserId()).toBe('a');
    expect(store.getAccessToken()).toBe(jwt('a'));
    expect(store.getSessionEpoch()).toBe(before + 1);
  });

  it('endLocalSession clears the owner and the token together and bumps the epoch', () => {
    store.beginSession(jwt('a'), 'a');
    const before = store.getSessionEpoch();
    store.endLocalSession();

    expect(store.getSessionUserId()).toBeNull();
    expect(store.getAccessToken()).toBeNull();
    expect(store.getSessionEpoch()).toBe(before + 1);
  });

  it('replaceAccessToken commits a token of the same owner in the same epoch', () => {
    store.beginSession(jwt('a'), 'a');
    const epoch = store.getSessionEpoch();

    expect(store.replaceAccessToken(epoch, jwt('a', 2))).toBe('ok');
    expect(store.getAccessToken()).toBe(jwt('a', 2));
    expect(store.getSessionUserId()).toBe('a');
    expect(store.getSessionEpoch()).toBe(epoch);
  });

  it('replaceAccessToken refuses a token from an earlier epoch', () => {
    store.beginSession(jwt('a'), 'a');
    const epoch = store.getSessionEpoch();
    store.beginSession(jwt('b'), 'b');

    expect(store.replaceAccessToken(epoch, jwt('a', 2))).toBe('stale');
    expect(store.getAccessToken()).toBe(jwt('b'));
  });

  it('replaceAccessToken refuses a token for another account', () => {
    store.beginSession(jwt('a'), 'a');

    expect(store.replaceAccessToken(store.getSessionEpoch(), jwt('b'))).toBe('mismatch');
    expect(store.getAccessToken()).not.toBe(jwt('b'));
  });

  it('replaceAccessToken fails closed on a token whose owner it cannot read', () => {
    store.beginSession(jwt('a'), 'a');

    expect(store.replaceAccessToken(store.getSessionEpoch(), 'opaque-token')).toBe('mismatch');
    expect(store.getAccessToken()).not.toBe('opaque-token');
  });

  it('replaceAccessToken treats an ended session as stale', () => {
    store.beginSession(jwt('a'), 'a');
    store.endLocalSession();

    expect(store.replaceAccessToken(store.getSessionEpoch(), jwt('a', 2))).toBe('stale');
    expect(store.getAccessToken()).toBeNull();
  });

  it('decodeSub reads base64url JWT payloads and rejects junk', () => {
    expect(tokenStore.decodeSub(jwt('abc'))).toBe('abc');
    expect(tokenStore.decodeSub('not-a-jwt')).toBeNull();
    expect(tokenStore.decodeSub('a.%%%.c')).toBeNull();
  });
});
