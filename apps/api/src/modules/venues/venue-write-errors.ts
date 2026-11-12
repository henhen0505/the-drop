import { ConflictError } from '../../utils/errors';
import { isDeadlockDetected, isUniqueViolation, pgErrorConstraint } from '../../utils/pg-error';

// Drizzle's default constraint name for the one unique venue column an admin can write. The
// Ticketmaster and SeatGeek id constraints are not mapped: an admin write never sets those columns.
const VENUE_SLUG_CONSTRAINT = 'venues_slug_unique';

/**
 * Explains a database error from a venues write. A 40P01 has already rolled the transaction back, so
 * call this outside it. Only a unique violation on the slug constraint is ours to explain; anything
 * else is returned unchanged for the caller to rethrow.
 */
export function mapVenueWriteError(err: unknown): unknown {
  if (isDeadlockDetected(err)) {
    return new ConflictError('Another change to the catalog is in progress; retry');
  }
  if (isUniqueViolation(err) && pgErrorConstraint(err) === VENUE_SLUG_CONSTRAINT) {
    return new ConflictError('That slug is already in use', { field: 'slug' });
  }
  return err;
}
