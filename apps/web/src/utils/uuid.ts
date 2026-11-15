const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True for a well-formed UUID. The admin detail queries are not sent for anything else. */
export function isUuid(value: string | undefined): value is string {
  return value !== undefined && UUID.test(value);
}
