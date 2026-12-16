/**
 * Normalization for provider JSON before it reaches Postgres. jsonb rejects U+0000 (22P05) and lone
 * UTF-16 surrogates (22P02); text columns reject U+0000 (22021). One such character in one provider
 * record would otherwise fail the whole write, on every run that sees the record.
 */

export const MAX_JSON_DEPTH = 32;

/** A container nested deeper than MAX_JSON_DEPTH. The message never carries payload text. */
export class JsonTooDeepError extends Error {
  constructor() {
    super(`JSON nested deeper than ${MAX_JSON_DEPTH} levels`);
    this.name = 'JsonTooDeepError';
  }
}

/**
 * Replaces each lone surrogate with U+FFFD, then strips U+0000. The order matters: stripping a NUL
 * first could join "\uD800\u0000\uDC00" into a valid pair the provider never sent.
 */
export function sanitizeText(value: string): string {
  return value.toWellFormed().replaceAll('\u0000', '');
}

function walk(value: unknown, depth: number): unknown {
  if (typeof value === 'string') return sanitizeText(value);
  if (typeof value !== 'object' || value === null) return value;
  if (depth > MAX_JSON_DEPTH) throw new JsonTooDeepError();

  if (Array.isArray(value)) {
    let out: unknown[] | undefined;
    for (let i = 0; i < value.length; i++) {
      const item: unknown = value[i];
      const clean = walk(item, depth + 1);
      if (clean !== item && out === undefined) out = value.slice(0, i);
      if (out !== undefined) out.push(clean);
    }
    return out ?? value;
  }

  const entries = Object.entries(value);
  let changed = false;
  const cleanEntries = entries.map(([key, item]): [string, unknown] => {
    const cleanKey = sanitizeText(key);
    const cleanItem = walk(item, depth + 1);
    if (cleanKey !== key || cleanItem !== item) changed = true;
    return [cleanKey, cleanItem];
  });
  // fromEntries defines own data properties, so an own "__proto__" key from JSON.parse survives.
  return changed ? Object.fromEntries(cleanEntries) : value;
}

/**
 * Deep-sanitizes the output of JSON.parse: every string value and object key goes through
 * sanitizeText; numbers, booleans and null are returned as they are. Other values (functions,
 * class instances) are outside the contract and returned unchanged.
 *
 * - The input is never mutated. A subtree with nothing to fix is returned by reference, so
 *   `sanitizeJson(x) !== x` means something changed.
 * - If two keys collapse to the same text, the last key in JS enumeration order wins.
 * - Throws JsonTooDeepError for a container nested deeper than MAX_JSON_DEPTH (root is depth 0),
 *   rather than overflowing the stack or storing a truncated record.
 * - The dedup drain reads this data back from jsonb and stays clean only because it never slices
 *   strings by code unit; truncating provider text mid-pair would reintroduce a lone surrogate.
 */
export function sanitizeJson<T>(value: T): T {
  return walk(value, 0) as T;
}
