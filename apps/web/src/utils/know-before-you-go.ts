import type { EventDetail } from '@the-drop/types';
import { formatDoorTime } from './format';

export type KnowBeforeYouGoKey = 'age' | 'doors' | 'reentry' | 'bag' | 'prohibited' | 'dress';

export interface KnowBeforeYouGoRow {
  key: KnowBeforeYouGoKey;
  label: string;
  value: string;
}

export interface KnowBeforeYouGo {
  hidden: boolean;
  rows: KnowBeforeYouGoRow[];
  /** Lowercase names of fields with no value, for the "Not listed" line. */
  notListed: string[];
  /** Guide slugs for all six fields, listed or not, deduplicated in field order. */
  guideSlugs: string[];
}

function present(value: string | null): string | null {
  return value !== null && value.trim() !== '' ? value : null;
}

/** Builds the "Know before you go" card content. Policy text is passed through
 * verbatim -- never truncated or reworded. */
export function buildKnowBeforeYouGo(event: EventDetail): KnowBeforeYouGo {
  const eventAge = present(event.ageRestriction);
  const venueAge = event.venue ? present(event.venue.typicalAgeRestriction) : null;
  const doorTime = present(event.doorTime);

  let age: string | null = eventAge;
  if (age === null && event.venue && venueAge !== null) {
    age = `Not listed for this event. ${event.venue.name} is usually ${venueAge}.`;
  }

  const fields: {
    key: KnowBeforeYouGoKey;
    label: string;
    value: string | null;
    guideSlug: string;
  }[] = [
    { key: 'age', label: 'Age', value: age, guideSlug: 'age-and-id' },
    {
      key: 'doors',
      label: 'Door time',
      value: doorTime === null ? null : formatDoorTime(doorTime),
      guideSlug: 'your-first-rave',
    },
    {
      key: 'reentry',
      label: 'Re-entry',
      value: present(event.reentryPolicy),
      guideSlug: 'entry-and-security',
    },
    {
      key: 'bag',
      label: 'Bag policy',
      value: present(event.bagPolicy),
      guideSlug: 'entry-and-security',
    },
    {
      key: 'prohibited',
      label: 'Prohibited items',
      value: present(event.prohibitedItems),
      guideSlug: 'entry-and-security',
    },
    {
      key: 'dress',
      label: 'Dress code',
      value: present(event.dressCode),
      guideSlug: 'what-to-wear-and-bring',
    },
  ];

  const rows: KnowBeforeYouGoRow[] = [];
  const notListed: string[] = [];
  for (const field of fields) {
    if (field.value === null) {
      notListed.push(field.label.toLowerCase());
    } else {
      rows.push({ key: field.key, label: field.label, value: field.value });
    }
  }

  const guideSlugs = [...new Set(fields.map((field) => field.guideSlug))];

  return { hidden: event.status === 'CANCELLED', rows, notListed, guideSlugs };
}
