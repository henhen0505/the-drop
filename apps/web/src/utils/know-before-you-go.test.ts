import { describe, expect, it } from 'vitest';
import type { EventDetail, VenueDetail } from '@the-drop/types';
import { getGuide } from '../content/guides';
import { buildKnowBeforeYouGo } from './know-before-you-go';

const VENUE: VenueDetail = {
  id: 'v1',
  name: 'The Warehouse',
  slug: 'the-warehouse',
  city: 'Brooklyn',
  state: 'NY',
  address: null,
  latitude: null,
  longitude: null,
  capacity: null,
  typicalAgeRestriction: null,
};

function makeEvent(overrides: Partial<EventDetail> = {}): EventDetail {
  return {
    id: 'e1',
    title: 'Event',
    slug: 'event',
    description: null,
    imageUrl: null,
    startsAt: '2027-01-01T04:00:00.000Z',
    endsAt: null,
    timezone: 'America/Chicago',
    venue: null,
    artists: [],
    genres: [],
    ticketLinks: [],
    sources: [],
    status: 'PUBLISHED',
    ageRestriction: null,
    doorTime: null,
    reentryPolicy: null,
    bagPolicy: null,
    prohibitedItems: null,
    dressCode: null,
    minPriceCents: null,
    artistCount: 0,
    confidence: 'COMMUNITY',
    primarySource: 'COMMUNITY',
    lastVerifiedAt: null,
    userState: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('buildKnowBeforeYouGo', () => {
  it('returns all six rows in order when every field is present', () => {
    const result = buildKnowBeforeYouGo(
      makeEvent({
        ageRestriction: '21+',
        doorTime: '21:00:00',
        reentryPolicy: 'No re-entry',
        bagPolicy: 'Clear bags only',
        prohibitedItems: 'No outside drinks',
        dressCode: 'Comfortable shoes',
      }),
    );
    expect(result.hidden).toBe(false);
    expect(result.notListed).toEqual([]);
    expect(result.rows).toEqual([
      { key: 'age', label: 'Age', value: '21+' },
      { key: 'doors', label: 'Door time', value: '9:00 PM' },
      { key: 'reentry', label: 'Re-entry', value: 'No re-entry' },
      {
        key: 'bag',
        label: 'Bag policy',
        value: 'Clear bags only',
      },
      {
        key: 'prohibited',
        label: 'Prohibited items',
        value: 'No outside drinks',
      },
      {
        key: 'dress',
        label: 'Dress code',
        value: 'Comfortable shoes',
      },
    ]);
  });

  it('names all six fields as not listed when every field is null', () => {
    const result = buildKnowBeforeYouGo(makeEvent());
    expect(result.hidden).toBe(false);
    expect(result.rows).toEqual([]);
    expect(result.notListed).toEqual([
      'age',
      'door time',
      're-entry',
      'bag policy',
      'prohibited items',
      'dress code',
    ]);
  });

  it('collects only the null fields when partially filled', () => {
    const result = buildKnowBeforeYouGo(
      makeEvent({ bagPolicy: 'Clear bags only', reentryPolicy: null, dressCode: '   ' }),
    );
    expect(result.rows.map((row) => row.key)).toEqual(['bag']);
    expect(result.notListed).toEqual([
      'age',
      'door time',
      're-entry',
      'prohibited items',
      'dress code',
    ]);
  });

  it('falls back to the venue typical age, labeled as the venue policy', () => {
    const result = buildKnowBeforeYouGo(
      makeEvent({ venue: { ...VENUE, typicalAgeRestriction: '18+' } }),
    );
    expect(result.rows).toEqual([
      {
        key: 'age',
        label: 'Age',
        value: 'Not listed for this event. The Warehouse is usually 18+.',
      },
    ]);
    expect(result.notListed).not.toContain('age');
  });

  it('prefers the event age over the venue typical age', () => {
    const result = buildKnowBeforeYouGo(
      makeEvent({ ageRestriction: '21+', venue: { ...VENUE, typicalAgeRestriction: '18+' } }),
    );
    expect(result.rows[0]?.value).toBe('21+');
  });

  it('lists age as not listed when the venue has no typical age', () => {
    const result = buildKnowBeforeYouGo(makeEvent({ venue: VENUE }));
    expect(result.notListed).toContain('age');
  });

  it('lists age as not listed when there is no venue', () => {
    const result = buildKnowBeforeYouGo(makeEvent({ venue: null }));
    expect(result.notListed).toContain('age');
    expect(result.rows.find((row) => row.key === 'age')).toBeUndefined();
  });

  // The card drops a missing guide silently, so a renamed or deleted slug would only show as a lost link.
  it('links only guides that exist in the real registry', () => {
    for (const slug of buildKnowBeforeYouGo(makeEvent()).guideSlugs) {
      expect(getGuide(slug), slug).toBeDefined();
    }
  });

  it('lists the guide slugs for all six fields, deduplicated, in field order', () => {
    const empty = buildKnowBeforeYouGo(makeEvent());
    expect(empty.rows).toEqual([]);
    expect(empty.guideSlugs).toEqual([
      'age-and-id',
      'your-first-rave',
      'entry-and-security',
      'what-to-wear-and-bring',
    ]);
    expect(buildKnowBeforeYouGo(makeEvent({ bagPolicy: 'Clear bags only' })).guideSlugs).toEqual(
      empty.guideSlugs,
    );
  });

  it('is hidden when CANCELLED', () => {
    expect(buildKnowBeforeYouGo(makeEvent({ status: 'CANCELLED' })).hidden).toBe(true);
  });

  it.each(['POSTPONED', 'PUBLISHED', 'DRAFT'])('is shown when %s', (status) => {
    expect(buildKnowBeforeYouGo(makeEvent({ status })).hidden).toBe(false);
  });

  it('never truncates policy text', () => {
    const long = `No bags except clear bags under 12 in. ${'x'.repeat(2000)}`;
    const result = buildKnowBeforeYouGo(makeEvent({ bagPolicy: long }));
    expect(result.rows[0]?.value).toBe(long);
  });

  it('passes a malformed door time through unchanged', () => {
    const result = buildKnowBeforeYouGo(makeEvent({ doorTime: 'late' }));
    expect(result.rows[0]?.value).toBe('late');
  });
});
