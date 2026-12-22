import { format } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// server.ts loads everything through dynamic imports, in an order that matters: the migrator must
// finish before the app is created or listens. Every module it loads is replaced here, and the
// calls are written to one list so the order can be asserted.
const calls: string[] = [];
const state = vi.hoisted(() => ({
  deployed: true,
  migrate: vi.fn(),
  listen: vi.fn(),
  loadSecrets: vi.fn(),
}));

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const connection = { connectionString: 'postgresql://fixture' };

vi.mock('../../src/config/index', () => ({
  config: {
    get deployed() {
      return state.deployed;
    },
    port: 3000,
    env: 'test',
    loginThrottle: { ephemeral: false },
  },
}));
vi.mock('../../src/utils/logger', () => ({ logger }));
vi.mock('../../src/db/client', () => ({ pgConnectionConfig: connection }));
vi.mock('../../src/config/secrets', () => ({ loadSecretsFromSsm: state.loadSecrets }));
vi.mock('../../src/db/migrate', () => ({ runMigrations: state.migrate }));
vi.mock('../../src/app', () => {
  calls.push('app module loaded');
  return {
    createApp: () => {
      calls.push('createApp');
      return { listen: state.listen };
    },
  };
});

let exit: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  calls.length = 0;
  vi.resetModules();
  delete process.env.SSM_PARAM_PREFIX;
  delete process.env.SQS_QUEUE_URL;
  state.deployed = true;
  state.migrate.mockReset();
  state.loadSecrets.mockReset();
  state.listen.mockReset().mockImplementation((_port: number, cb?: () => void) => {
    calls.push('listen');
    cb?.();
  });
  exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const boot = () => import('../../src/server');

describe('server boot', () => {
  it('finishes the migrations before the app is created or listens', async () => {
    let finish!: () => void;
    state.migrate.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          calls.push('migrate started');
          finish = () => {
            calls.push('migrate finished');
            resolve();
          };
        }),
    );
    await boot();
    await vi.waitFor(() => expect(state.migrate).toHaveBeenCalled());
    // Give a wrongly un-awaited call the chance to run ahead.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toEqual(['migrate started']);
    finish();
    await vi.waitFor(() => expect(calls).toContain('listen'));
    expect(calls).toEqual([
      'migrate started',
      'migrate finished',
      'app module loaded',
      'createApp',
      'listen',
    ]);
    expect(exit).not.toHaveBeenCalled();
  });

  it('runs the migrator with the shared connection config and the logger', async () => {
    state.migrate.mockResolvedValue({ applied: 0, total: 1, genresInserted: 0 });
    await boot();
    await vi.waitFor(() => expect(calls).toContain('listen'));
    expect(state.migrate).toHaveBeenCalledTimes(1);
    expect(state.migrate).toHaveBeenCalledWith({ connection, log: logger });
  });

  it('exits 1 and never creates the app or listens when the migrator rejects', async () => {
    state.migrate.mockRejectedValue(new Error('migration failed fixture'));
    await boot();
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(state.listen).not.toHaveBeenCalled();
    expect(calls).not.toContain('createApp');
    expect(calls).not.toContain('app module loaded');
  });

  it('skips the migrator when not deployed (development and test)', async () => {
    state.deployed = false;
    state.migrate.mockRejectedValue(new Error('must not run'));
    await boot();
    await vi.waitFor(() => expect(calls).toContain('listen'));
    expect(state.migrate).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  describe('fatal startup line', () => {
    const EMAIL = 'alice.probe@example.com';
    const HASH = '$argon2id$v=19$m=65536,t=3,p=4$PROBESALT$PROBEHASH';
    const DETAIL = `Failing row contains (7, ${EMAIL}, ${HASH}, null).`;

    // Everything the process would print for the fatal line, as Node formats it.
    const printed = (): string =>
      vi
        .mocked(console.error)
        .mock.calls.map((args) => format(...args))
        .join('\n');

    // The shape drizzle gives a failed migration: a wrapper whose message echoes the statement and
    // parameters, and a pg DatabaseError on .cause with the row in detail, where and message.
    function rowBearingError(): Error {
      const pgError = Object.assign(
        new Error(`invalid input syntax for type integer: "${EMAIL}" ${HASH}`),
        {
          code: '22P02',
          detail: DETAIL,
          where: `COPY users, line 1: "${EMAIL}"`,
          severity: 'ERROR',
        },
      );
      class DrizzleQueryError extends Error {}
      return new DrizzleQueryError(`Failed query: UPDATE users SET email = $1 params: ${EMAIL}`, {
        cause: pgError,
      });
    }

    function expectClean(): void {
      const out = printed();
      expect(out).toContain('Fatal startup error:');
      for (const secret of [EMAIL, HASH, 'PROBEHASH', 'Failing row', 'detail', 'where']) {
        expect(out).not.toContain(secret);
      }
    }

    it('prints only the error type and SQLSTATE when the migrator fails on a row', async () => {
      state.migrate.mockRejectedValue(rowBearingError());
      await boot();
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
      expectClean();
      expect(printed()).toContain("type: 'DrizzleQueryError'");
      expect(printed()).toContain("code: '22P02'");
    });

    it('prints no message or detail when the SSM load or config fails', async () => {
      process.env.SSM_PARAM_PREFIX = '/the-drop/test';
      state.loadSecrets.mockRejectedValue(
        Object.assign(new Error(`bad value ${EMAIL} ${HASH}`), {
          name: 'ParameterNotFound',
          detail: DETAIL,
        }),
      );
      await boot();
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
      expectClean();
      expect(printed()).toContain("type: 'Error'");
      expect(state.migrate).not.toHaveBeenCalled();
    });

    it('prints the failing variable names of a ConfigError, never its message', async () => {
      class ConfigError extends Error {
        paths = ['DATABASE_URL', 'FRONTEND_URL'];
      }
      state.migrate.mockRejectedValue(new ConfigError(`bad value ${EMAIL} ${HASH}`));
      await boot();
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
      expectClean();
      expect(printed()).toContain("type: 'ConfigError'");
      expect(printed()).toContain("paths: [ 'DATABASE_URL', 'FRONTEND_URL' ]");
    });

    it('prints a Node error code from the cause chain, and survives a non-Error rejection', async () => {
      state.migrate.mockRejectedValueOnce(
        new Error('wrapper', { cause: Object.assign(new Error(HASH), { code: 'ECONNREFUSED' }) }),
      );
      await boot();
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
      expect(printed()).toContain("code: 'ECONNREFUSED'");
      expect(printed()).not.toContain('PROBEHASH');

      vi.mocked(console.error).mockClear();
      exit.mockClear();
      vi.resetModules();
      state.migrate.mockRejectedValueOnce(`raw string ${EMAIL}`);
      await boot();
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
      expect(printed()).not.toContain(EMAIL);
    });
  });
});
