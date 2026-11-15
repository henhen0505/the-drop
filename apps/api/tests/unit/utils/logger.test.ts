import { describe, expect, it } from 'vitest';
import pino from 'pino';
import { DrizzleQueryError } from 'drizzle-orm';
import { errSerializer } from '../../../src/utils/logger';

const SECRET = 'SECRET_VALUE_xyz789';
const SQL = 'select "id" from "refresh_tokens" where "token_hash" = $1';

function drizzleErr(params: unknown[] = [SECRET], cause: Error = new Error('boom')) {
  return new DrizzleQueryError(SQL, params, cause);
}

function out(err: unknown): string {
  return JSON.stringify(errSerializer(pino.stdSerializers.err(err as Error)));
}

describe('errSerializer', () => {
  it('scrubs a DrizzleQueryError wrapped in an AggregateError', () => {
    const agg = new AggregateError([drizzleErr()], 'several failures');
    const text = out(agg);
    expect(text).not.toContain(SECRET);
    expect(text).toContain('token_hash');
  });

  it('scrubs a DrizzleQueryError held on a non-cause property', () => {
    const wrapper = Object.assign(new Error('wrapper'), { original: drizzleErr() });
    expect(out(wrapper)).not.toContain(SECRET);
  });

  it('scrubs a DrizzleQueryError seven causes deep', () => {
    let err: Error = drizzleErr();
    for (let i = 0; i < 6; i += 1) err = new Error(`level ${i}`, { cause: err });
    expect(out(err)).not.toContain(SECRET);
  });

  it('scrubs non-array params', () => {
    const err = drizzleErr();
    (err as unknown as { params: unknown }).params = SECRET;
    expect(out(err)).not.toContain(SECRET);
  });

  it('drops pg detail, where and internalQuery but keeps code and constraint', () => {
    const pgErr = Object.assign(new Error('duplicate key value violates unique constraint'), {
      code: '23505',
      constraint: 'users_email_unique',
      detail: `Key (email)=(${SECRET}) already exists.`,
      where: `PL/pgSQL ${SECRET}`,
      internalQuery: `select ${SECRET}`,
    });
    const text = out(pgErr);
    expect(text).not.toContain(SECRET);
    expect(text).toContain('23505');
    expect(text).toContain('users_email_unique');
  });

  it('drops body, and message and stack, from an error carrying a request body', () => {
    const bodyErr = Object.assign(new SyntaxError(`Unexpected token '${SECRET}' in JSON`), {
      status: 400,
      type: 'entity.parse.failed',
      body: `{"password":"${SECRET}",}`,
    });
    const text = out(bodyErr);
    expect(text).not.toContain(SECRET);
    expect(text).toContain('SyntaxError');
    expect(text).toContain('400');
  });

  it('accepts an already-serialized error and keeps its type', () => {
    const serialized = errSerializer(pino.stdSerializers.err(new TypeError('x'))) as {
      type: string;
    };
    expect(serialized.type).toBe('TypeError');
  });

  it('does not mutate the raw error', () => {
    const err = drizzleErr();
    out(err);
    expect(err.params).toEqual([SECRET]);
    expect(err.message).toContain(SECRET);
  });

  it('drops the quoted body from an error that wraps a body-carrying cause', () => {
    const bodyErr = Object.assign(
      new SyntaxError(`Unexpected token, ${SECRET} is not valid JSON`),
      {
        status: 400,
        body: `${SECRET}`,
      },
    );
    const wrapped = new Error('wrapped', { cause: bodyErr });
    const text = out(wrapped);
    expect(text).not.toContain(SECRET);
    expect(text).toContain('"type":"Error"');
  });
});
