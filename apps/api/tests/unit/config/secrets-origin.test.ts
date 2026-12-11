import { afterEach, describe, expect, it, vi } from 'vitest';

const send = vi.hoisted(() => vi.fn());

vi.mock('@aws-sdk/client-ssm', () => ({
  SSMClient: vi.fn(() => ({ send })),
  GetParametersByPathCommand: vi.fn((input: unknown) => input),
}));

import { loadSecretsFromSsm } from '../../../src/config/secrets';

const saved = process.env.ORIGIN_SECRET;

afterEach(() => {
  if (saved === undefined) delete process.env.ORIGIN_SECRET;
  else process.env.ORIGIN_SECRET = saved;
});

describe('loadSecretsFromSsm', () => {
  it('maps the String parameter origin-secret to ORIGIN_SECRET', async () => {
    send.mockResolvedValue({
      Parameters: [
        { Name: '/the-drop/prod/origin-secret', Type: 'String', Value: 'fixture-origin-value' },
      ],
    });
    await loadSecretsFromSsm('/the-drop/prod');
    expect(process.env.ORIGIN_SECRET).toBe('fixture-origin-value');
  });
});
