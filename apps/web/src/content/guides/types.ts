export type GuideCategory = 'before' | 'tickets' | 'at-the-event' | 'getting-home' | 'reference';
export type GuideSensitivity = 'general' | 'safety'; // 'safety' = health/medical-adjacent

export type GuideBlock =
  | { kind: 'paragraph'; text: string }
  | { kind: 'list'; items: string[] }
  | { kind: 'callout'; tone: 'info' | 'caution'; text: string };

export interface GuideSection {
  heading: string;
  blocks: GuideBlock[];
}
export interface GuideSource {
  label: string;
  url: string;
}

export interface Guide {
  slug: string; // kebab-case, stable: it is the URL
  title: string;
  summary: string; // one line, shown on the index
  category: GuideCategory;
  sensitivity: GuideSensitivity;
  lastReviewed: string; // YYYY-MM-DD, shown on the page
  sections: GuideSection[];
  sources: GuideSource[]; // must be non-empty when sensitivity === 'safety'
  related?: string[]; // slugs
}

/** Display order of the index page; the labels are index headings. */
export const CATEGORY_LABELS: Record<GuideCategory, string> = {
  before: 'Before you go',
  tickets: 'Tickets',
  'at-the-event': 'At the event',
  'getting-home': 'Getting there and home',
  reference: 'Reference',
};
