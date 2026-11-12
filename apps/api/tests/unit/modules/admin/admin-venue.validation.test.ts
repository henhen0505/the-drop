import { describe, expect, it } from 'vitest';
import {
  createAdminVenueSchema,
  listAdminVenuesSchema,
  updateAdminVenueSchema,
} from '../../../../src/modules/admin/admin-venue.validation';

const TOKEN = '2026-11-10T12:00:00.123456Z';

const create = (body: unknown) => createAdminVenueSchema.body.safeParse(body);
const update = (body: unknown) => updateAdminVenueSchema.body.safeParse(body);
const base = { name: 'Brooklyn Mirage', city: 'Brooklyn' };

describe('createAdminVenueSchema', () => {
  it('accepts a name and city, trimmed', () => {
    const parsed = create({ name: '  Brooklyn Mirage ', city: ' Brooklyn ' });
    expect(parsed.success && parsed.data).toEqual({ name: 'Brooklyn Mirage', city: 'Brooklyn' });
  });

  it('requires a name of 1 to 200 characters and a city of 1 to 100', () => {
    expect(create({ city: 'Brooklyn' }).success).toBe(false);
    expect(create({ name: 'x' }).success).toBe(false);
    expect(create({ name: '  ', city: 'Brooklyn' }).success).toBe(false);
    expect(create({ name: 'x'.repeat(201), city: 'Brooklyn' }).success).toBe(false);
    expect(create({ name: 'x'.repeat(200), city: 'y'.repeat(100) }).success).toBe(true);
    expect(create({ name: 'x', city: 'y'.repeat(101) }).success).toBe(false);
  });

  it('keeps the casing of the city', () => {
    const parsed = create({ ...base, city: 'BROOKLYN' });
    expect(parsed.success && parsed.data.city).toBe('BROOKLYN');
  });

  it.each(['ticketmasterId', 'seatgeekId'])('rejects %s instead of dropping it', (field) => {
    expect(create({ ...base, [field]: 'KovZpZA' }).success).toBe(false);
    expect(update({ expectedUpdatedAt: TOKEN, address: 'x', [field]: 'KovZpZA' }).success).toBe(
      false,
    );
  });

  it('rejects any other unknown key', () => {
    expect(create({ ...base, adminId: 'someone' }).success).toBe(false);
    expect(create({ ...base, sourceUrl: 'https://example.com' }).success).toBe(false);
  });

  it('uppercases a two-letter state and rejects anything else', () => {
    const parsed = create({ ...base, state: 'ny' });
    expect(parsed.success && parsed.data.state).toBe('NY');
    expect(create({ ...base, state: 'NYC' }).success).toBe(false);
    expect(create({ ...base, state: 'N1' }).success).toBe(false);
  });

  it('takes a two-letter upper-case country', () => {
    expect(create({ ...base, country: 'CA' }).success).toBe(true);
    expect(create({ ...base, country: 'ca' }).success).toBe(false);
    expect(create({ ...base, country: 'USA' }).success).toBe(false);
  });

  it('rejects a UUID-shaped slug and a malformed one', () => {
    expect(create({ ...base, slug: '123e4567-e89b-12d3-a456-426614174000' }).success).toBe(false);
    expect(create({ ...base, slug: 'Not A Slug' }).success).toBe(false);
    expect(create({ ...base, slug: 'brooklyn-mirage' }).success).toBe(true);
  });

  it('checks coordinate ranges', () => {
    expect(create({ ...base, latitude: 90, longitude: 180 }).success).toBe(true);
    expect(create({ ...base, latitude: -90, longitude: -180 }).success).toBe(true);
    expect(create({ ...base, latitude: 90.1, longitude: 0 }).success).toBe(false);
    expect(create({ ...base, latitude: 0, longitude: -180.1 }).success).toBe(false);
  });

  it('needs latitude and longitude together', () => {
    expect(create({ ...base, latitude: 40.7 }).success).toBe(false);
    expect(create({ ...base, longitude: -73.9 }).success).toBe(false);
    expect(create({ ...base, latitude: 40.7, longitude: -73.9 }).success).toBe(true);
    expect(create(base).success).toBe(true);
  });

  it('accepts IANA zones and rejects offsets, lower-case names and nonsense', () => {
    expect(create({ ...base, timezone: 'America/New_York' }).success).toBe(true);
    expect(create({ ...base, timezone: 'UTC' }).success).toBe(true);
    for (const timezone of ['+05:00', 'america/new_york', 'Mars/Olympus', 'EST5EDT now']) {
      expect(create({ ...base, timezone }).success).toBe(false);
    }
  });

  it('bounds capacity to an integer from 1 to 1,000,000', () => {
    expect(create({ ...base, capacity: 1 }).success).toBe(true);
    expect(create({ ...base, capacity: 1_000_000 }).success).toBe(true);
    for (const capacity of [0, -5, 1.5, 1_000_001]) {
      expect(create({ ...base, capacity }).success).toBe(false);
    }
  });

  it('bounds the free-text fields', () => {
    expect(create({ ...base, address: 'x'.repeat(500) }).success).toBe(true);
    expect(create({ ...base, address: 'x'.repeat(501) }).success).toBe(false);
    expect(create({ ...base, postalCode: 'x'.repeat(21) }).success).toBe(false);
    expect(create({ ...base, venueType: 'x'.repeat(51) }).success).toBe(false);
    expect(create({ ...base, typicalAgeRestriction: 'x'.repeat(21) }).success).toBe(false);
    expect(create({ ...base, typicalBagPolicy: 'x'.repeat(2001) }).success).toBe(false);
  });

  it('rejects an empty optional string and null on create', () => {
    expect(create({ ...base, address: '' }).success).toBe(false);
    expect(create({ ...base, address: null }).success).toBe(false);
  });

  it('only allows http(s) for imageUrl', () => {
    expect(create({ ...base, imageUrl: 'https://example.com/x.jpg' }).success).toBe(true);
    expect(create({ ...base, imageUrl: 'javascript:alert(1)' }).success).toBe(false);
    expect(create({ ...base, imageUrl: 'data:text/html,hi' }).success).toBe(false);
  });
});

describe('updateAdminVenueSchema', () => {
  it('requires expectedUpdatedAt and at least one other field', () => {
    expect(update({ address: 'x' }).success).toBe(false);
    expect(update({ expectedUpdatedAt: TOKEN }).success).toBe(false);
    expect(update({ expectedUpdatedAt: TOKEN, address: 'x' }).success).toBe(true);
  });

  it('keeps the timestamp as text so its microseconds survive', () => {
    const parsed = update({ expectedUpdatedAt: TOKEN, address: 'x' });
    expect(parsed.success && parsed.data.expectedUpdatedAt).toBe(TOKEN);
  });

  it.each([
    '0000-01-01T00:00:00Z',
    '2026-11-10T12:00:00+99:99',
    '2026-11-10T12:00:00+14:01',
    '2026-11-10T12:00:00.1234567Z',
    'yesterday',
    '2026-11-10',
  ])('rejects the timestamp %s', (token) => {
    expect(update({ expectedUpdatedAt: token, address: 'x' }).success).toBe(false);
  });

  it.each(['0001-01-01T00:00:00Z', '9999-12-31T23:59:59Z', '2026-11-10T12:00:00.123Z'])(
    'accepts the timestamp %s',
    (token) => {
      expect(update({ expectedUpdatedAt: token, address: 'x' }).success).toBe(true);
    },
  );

  it('accepts null to clear an optional field, but not for name, city, slug or country', () => {
    const clear = {
      expectedUpdatedAt: TOKEN,
      address: null,
      state: null,
      postalCode: null,
      timezone: null,
      capacity: null,
      venueType: null,
      imageUrl: null,
      typicalAgeRestriction: null,
      typicalBagPolicy: null,
    };
    expect(update(clear).success).toBe(true);
    for (const field of ['name', 'city', 'slug', 'country']) {
      expect(update({ expectedUpdatedAt: TOKEN, [field]: null }).success).toBe(false);
    }
  });

  it('rejects an empty string for a clearable field: blanking is sent as null', () => {
    expect(update({ expectedUpdatedAt: TOKEN, address: '' }).success).toBe(false);
  });

  it('accepts one coordinate alone (the service checks it against the stored pair)', () => {
    expect(update({ expectedUpdatedAt: TOKEN, latitude: 40.7 }).success).toBe(true);
    expect(update({ expectedUpdatedAt: TOKEN, longitude: -73.9 }).success).toBe(true);
  });

  it('rejects one coordinate null and the other set, and accepts both null or both set', () => {
    expect(update({ expectedUpdatedAt: TOKEN, latitude: null, longitude: -73.9 }).success).toBe(
      false,
    );
    expect(update({ expectedUpdatedAt: TOKEN, latitude: 40.7, longitude: null }).success).toBe(
      false,
    );
    expect(update({ expectedUpdatedAt: TOKEN, latitude: null, longitude: null }).success).toBe(
      true,
    );
    expect(update({ expectedUpdatedAt: TOKEN, latitude: 40.7, longitude: -73.9 }).success).toBe(
      true,
    );
  });

  it('accepts confirmDuplicate as a boolean only', () => {
    expect(
      update({ expectedUpdatedAt: TOKEN, city: 'Queens', confirmDuplicate: true }).success,
    ).toBe(true);
    expect(
      update({ expectedUpdatedAt: TOKEN, city: 'Queens', confirmDuplicate: 'yes' }).success,
    ).toBe(false);
  });
});

describe('listAdminVenuesSchema', () => {
  const list = (query: unknown) => listAdminVenuesSchema.query.safeParse(query);

  it('accepts the missing filter values only', () => {
    expect(list({ missing: 'coordinates' }).success).toBe(true);
    expect(list({ missing: 'timezone' }).success).toBe(true);
    expect(list({ missing: 'address' }).success).toBe(false);
  });

  it('uppercases state and bounds the limit', () => {
    const parsed = list({ state: 'ny', limit: '5' });
    expect(parsed.success && parsed.data).toMatchObject({ state: 'NY', limit: 5 });
    expect(list({ limit: '0' }).success).toBe(false);
    expect(list({ limit: '101' }).success).toBe(false);
    expect(list({ q: '   ' }).success).toBe(false);
  });
});
