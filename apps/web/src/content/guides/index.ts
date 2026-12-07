import { CATEGORY_LABELS, type Guide, type GuideCategory } from './types';
import { ageAndId } from './age-and-id';
import { buyingTicketsSafely } from './buying-tickets-safely';
import { entryAndSecurity } from './entry-and-security';
import { gettingThereAndHome } from './getting-there-and-home';
import { heatWaterAndBreaks } from './heat-water-and-breaks';
import { raveEtiquette } from './rave-etiquette';
import { raveGlossary } from './rave-glossary';
import { stayingTogether } from './staying-together';
import { ticketTypesExplained } from './ticket-types-explained';
import { whatToWearAndBring } from './what-to-wear-and-bring';
import { yourFirstFestival } from './your-first-festival';
import { yourFirstRave } from './your-first-rave';

/** Ordered registry. One guide per file in this folder, listed here. */
export const GUIDES: Guide[] = [
  yourFirstRave,
  yourFirstFestival,
  whatToWearAndBring,
  ageAndId,
  entryAndSecurity,
  ticketTypesExplained,
  buyingTicketsSafely,
  raveEtiquette,
  heatWaterAndBreaks,
  stayingTogether,
  gettingThereAndHome,
  raveGlossary,
];

export function getGuide(slug: string): Guide | undefined {
  return GUIDES.find((guide) => guide.slug === slug);
}

export interface GuideCategoryGroup {
  category: GuideCategory;
  label: string;
  guides: Guide[];
}

/** Non-empty categories in CATEGORY_LABELS order; guides keep registry order. */
export function guidesByCategory(guides: Guide[] = GUIDES): GuideCategoryGroup[] {
  return (Object.keys(CATEGORY_LABELS) as GuideCategory[])
    .map((category) => ({
      category,
      label: CATEGORY_LABELS[category],
      guides: guides.filter((guide) => guide.category === category),
    }))
    .filter((group) => group.guides.length > 0);
}

const KEBAB_CASE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function isHttps(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

/** Checks the registry rules and returns one message per violation
 * (empty when the registry is valid). `now` is injectable for tests. */
export function validateGuides(guides: Guide[], now: Date = new Date()): string[] {
  const errors: string[] = [];
  const today = now.toISOString().slice(0, 10);
  const slugs = new Set<string>();
  const knownSlugs = new Set(guides.map((guide) => guide.slug));

  for (const guide of guides) {
    const at = `guide "${guide.slug}"`;
    const requireText = (value: string, field: string) => {
      if (value.trim() === '') errors.push(`${at}: ${field} is empty`);
    };

    if (slugs.has(guide.slug)) errors.push(`${at}: duplicate slug`);
    slugs.add(guide.slug);
    if (!KEBAB_CASE.test(guide.slug)) errors.push(`${at}: slug is not kebab-case`);
    if (!Object.hasOwn(CATEGORY_LABELS, guide.category)) errors.push(`${at}: unknown category`);
    if (guide.sensitivity !== 'general' && guide.sensitivity !== 'safety') {
      errors.push(`${at}: unknown sensitivity`);
    }

    requireText(guide.title, 'title');
    requireText(guide.summary, 'summary');

    if (!isValidIsoDate(guide.lastReviewed)) {
      errors.push(`${at}: lastReviewed "${guide.lastReviewed}" is not a valid YYYY-MM-DD date`);
    } else if (guide.lastReviewed > today) {
      errors.push(`${at}: lastReviewed "${guide.lastReviewed}" is in the future`);
    }

    if (guide.sections.length === 0) errors.push(`${at}: has no sections`);
    guide.sections.forEach((section, index) => {
      requireText(section.heading, `section ${index} heading`);
      if (section.blocks.length === 0) errors.push(`${at}: section ${index} has no blocks`);
      for (const block of section.blocks) {
        if (block.kind === 'list') {
          if (block.items.length === 0 || block.items.some((item) => item.trim() === '')) {
            errors.push(`${at}: section ${index} has an empty list or list item`);
          }
        } else {
          requireText(block.text, `section ${index} ${block.kind} text`);
        }
      }
    });

    for (const source of guide.sources) {
      requireText(source.label, 'source label');
      requireText(source.url, 'source url');
    }
    if (guide.sensitivity === 'safety' && !guide.sources.some((source) => isHttps(source.url))) {
      errors.push(`${at}: safety guide needs at least one https: source`);
    }

    for (const related of guide.related ?? []) {
      if (!knownSlugs.has(related)) errors.push(`${at}: related slug "${related}" does not exist`);
    }
  }

  return errors;
}

/** Safety guides whose lastReviewed is more than 12 months before `now`.
 * Invalid dates are left to validateGuides. */
export function findStaleSafetyGuides(guides: Guide[], now: Date = new Date()): Guide[] {
  const cutoff = new Date(now);
  cutoff.setUTCMonth(cutoff.getUTCMonth() - 12);
  const cutoffDate = cutoff.toISOString().slice(0, 10);
  return guides.filter(
    (guide) =>
      guide.sensitivity === 'safety' &&
      isValidIsoDate(guide.lastReviewed) &&
      guide.lastReviewed < cutoffDate,
  );
}
