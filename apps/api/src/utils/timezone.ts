// Area/Location[/Sub], each segment capitalized (so a lower-cased name, which Intl accepts but Postgres
// matches case-sensitively in pg_timezone_names, is rejected), or bare UTC / GMT. A leading sign, an
// offset such as +05:00 and POSIX forms such as UTC+5 have no slash and never match.
const IANA_SHAPE = /^(?:UTC|GMT|[A-Z][A-Za-z]*(?:\/[A-Z][A-Za-z0-9_+-]*)+)$/;

/**
 * True only for IANA zone names that Intl accepts (America/New_York, UTC, Etc/GMT+5).
 *
 * Offset and POSIX strings are rejected on purpose: Node's Intl reads "+05:00" as UTC+5 while Postgres
 * reads the same text as UTC-5 (POSIX sign rules), so the app and the SQL would disagree on the date.
 * Aliases are allowed (Asia/Calcutta, US/Eastern) because Intl knows them and treats them like the
 * canonical zone; Intl.supportedValuesOf('timeZone') lists only some aliases (Asia/Calcutta yes,
 * Asia/Kolkata no), so list membership would wrongly reject real zones. Postgres knows an alias only
 * if its tzdata has the backward links: Debian 13 moved them into tzdata-legacy, so the postgres:16
 * image rejects Asia/Calcutta in AT TIME ZONE. SQL that applies a stored zone must check it against
 * pg_timezone_names first, as migration 0009 does. Etc/GMT+5 is allowed: IANA defines it as UTC-5
 * and both Intl and Postgres follow that inverted sign.
 */
export function isValidTimeZone(value: string): boolean {
  if (typeof value !== 'string' || !IANA_SHAPE.test(value)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}
