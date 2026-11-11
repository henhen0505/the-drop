import { describe, expect, it } from 'vitest';
import { createPromoterApplicationSchema } from '../../../../src/modules/promoters/promoter-application.validation';
import {
  listPromoterApplicationsSchema,
  reviewPromoterApplicationSchema,
} from '../../../../src/modules/admin/promoter-application-review.validation';

const parse = (body: unknown) => createPromoterApplicationSchema.body.safeParse(body);

describe('createPromoterApplicationSchema', () => {
  it('accepts a website, a social link, or both', () => {
    expect(
      parse({ organizationName: 'Warehouse Nights', websiteUrl: 'https://w.example' }).success,
    ).toBe(true);
    expect(
      parse({ organizationName: 'Warehouse Nights', socialUrl: 'https://ig.example/w' }).success,
    ).toBe(true);
    expect(
      parse({
        organizationName: 'Warehouse Nights',
        websiteUrl: 'https://w.example',
        socialUrl: 'http://ig.example/w',
        message: 'We run monthly parties',
      }).success,
    ).toBe(true);
  });

  it('rejects a body with neither link, reporting the error on websiteUrl', () => {
    const result = parse({ organizationName: 'Warehouse Nights', message: 'hi' });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(['websiteUrl']);
  });

  it.each(['javascript:alert(1)', 'data:text/html,<script>', 'ftp://x.example', 'not a url'])(
    'rejects %s as a link',
    (url) => {
      expect(parse({ organizationName: 'X', websiteUrl: url }).success).toBe(false);
      expect(parse({ organizationName: 'X', socialUrl: url }).success).toBe(false);
    },
  );

  it('rejects a bad link even when the other link is fine', () => {
    expect(
      parse({ organizationName: 'X', websiteUrl: 'https://ok.example', socialUrl: 'javascript:x' })
        .success,
    ).toBe(false);
  });

  it('trims the organization name and rejects blank or over-long ones', () => {
    const ok = parse({ organizationName: '  Warehouse  ', websiteUrl: 'https://w.example' });
    expect(ok.data?.organizationName).toBe('Warehouse');
    expect(parse({ organizationName: '   ', websiteUrl: 'https://w.example' }).success).toBe(false);
    expect(
      parse({ organizationName: 'a'.repeat(201), websiteUrl: 'https://w.example' }).success,
    ).toBe(false);
  });

  it('caps the message at 2000 characters', () => {
    const base = { organizationName: 'X', websiteUrl: 'https://w.example' };
    expect(parse({ ...base, message: 'a'.repeat(2000) }).success).toBe(true);
    expect(parse({ ...base, message: 'a'.repeat(2001) }).success).toBe(false);
  });
});

describe('listPromoterApplicationsSchema', () => {
  it('defaults the status to PENDING and rejects unknown statuses', () => {
    expect(listPromoterApplicationsSchema.query.parse({}).status).toBe('PENDING');
    expect(listPromoterApplicationsSchema.query.safeParse({ status: 'MERGED' }).success).toBe(
      false,
    );
  });

  it('bounds the limit', () => {
    expect(listPromoterApplicationsSchema.query.safeParse({ limit: '0' }).success).toBe(false);
    expect(listPromoterApplicationsSchema.query.safeParse({ limit: '101' }).success).toBe(false);
    expect(listPromoterApplicationsSchema.query.parse({ limit: '20' }).limit).toBe(20);
  });
});

describe('reviewPromoterApplicationSchema', () => {
  const body = reviewPromoterApplicationSchema.body;

  it('accepts APPROVED and REJECTED only', () => {
    expect(body.safeParse({ status: 'APPROVED' }).success).toBe(true);
    expect(body.safeParse({ status: 'REJECTED', reviewNotes: 'Not enough detail' }).success).toBe(
      true,
    );
    expect(body.safeParse({ status: 'PENDING' }).success).toBe(false);
    expect(body.safeParse({ status: 'MERGED' }).success).toBe(false);
  });

  it('trims and caps the review notes at 2000 characters', () => {
    expect(body.parse({ status: 'APPROVED', reviewNotes: '  ok  ' }).reviewNotes).toBe('ok');
    expect(body.safeParse({ status: 'APPROVED', reviewNotes: 'a'.repeat(2001) }).success).toBe(
      false,
    );
  });

  it('requires a uuid id', () => {
    expect(reviewPromoterApplicationSchema.params.safeParse({ id: 'nope' }).success).toBe(false);
  });
});
