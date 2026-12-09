import { describe, expect, it } from 'vitest';
import { GUIDES, findStaleSafetyGuides, getGuide, guidesByCategory, validateGuides } from './index';
import { GUIDE_TITLES } from './titles';
import type { Guide } from './types';

const NOW = new Date('2026-12-07T12:00:00Z');

function makeGuide(overrides: Partial<Guide> = {}): Guide {
  return {
    slug: 'your-first-rave',
    title: 'Title',
    summary: 'Summary',
    category: 'before',
    sensitivity: 'general',
    lastReviewed: '2026-11-01',
    sections: [{ heading: 'Heading', blocks: [{ kind: 'paragraph', text: 'Text' }] }],
    sources: [],
    ...overrides,
  };
}

function makeSafetyGuide(overrides: Partial<Guide> = {}): Guide {
  return makeGuide({
    slug: 'protect-your-hearing',
    sensitivity: 'safety',
    sources: [{ label: 'Source', url: 'https://www.cdc.gov/example' }],
    ...overrides,
  });
}

describe('real guide registry', () => {
  it('passes every registry rule', () => {
    expect(validateGuides(GUIDES)).toEqual([]);
  });

  it('warns (without failing) about safety guides reviewed more than 12 months ago', () => {
    for (const guide of findStaleSafetyGuides(GUIDES)) {
      console.warn(
        `Safety guide "${guide.slug}" was last reviewed ${guide.lastReviewed} (over 12 months ago). Re-review it and bump lastReviewed.`,
      );
    }
  });

  it('exposes lookups consistent with the registry', () => {
    expect(getGuide('does-not-exist')).toBeUndefined();
    expect(guidesByCategory().flatMap((group) => group.guides)).toHaveLength(GUIDES.length);
  });

  it('has a title index for the event card that matches the registry, in order', () => {
    expect(Object.entries(GUIDE_TITLES)).toEqual(GUIDES.map((guide) => [guide.slug, guide.title]));
  });
});

describe('validateGuides', () => {
  it('accepts an empty registry', () => {
    expect(validateGuides([], NOW)).toEqual([]);
  });

  it('accepts a well-formed registry', () => {
    const guides = [
      makeGuide({ related: ['protect-your-hearing'] }),
      makeSafetyGuide({ related: ['your-first-rave'] }),
    ];
    expect(validateGuides(guides, NOW)).toEqual([]);
  });

  it('rejects a duplicate slug', () => {
    const errors = validateGuides([makeGuide(), makeGuide()], NOW);
    expect(errors).toContainEqual(expect.stringContaining('duplicate slug'));
  });

  it.each(['Not Kebab', 'under_score', 'UPPER', '-leading', 'trailing-', 'double--dash', ''])(
    'rejects the non-kebab slug %j',
    (slug) => {
      const errors = validateGuides([makeGuide({ slug })], NOW);
      expect(errors.length).toBeGreaterThan(0);
    },
  );

  it.each(['title', 'summary'] as const)('rejects an empty %s', (field) => {
    const errors = validateGuides([makeGuide({ [field]: '   ' })], NOW);
    expect(errors).toContainEqual(expect.stringContaining(field));
  });

  it('rejects an empty section heading and empty block text', () => {
    const guide = makeGuide({
      sections: [
        { heading: '', blocks: [{ kind: 'paragraph', text: 'Text' }] },
        { heading: 'Ok', blocks: [{ kind: 'paragraph', text: '' }] },
        { heading: 'Ok', blocks: [{ kind: 'list', items: ['a', ''] }] },
        { heading: 'Ok', blocks: [{ kind: 'callout', tone: 'info', text: '' }] },
      ],
    });
    expect(validateGuides([guide], NOW)).toHaveLength(4);
  });

  it('rejects a section with no blocks', () => {
    const errors = validateGuides(
      [makeGuide({ sections: [{ heading: 'Empty', blocks: [] }] })],
      NOW,
    );
    expect(errors).toContainEqual(expect.stringContaining('no blocks'));
  });

  it('rejects a guide with no sections', () => {
    const errors = validateGuides([makeGuide({ sections: [] })], NOW);
    expect(errors).toContainEqual(expect.stringContaining('no sections'));
  });

  it.each(['2026-13-01', '2026-02-30', 'yesterday', '2026-1-5', ''])(
    'rejects the invalid lastReviewed %j',
    (lastReviewed) => {
      const errors = validateGuides([makeGuide({ lastReviewed })], NOW);
      expect(errors).toContainEqual(expect.stringContaining('lastReviewed'));
    },
  );

  it('rejects a future lastReviewed but accepts today', () => {
    expect(validateGuides([makeGuide({ lastReviewed: '2026-12-08' })], NOW)).toContainEqual(
      expect.stringContaining('future'),
    );
    expect(validateGuides([makeGuide({ lastReviewed: '2026-12-07' })], NOW)).toEqual([]);
  });

  it('rejects a safety guide with no sources', () => {
    const errors = validateGuides([makeSafetyGuide({ sources: [] })], NOW);
    expect(errors).toContainEqual(expect.stringContaining('https'));
  });

  it('rejects a safety guide whose only sources are not https', () => {
    const guide = makeSafetyGuide({
      sources: [
        { label: 'Plain http', url: 'http://example.com' },
        { label: 'Not a url', url: 'example.com' },
      ],
    });
    expect(validateGuides([guide], NOW)).toContainEqual(expect.stringContaining('https'));
  });

  it('does not require sources on a general guide', () => {
    expect(validateGuides([makeGuide({ sources: [] })], NOW)).toEqual([]);
  });

  it.each(['nightlife', 'toString'])('rejects the unknown category %j', (category) => {
    const errors = validateGuides([makeGuide({ category: category as Guide['category'] })], NOW);
    expect(errors).toContainEqual(expect.stringContaining('unknown category'));
  });

  it('rejects an unknown sensitivity', () => {
    const guide = makeGuide({ sensitivity: 'medical' as Guide['sensitivity'] });
    expect(validateGuides([guide], NOW)).toContainEqual(
      expect.stringContaining('unknown sensitivity'),
    );
  });

  it('rejects a dangling related slug', () => {
    const errors = validateGuides([makeGuide({ related: ['nope'] })], NOW);
    expect(errors).toContainEqual(expect.stringContaining('nope'));
  });
});

describe('findStaleSafetyGuides', () => {
  it('flags safety guides reviewed more than 12 months ago', () => {
    const stale = makeSafetyGuide({ lastReviewed: '2025-12-06' });
    const fresh = makeSafetyGuide({ slug: 'heat-water-and-breaks', lastReviewed: '2025-12-07' });
    const oldGeneral = makeGuide({ lastReviewed: '2020-01-01' });
    expect(findStaleSafetyGuides([stale, fresh, oldGeneral], NOW)).toEqual([stale]);
  });
});

describe('guidesByCategory', () => {
  it('is empty for an empty registry', () => {
    expect(guidesByCategory([])).toEqual([]);
  });
});
