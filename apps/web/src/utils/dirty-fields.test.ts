import { describe, expect, it } from 'vitest';
import { conflictingFields, diffAgainstBaseline, valuesEqual } from './dirty-fields';

const baseline = {
  title: 'Knock2',
  description: null as string | null,
  venueId: 'v1' as string | null,
  artistIds: ['a1', 'a2'] as string[],
  genreIds: ['g1', 'g2'] as string[],
};

type Key = keyof typeof baseline;
const options = { setFields: ['genreIds'] as Key[] };

describe('valuesEqual', () => {
  it('compares scalars strictly, so null differs from an empty string', () => {
    expect(valuesEqual('a', 'a')).toBe(true);
    expect(valuesEqual(null, null)).toBe(true);
    expect(valuesEqual(null, '')).toBe(false);
    expect(valuesEqual('1', 1)).toBe(false);
  });

  it('compares arrays in order by default', () => {
    expect(valuesEqual(['a', 'b'], ['a', 'b'])).toBe(true);
    expect(valuesEqual(['a', 'b'], ['b', 'a'])).toBe(false);
    expect(valuesEqual(['a'], ['a', 'b'])).toBe(false);
  });

  it('compares arrays as sets on request', () => {
    expect(valuesEqual(['a', 'b'], ['b', 'a'], 'set')).toBe(true);
    expect(valuesEqual(['a', 'b'], ['a', 'c'], 'set')).toBe(false);
    expect(valuesEqual(['a'], ['a', 'b'], 'set')).toBe(false);
    expect(valuesEqual([], [], 'set')).toBe(true);
  });
});

describe('diffAgainstBaseline', () => {
  it('is empty when nothing changed', () => {
    expect(diffAgainstBaseline(baseline, { ...baseline }, options)).toEqual({});
  });

  it('returns only the changed fields, with their current values', () => {
    const diff = diffAgainstBaseline(baseline, { ...baseline, title: 'Knock2 Live' }, options);

    expect(diff).toEqual({ title: 'Knock2 Live' });
  });

  it('reports a cleared field as null, not as missing', () => {
    const withText = { ...baseline, description: 'Bass all night.' };

    const diff = diffAgainstBaseline(withText, { ...withText, description: null }, options);

    expect(diff).toEqual({ description: null });
    expect(Object.prototype.hasOwnProperty.call(diff, 'description')).toBe(true);
  });

  it('does not report null -> null (a blank field that was already empty)', () => {
    expect(diffAgainstBaseline(baseline, { ...baseline, description: null }, options)).toEqual({});
  });

  it('treats an artist reorder as dirty (billing order)', () => {
    const diff = diffAgainstBaseline(baseline, { ...baseline, artistIds: ['a2', 'a1'] }, options);

    expect(diff).toEqual({ artistIds: ['a2', 'a1'] });
  });

  it('treats a genre reorder as clean but a genre change as dirty', () => {
    expect(diffAgainstBaseline(baseline, { ...baseline, genreIds: ['g2', 'g1'] }, options)).toEqual(
      {},
    );
    expect(diffAgainstBaseline(baseline, { ...baseline, genreIds: ['g1'] }, options)).toEqual({
      genreIds: ['g1'],
    });
  });

  it('an emptied artist list is dirty and is sent as an empty array', () => {
    expect(diffAgainstBaseline(baseline, { ...baseline, artistIds: [] }, options)).toEqual({
      artistIds: [],
    });
  });

  it('skips keys that are undefined in the current values', () => {
    expect(diffAgainstBaseline(baseline, { title: undefined }, options)).toEqual({});
  });
});

describe('conflictingFields', () => {
  const edits = { title: 'My title', venueId: 'v9' as string | null };

  it('flags an edit whose field the server also changed to something else', () => {
    const fresh = { ...baseline, title: 'Server title' };

    expect(conflictingFields(edits, baseline, fresh, options)).toEqual(['title']);
  });

  it('does not flag edits the server did not touch', () => {
    const fresh = { ...baseline, description: 'Synced text' };

    expect(conflictingFields(edits, baseline, fresh, options)).toEqual([]);
  });

  it('does not flag a field the server changed to the admin value', () => {
    const fresh = { ...baseline, title: 'My title' };

    expect(conflictingFields(edits, baseline, fresh, options)).toEqual([]);
  });

  it('honors set comparison for set fields', () => {
    const fresh = { ...baseline, genreIds: ['g2', 'g1'] };

    expect(conflictingFields({ genreIds: ['g1'] }, baseline, fresh, options)).toEqual([]);
  });
});
