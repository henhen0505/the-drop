import type { Guide } from './types';

/** Fixture guides for tests that mock the registry (vi.mock). Not real content. */
export const FIXTURE_GUIDES: Guide[] = [
  {
    slug: 'entry-and-security',
    title: 'Fixture: getting in',
    summary: 'Fixture summary for entry.',
    category: 'before',
    sensitivity: 'general',
    lastReviewed: '2026-11-01',
    sections: [
      {
        heading: 'Fixture section heading',
        blocks: [
          { kind: 'paragraph', text: 'Fixture paragraph text.' },
          { kind: 'list', items: ['Fixture item one', 'Fixture item two'] },
          { kind: 'callout', tone: 'caution', text: 'Fixture caution text.' },
        ],
      },
    ],
    sources: [{ label: 'Fixture source', url: 'https://example.com/source' }],
    related: ['fixture-safety'],
  },
  {
    slug: 'fixture-safety',
    title: 'Fixture: a safety guide',
    summary: 'Fixture summary for safety.',
    category: 'at-the-event',
    sensitivity: 'safety',
    lastReviewed: '2026-10-15',
    sections: [
      { heading: 'Safety section', blocks: [{ kind: 'paragraph', text: 'Safety paragraph.' }] },
    ],
    sources: [{ label: 'Safety source', url: 'https://example.com/safety' }],
  },
];
