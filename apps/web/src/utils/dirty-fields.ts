/**
 * Dirty-field helpers for admin edit forms. An edit sends only the fields the admin changed, so a
 * field the admin never touched cannot overwrite a newer server value (the server stamps every
 * field it receives as admin-owned).
 *
 * Both sides of a comparison must already be normalized by the caller (trimmed strings, blank
 * -> null, timestamps at the input's precision). Arrays compare in order unless the key is listed
 * in `setFields`.
 */

export type FieldValue = string | number | boolean | null | readonly string[];

export interface DiffOptions<K extends string> {
  /** Array fields whose order carries no meaning (compared as sets). Everything else is ordered. */
  setFields?: readonly K[];
}

function isArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

export function valuesEqual(a: unknown, b: unknown, mode: 'ordered' | 'set' = 'ordered'): boolean {
  if (isArray(a) && isArray(b)) {
    if (a.length !== b.length) return false;
    if (mode === 'ordered') return a.every((item, index) => item === b[index]);
    const other = new Set(b);
    return new Set(a).size === other.size && a.every((item) => other.has(item));
  }
  return a === b;
}

/**
 * The entries of `current` that differ from `baseline`, with the current value. A cleared field
 * must be `null` in `current` (that is what gets sent to clear it). `undefined` in `current`
 * means "not part of this form" and is skipped, never sent.
 */
export function diffAgainstBaseline<K extends string>(
  baseline: Readonly<Record<K, FieldValue>>,
  current: Readonly<Partial<Record<K, FieldValue>>>,
  options: DiffOptions<K> = {},
): Partial<Record<K, FieldValue>> {
  const sets = new Set<string>(options.setFields ?? []);
  const dirty: Partial<Record<K, FieldValue>> = {};
  for (const key of Object.keys(current) as K[]) {
    const value = current[key];
    if (value === undefined) continue;
    if (!valuesEqual(baseline[key], value, sets.has(key) ? 'set' : 'ordered')) {
      dirty[key] = value;
    }
  }
  return dirty;
}

/**
 * After a stale save: which of the admin's pending edits touch a field the server also changed
 * (old snapshot -> fresh snapshot) to a value other than the one the admin typed. Those need the
 * admin's eyes before the second save; the other edits rebase cleanly.
 */
export function conflictingFields<K extends string>(
  edits: Readonly<Partial<Record<K, FieldValue>>>,
  oldBaseline: Readonly<Record<K, FieldValue>>,
  freshBaseline: Readonly<Record<K, FieldValue>>,
  options: DiffOptions<K> = {},
): K[] {
  const sets = new Set<string>(options.setFields ?? []);
  return (Object.keys(edits) as K[]).filter((key) => {
    const mode = sets.has(key) ? 'set' : 'ordered';
    return (
      !valuesEqual(oldBaseline[key], freshBaseline[key], mode) &&
      !valuesEqual(edits[key], freshBaseline[key], mode)
    );
  });
}
