import { describe, expect, it } from 'vitest';
import pino from 'pino';
import { loggerOptions, SAFE_REQUEST_HEADERS } from '../../../src/utils/logger';

const SECRET = 'SECRET_ORIGIN_VALUE_abc123';

// The redact deny-list on its own, without the allow-list serializers in front of it.
function redacted(obj: object): string {
  let out = '';
  const stream = {
    write(line: string): void {
      out += line;
    },
  };
  pino({ redact: loggerOptions.redact }, stream).info(obj, 'line');
  return out;
}

describe('X-Origin-Verify in the logger', () => {
  it('is not an allow-listed request header', () => {
    expect(SAFE_REQUEST_HEADERS.map((h) => h.toLowerCase())).not.toContain('x-origin-verify');
  });

  for (const name of ['x-origin-verify', 'X-Origin-Verify']) {
    it(`is redacted as ${name}, wherever the headers sit`, () => {
      const headers = { [name]: SECRET };
      for (const obj of [
        { req: { headers } },
        { res: { headers } },
        { headers },
        { a: { headers } },
      ]) {
        expect(redacted(obj)).not.toContain(SECRET);
      }
    });
  }
});
