import { z } from 'zod';

/**
 * Generates a URL-safe slug from an arbitrary string.
 * "Knock2 at Brooklyn Mirage!" -> "knock2-at-brooklyn-mirage"
 */
export function slugify(input: string): string {
  const slug = input
    .normalize('NFKD') // split accented characters into base + diacritic
    .replace(/[̀-ͯ]/g, '') // drop diacritics
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-') // non-alphanumeric runs -> single hyphen
    .replace(/^-+|-+$/g, ''); // trim leading/trailing hyphens

  if (slug.length === 0) {
    throw new Error('slugify: input produced an empty slug');
  }

  return slug;
}

/**
 * Appends a short random suffix to a slug to disambiguate collisions
 * (e.g. two venues both named "The Warehouse").
 */
export function slugifyWithSuffix(input: string): string {
  const suffix = Math.random().toString(36).slice(2, 8);
  return `${slugify(input)}-${suffix}`;
}

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A slug an admin may type. A UUID-shaped slug is rejected: the public artist and venue lookups
 * treat a UUID-shaped string as an id, so such a slug could never be reached.
 */
export const slugParam = z
  .string()
  .max(200)
  .regex(SLUG_PATTERN, 'Use lowercase letters, digits and single hyphens')
  .refine((value) => !UUID_PATTERN.test(value), { message: 'A slug cannot look like a UUID' });
