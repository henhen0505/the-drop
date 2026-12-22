import type { Client, ClientConfig } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import {
  connectWithRetry,
  describeMigrationError,
  isRetryableConnectError,
} from '../../../src/db/migrate';

const nodeError = (code: string, message = code) => Object.assign(new Error(message), { code });
// pg's own errors for a server that said no carry a SQLSTATE; drizzle wraps them one level down.
const pgError = (code: string) => Object.assign(new Error('server said no'), { code });

describe('isRetryableConnectError', () => {
  it.each([
    ['ECONNREFUSED', nodeError('ECONNREFUSED')],
    ['ETIMEDOUT', nodeError('ETIMEDOUT')],
    ['EHOSTUNREACH', nodeError('EHOSTUNREACH')],
    ['ENETUNREACH', nodeError('ENETUNREACH')],
    ['ECONNRESET', nodeError('ECONNRESET')],
    ['ENOTFOUND', nodeError('ENOTFOUND')],
    ['EAI_AGAIN', nodeError('EAI_AGAIN')],
    ['57P03 cannot connect now', pgError('57P03')],
    ['57P01 admin shutdown', pgError('57P01')],
    ['53300 too many connections', pgError('53300')],
    ['08006 connection failure', pgError('08006')],
    ['08001 unable to establish', pgError('08001')],
    ["pg's connect timeout (no code)", new Error('timeout expired')],
    ['a connection closed during startup', new Error('Connection terminated unexpectedly')],
    ['an error wrapped under cause', new Error('wrapper', { cause: nodeError('ECONNREFUSED') })],
  ])('retries %s', (_name, err) => {
    expect(isRetryableConnectError(err)).toBe(true);
  });

  it.each([
    ['28P01 wrong password', pgError('28P01')],
    ['28000 no pg_hba entry (plaintext refused)', pgError('28000')],
    ['3D000 no such database', pgError('3D000')],
    ['53200 out of memory (a wait does not fix it)', pgError('53200')],
    ['42501 permission denied', pgError('42501')],
    ['DEPTH_ZERO_SELF_SIGNED_CERT', nodeError('DEPTH_ZERO_SELF_SIGNED_CERT', 'self-signed')],
    ['SELF_SIGNED_CERT_IN_CHAIN', nodeError('SELF_SIGNED_CERT_IN_CHAIN')],
    ['UNABLE_TO_GET_ISSUER_CERT_LOCALLY', nodeError('UNABLE_TO_GET_ISSUER_CERT_LOCALLY')],
    ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', nodeError('UNABLE_TO_VERIFY_LEAF_SIGNATURE')],
    ['CERT_HAS_EXPIRED', nodeError('CERT_HAS_EXPIRED')],
    ['ERR_TLS_CERT_ALTNAME_INVALID', nodeError('ERR_TLS_CERT_ALTNAME_INVALID')],
    ['a server with no TLS', new Error('The server does not support SSL connections')],
    ['a TLS error under cause', new Error('wrapper', { cause: nodeError('CERT_HAS_EXPIRED') })],
    ['an unknown Node code', nodeError('ERR_SOMETHING_NEW')],
    ['an error with no code and an unknown message', new Error('boom')],
    ['a non-error', 'ECONNREFUSED'],
    ['undefined', undefined],
  ])('does not retry %s', (_name, err) => {
    expect(isRetryableConnectError(err)).toBe(false);
  });
});

describe('describeMigrationError', () => {
  const pgFailure = () => {
    const cause = Object.assign(
      new Error('invalid input syntax for type integer: "alice@example.com"'),
      {
        code: '22P02',
        detail: 'Failing row contains (alice@example.com, $argon2id$HASH)',
        where: 'SQL statement "UPDATE users SET x = 1"',
        schema: 'public',
        table: 'users',
        column: 'display_name',
        dataType: 'integer',
        routine: 'pg_strtoint32_safe',
        constraint: 'users_email_key',
      },
    );
    class DrizzleQueryError extends Error {
      query = 'UPDATE users SET display_name = (email::integer)::text';
      params = ['alice@example.com'];
    }
    return new DrizzleQueryError('Failed query: ... params: alice@example.com', { cause });
  };

  it('keeps the allowlisted fields of a drizzle-wrapped pg error', () => {
    expect(describeMigrationError(pgFailure())).toEqual({
      type: 'DrizzleQueryError',
      pgCode: '22P02',
      pgConstraint: 'users_email_key',
      query: 'UPDATE users SET display_name = (email::integer)::text',
      schema: 'public',
      table: 'users',
      column: 'display_name',
      dataType: 'integer',
      routine: 'pg_strtoint32_safe',
    });
  });

  it('never carries a message, stack, detail, where or params', () => {
    const text = JSON.stringify(describeMigrationError(pgFailure()));
    for (const leak of [
      'alice@example',
      'HASH',
      'Failing row',
      'invalid input',
      'params',
      'stack',
    ]) {
      expect(text).not.toContain(leak);
    }
  });

  it('describes a non-pg error by type alone, and a non-error as empty', () => {
    expect(describeMigrationError(new TypeError('secret'))).toEqual({ type: 'TypeError' });
    expect(describeMigrationError('raw secret')).toEqual({});
  });
});

interface FakeClient {
  connect: ReturnType<typeof vi.fn>;
  end: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
}

function harness(outcomes: (Error | 'ok')[]) {
  const clients: FakeClient[] = [];
  const createClient = vi.fn((_config: ClientConfig) => {
    const outcome = outcomes[clients.length];
    const fake: FakeClient = {
      connect: vi.fn(async () => {
        if (outcome instanceof Error) throw outcome;
      }),
      end: vi.fn(async () => undefined),
      on: vi.fn(),
    };
    clients.push(fake);
    return fake as unknown as Client;
  });
  const sleep = vi.fn(async (_ms: number) => undefined);
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const run = () =>
    connectWithRetry({
      connection: { connectionString: 'postgresql://u:p@db.example/x' },
      connectTimeoutMs: 10_000,
      retryCapMs: 30_000,
      log,
      createClient,
      sleep,
    });
  return { clients, createClient, sleep, log, run };
}

describe('connectWithRetry', () => {
  it('retries a refused connection, with a new client each time, and then returns the connected one', async () => {
    const h = harness([nodeError('ECONNREFUSED'), nodeError('ECONNREFUSED'), 'ok']);
    const client = await h.run();
    expect(h.createClient).toHaveBeenCalledTimes(3);
    expect(client).toBe(h.clients[2]);
    expect(new Set(h.clients).size).toBe(3);
    expect(h.sleep.mock.calls.map((c) => c[0])).toEqual([1_000, 2_000]);
    expect(h.log.warn).toHaveBeenCalledTimes(2);
    expect(h.log.warn.mock.calls[0]![0]).toMatchObject({
      event: 'migrations',
      outcome: 'db_unreachable',
      attempt: 1,
      retryInMs: 1_000,
      code: 'ECONNREFUSED',
    });
    // The failed attempts' clients are ended; the connected one is the caller's.
    expect(h.clients[0]!.end).toHaveBeenCalled();
    expect(h.clients[2]!.end).not.toHaveBeenCalled();
  });

  it('gives every client an error listener before it connects, and the pool connect timeout', async () => {
    const h = harness(['ok']);
    await h.run();
    expect(h.clients[0]!.on).toHaveBeenCalledWith('error', expect.any(Function));
    expect(h.createClient.mock.calls[0]![0]).toMatchObject({
      connectionString: 'postgresql://u:p@db.example/x',
      connectionTimeoutMillis: 10_000,
    });
  });

  it('retries 53300 with the same backoff, warning first and then error from the tenth attempt', async () => {
    const outcomes: (Error | 'ok')[] = Array.from({ length: 10 }, () => pgError('53300'));
    outcomes.push('ok');
    const h = harness(outcomes);
    await h.run();
    expect(h.createClient).toHaveBeenCalledTimes(11);
    expect(h.sleep.mock.calls.slice(0, 6).map((c) => c[0])).toEqual([
      1_000, 2_000, 4_000, 8_000, 16_000, 30_000,
    ]);
    expect(h.log.warn).toHaveBeenCalledTimes(9);
    expect(h.log.warn.mock.calls[0]![0]).toMatchObject({
      outcome: 'db_unreachable',
      code: '53300',
    });
    expect(h.log.error).toHaveBeenCalledTimes(1);
    expect(h.log.error.mock.calls[0]![0]).toMatchObject({ attempt: 10, code: '53300' });
  });

  it('caps the wait at retryCapMs and logs at error level from the tenth attempt', async () => {
    const outcomes: (Error | 'ok')[] = Array.from(
      { length: 11 },
      () => new Error('timeout expired'),
    );
    outcomes.push('ok');
    const h = harness(outcomes);
    await h.run();
    const waits = h.sleep.mock.calls.map((c) => c[0]);
    expect(waits.slice(0, 6)).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000]);
    expect(Math.max(...waits)).toBe(30_000);
    expect(h.log.warn).toHaveBeenCalledTimes(9);
    expect(h.log.error).toHaveBeenCalledTimes(2);
    expect(h.log.error.mock.calls[0]![0]).toMatchObject({ attempt: 10, outcome: 'db_unreachable' });
  });

  it.each([
    ['28P01', pgError('28P01')],
    ['3D000', pgError('3D000')],
    ['DEPTH_ZERO_SELF_SIGNED_CERT', nodeError('DEPTH_ZERO_SELF_SIGNED_CERT')],
    ['ERR_TLS_CERT_ALTNAME_INVALID', nodeError('ERR_TLS_CERT_ALTNAME_INVALID')],
    ['a server with no TLS', new Error('The server does not support SSL connections')],
  ])('rejects at once, with no retry, on %s', async (_name, err) => {
    const h = harness([err, 'ok']);
    await expect(h.run()).rejects.toBe(err);
    expect(h.createClient).toHaveBeenCalledTimes(1);
    expect(h.sleep).not.toHaveBeenCalled();
    expect(h.clients[0]!.end).toHaveBeenCalled();
  });
});
