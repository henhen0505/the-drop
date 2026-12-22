import { createHash, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// The bundle db/client.ts trusts for RDS when deployed. Replacing it means updating this hash too.
const BUNDLE = join(__dirname, '../../../certs/rds-global-bundle.pem');
const BUNDLE_SHA256 = '90a6f1a7978a1b1b096dca6c57511ca48d3b8cf052f8e704baf358f34ea2f21b';
const TWELVE_MONTHS_MS = 365 * 24 * 60 * 60 * 1000;

const pem = readFileSync(BUNDLE, 'utf8');
const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];

describe('RDS CA bundle', () => {
  it('is the pinned file', () => {
    expect(createHash('sha256').update(readFileSync(BUNDLE)).digest('hex')).toBe(BUNDLE_SHA256);
  });

  it('holds certificates, and nothing but certificates', () => {
    expect(blocks.length).toBeGreaterThan(50);
    expect(pem).not.toMatch(/PRIVATE KEY/);
  });

  it('has only certificates that parse', () => {
    for (const block of blocks) {
      expect(() => new X509Certificate(block)).not.toThrow();
    }
  });

  it('has no certificate that expires within 12 months', () => {
    const limit = Date.now() + TWELVE_MONTHS_MS;
    const soon = blocks
      .map((block) => new X509Certificate(block))
      .filter((cert) => new Date(cert.validTo).getTime() < limit)
      .map((cert) => `${cert.subject.replace(/\n/g, ',')} expires ${cert.validTo}`);
    expect(soon).toEqual([]);
  });
});
