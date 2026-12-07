import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import type {
  AdminVenueDetail,
  AdminVenueField,
  CreateAdminVenueInput,
  UpdateAdminVenueInput,
} from '@the-drop/types';
import { ConfirmDialog } from '../../components/admin/ConfirmDialog';
import { FieldSourceBadge } from '../../components/admin/FieldSourceBadge';
import { VENUE_FIELD_LABELS } from '../../components/admin/venue-fields';
import { EmptyState } from '../../components/ui/EmptyState';
import { ExternalLink } from '../../components/ui/ExternalLink';
import { LoadingSpinner } from '../../components/ui/LoadingSpinner';
import {
  duplicateMatches,
  useAdminVenue,
  useCreateVenue,
  useUpdateVenue,
} from '../../hooks/admin/useAdminVenues';
import { ApiRequestError, isRetryableConflict, isStaleConflict } from '../../services/api';
import { conflictingFields, diffAgainstBaseline, type FieldValue } from '../../utils/dirty-fields';
import { safeHttpUrl } from '../../utils/safe-url';
import styles from './AdminVenueForm.module.css';

/** The form's raw input state. Its keys are exactly the fields the API lets an admin write. */
type FormState = Record<AdminVenueField, string>;
type FieldKey = AdminVenueField;
type Fields = Record<FieldKey, FieldValue>;

const FIELD_LABELS = VENUE_FIELD_LABELS;
const MAX_IMAGE_URL_LENGTH = 2048;
const MAX_CAPACITY = 1_000_000;

// Mirrors the server's check (apps/api/src/utils/timezone.ts): capitalised Area/Location names or bare
// UTC/GMT. Offsets and POSIX strings are refused there because Node and Postgres read their sign differently.
const IANA_SHAPE = /^(?:UTC|GMT|[A-Z][A-Za-z]*(?:\/[A-Z][A-Za-z0-9_+-]*)+)$/;

function isValidTimeZone(value: string): boolean {
  if (!IANA_SHAPE.test(value)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function emptyForm(): FormState {
  return {
    name: '',
    slug: '',
    address: '',
    city: '',
    state: '',
    country: '',
    postalCode: '',
    latitude: '',
    longitude: '',
    timezone: '',
    capacity: '',
    venueType: '',
    imageUrl: '',
    typicalAgeRestriction: '',
    typicalBagPolicy: '',
  };
}

/** String() writes magnitudes below 1e-6 as "1e-7", which the coordinate pattern rejects. */
function plainDecimal(value: number): string {
  const text = String(value);
  const match = /^(-?)(\d)(?:\.(\d+))?e-(\d+)$/.exec(text);
  if (!match) return text;
  const [, sign = '', digit = '', fraction = '', exponent = '0'] = match;
  return `${sign}0.${'0'.repeat(Number(exponent) - 1)}${digit}${fraction}`;
}

function stateFromVenue(venue: AdminVenueDetail): FormState {
  return {
    name: venue.name,
    slug: venue.slug,
    address: venue.address ?? '',
    city: venue.city,
    state: venue.state ?? '',
    country: venue.country,
    postalCode: venue.postalCode ?? '',
    latitude: venue.latitude === null ? '' : plainDecimal(venue.latitude),
    longitude: venue.longitude === null ? '' : plainDecimal(venue.longitude),
    timezone: venue.timezone ?? '',
    capacity: venue.capacity === null ? '' : String(venue.capacity),
    venueType: venue.venueType ?? '',
    imageUrl: venue.imageUrl ?? '',
    typicalAgeRestriction: venue.typicalAgeRestriction ?? '',
    typicalBagPolicy: venue.typicalBagPolicy ?? '',
  };
}

/** A blank field is `null`: the server reads null as "clear" and undefined as "no change". */
const orNull = (value: string): string | null => value.trim() || null;

/** Blank is null; text that is not a number is NaN, which never equals anything, so it is dirty and
 * fails validation rather than being silently dropped. */
function numberOrNull(value: string, pattern: RegExp): number | null {
  const text = value.trim();
  if (text === '') return null;
  return pattern.test(text) ? Number(text) : Number.NaN;
}

/**
 * The comparable/sendable values for a form state. Baseline and current both go through this, so
 * trimming applies to both sides and an untouched field is never dirty. The server stores state in
 * upper case, and requires an upper-case country, so a case-only edit is not a change.
 */
function toFields(form: FormState): Fields {
  return {
    name: form.name.trim(),
    slug: form.slug.trim(),
    address: orNull(form.address),
    city: form.city.trim(),
    state: orNull(form.state)?.toUpperCase() ?? null,
    country: form.country.trim().toUpperCase(),
    postalCode: orNull(form.postalCode),
    latitude: numberOrNull(form.latitude, /^-?\d+(\.\d+)?$/),
    longitude: numberOrNull(form.longitude, /^-?\d+(\.\d+)?$/),
    timezone: orNull(form.timezone),
    capacity: numberOrNull(form.capacity, /^\d+$/),
    venueType: orNull(form.venueType),
    imageUrl: orNull(form.imageUrl),
    typicalAgeRestriction: orNull(form.typicalAgeRestriction),
    typicalBagPolicy: orNull(form.typicalBagPolicy),
  };
}

/** Edit-mode values. The server needs a slug and a country, so a blanked one means "leave it". */
function editFields(form: FormState, baseline: Fields): Fields {
  const fields = toFields(form);
  return {
    ...fields,
    slug: fields.slug || baseline.slug,
    country: fields.country || baseline.country,
  };
}

/** The server's snapshot the edit is based on. `venue.updatedAt` is an opaque token: it is sent
 * back unchanged as `expectedUpdatedAt` and never parsed (it carries microseconds a Date would drop). */
interface Snapshot {
  venue: AdminVenueDetail;
  fields: Fields;
}

function makeSnapshot(venue: AdminVenueDetail): Snapshot {
  return { venue, fields: toFields(stateFromVenue(venue)) };
}

/** Client-side mirror of the server's rules (admin-venue.validation.ts). In edit mode only the fields
 * the admin changed are checked, so an old value that predates a rule can't block an unrelated edit;
 * the coordinate pair is always checked, as the server does. */
function validate(current: Fields, isActive: (key: FieldKey) => boolean): string[] {
  const errors: string[] = [];
  const add = (key: FieldKey, message: string) => errors.push(`${FIELD_LABELS[key]}: ${message}`);
  const inRange = (value: FieldValue, limit: number) =>
    typeof value === 'number' && value >= -limit && value <= limit;

  if (current.name === '') add('name', 'is required');
  if (current.city === '') add('city', 'is required');
  if (isActive('state') && current.state !== null && !/^[A-Z]{2}$/.test(String(current.state))) {
    add('state', 'use a two-letter code');
  }
  if (
    isActive('country') &&
    current.country !== '' &&
    !/^[A-Z]{2}$/.test(String(current.country))
  ) {
    add('country', 'use a two-letter code');
  }
  if (isActive('latitude') && current.latitude !== null && !inRange(current.latitude, 90)) {
    add('latitude', 'must be a number between -90 and 90');
  }
  if (isActive('longitude') && current.longitude !== null && !inRange(current.longitude, 180)) {
    add('longitude', 'must be a number between -180 and 180');
  }
  if ((current.latitude === null) !== (current.longitude === null)) {
    errors.push('Enter both latitude and longitude, or neither.');
  }
  const capacity = current.capacity;
  if (
    isActive('capacity') &&
    capacity !== null &&
    !(
      typeof capacity === 'number' &&
      Number.isInteger(capacity) &&
      capacity >= 1 &&
      capacity <= MAX_CAPACITY
    )
  ) {
    add('capacity', `must be a whole number from 1 to ${MAX_CAPACITY}`);
  }
  if (
    isActive('timezone') &&
    current.timezone !== null &&
    !isValidTimeZone(String(current.timezone))
  ) {
    add('timezone', 'use an IANA name such as America/New_York');
  }
  const imageUrl = current.imageUrl;
  if (
    isActive('imageUrl') &&
    imageUrl !== null &&
    !(
      String(imageUrl).length <= MAX_IMAGE_URL_LENGTH &&
      /^https?:\/\//i.test(String(imageUrl)) &&
      safeHttpUrl(String(imageUrl)) !== null
    )
  ) {
    add('imageUrl', 'must start with http:// or https://');
  }
  return errors;
}

/** What a save would do that can't be undone from here: venues have no hand-back, so a cleared field
 * stays admin-owned, and a timezone change reaches into the venue's events. */
interface Risks {
  cleared: FieldKey[];
  timezoneTo: string | null;
  /** Identifies this set of risks, so a confirmation covers exactly what was shown. */
  signature: string;
}

function risksOf(dirty: Partial<Record<FieldKey, FieldValue>>): Risks | null {
  const cleared = (Object.keys(dirty) as FieldKey[]).filter((key) => dirty[key] === null);
  const timezoneTo = typeof dirty.timezone === 'string' ? dirty.timezone : null;
  if (cleared.length === 0 && timezoneTo === null) return null;
  return { cleared, timezoneTo, signature: JSON.stringify([cleared, timezoneTo]) };
}

interface PendingConfirm {
  risks: Risks;
  body: UpdateAdminVenueInput;
  edited: FormState;
  base: Snapshot;
}

interface ZodIssueLike {
  path?: (string | number)[];
  message?: string;
}

function fieldErrors(details: unknown): string[] {
  if (!Array.isArray(details)) return [];
  return details.map((issue: ZodIssueLike) => {
    const field = issue.path?.join('.') ?? 'field';
    return `${field}: ${issue.message ?? 'invalid value'}`;
  });
}

function formatDate(value: string | null): string {
  if (!value) return 'never';
  const date = new Date(value); // display copy only; the opaque updatedAt never goes through here
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

/** Create (/admin/venues/new) and edit (/admin/venues/:id/edit) share one form. Edit keeps the loaded
 * snapshot as a baseline and sends only the fields the admin changed, plus the snapshot's updatedAt. A
 * 409 STALE (a sync or another admin) reloads the venue, keeps the admin's edits on top of it, and waits
 * for a second explicit save. */
function AdminVenueFormInner() {
  const { id } = useParams<{ id: string }>();
  const isEdit = id !== undefined;
  const navigate = useNavigate();

  const {
    data: existing,
    isLoading: isLoadingExisting,
    isFetchedAfterMount,
    isFetching: isFetchingExisting,
    error: loadError,
    refetch: refetchExisting,
  } = useAdminVenue(id);
  const {
    mutate: createVenue,
    isPending: isCreating,
    error: createError,
    reset: resetCreate,
  } = useCreateVenue();
  const {
    mutate: updateVenue,
    isPending: isUpdating,
    error: updateError,
    reset: resetUpdate,
  } = useUpdateVenue(id ?? '');

  const [form, setForm] = useState<FormState>(emptyForm);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [conflicts, setConflicts] = useState<FieldKey[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [isRebasing, setIsRebasing] = useState(false);
  const [clientErrors, setClientErrors] = useState<string[]>([]);
  // Set while the one-way/timezone confirmation is on screen. It pins the exact request the admin was
  // shown, so Confirm sends that body and nothing typed since.
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);
  // The risk signature the admin already confirmed, so "Save anyway" after a duplicate warning doesn't
  // ask twice. Cleared by a rebase: the server's values moved, so the question is asked again.
  const confirmedRisks = useRef<string | null>(null);
  // isPending only renders a tick after mutate(); this blocks a second submit in that gap. It is
  // cleared by its own call's settlement, so a fast error response can't leave it stuck.
  const submitting = useRef(false);

  // Seed once per mount (the route keys the form by id), from a fetch that happened after this mount (a
  // cached copy from an earlier visit could already be stale). Later refetches (window focus) must not
  // overwrite what the admin is typing; a stale save reloads explicitly.
  useEffect(() => {
    if (!existing || !isFetchedAfterMount || snapshot) return;
    setForm(stateFromVenue(existing));
    setSnapshot(makeSnapshot(existing));
  }, [existing, isFetchedAfterMount, snapshot]);

  if (isEdit && !snapshot && !isLoadingExisting && !existing) {
    // A disabled query (non-UUID id) has no error; only a 404 means the venue is gone.
    if (loadError && !(loadError instanceof ApiRequestError && loadError.status === 404)) {
      return (
        <div>
          <EmptyState title="Couldn't load this venue" description="Please try again." />
          <button
            type="button"
            className={styles.secondaryButton}
            onClick={() => void refetchExisting()}
            disabled={isFetchingExisting}
          >
            Retry
          </button>
        </div>
      );
    }
    return <EmptyState title="Venue not found" description="It may have been deleted." />;
  }
  if (isEdit && !snapshot) {
    return <LoadingSpinner size="lg" />;
  }

  const isPending = isCreating || isUpdating;
  const isBusy = isPending || isRebasing;
  const isLocked = isBusy || pendingConfirm !== null;
  const error = isEdit ? updateError : createError;
  const duplicates = duplicateMatches(error);

  // Edit mode: what the admin has changed so far.
  const dirty =
    isEdit && snapshot
      ? diffAgainstBaseline(snapshot.fields, editFields(form, snapshot.fields))
      : {};
  const hasUnsavedEdits = Object.keys(dirty).length > 0;
  const venue = snapshot?.venue;

  function setField(key: FieldKey, value: string) {
    setForm((previous) => ({ ...previous, [key]: value }));
    // A changed name, slug or city makes the duplicate warning, and its "anyway" button, obsolete.
    if (key === 'name' || key === 'slug' || key === 'city') {
      resetCreate();
      resetUpdate();
    }
  }

  function fieldClass(key: FieldKey): string | undefined {
    return conflicts.includes(key) ? `${styles.field} ${styles.conflict}` : styles.field;
  }

  /** Reload the venue, put the admin's pending edits back on top of it, and ask for a second save. */
  async function rebase(edited: FormState, base: Snapshot) {
    setIsRebasing(true);
    try {
      // refetch() does not throw: on failure it resolves with the cached (old) copy and isError set.
      // A copy whose updatedAt is the one we already sent is the old one too, since the server just
      // said the row moved. The tokens are compared as opaque strings, never parsed.
      const result = await refetchExisting();
      const fresh = result.data;
      if (
        result.isError ||
        !fresh ||
        fresh.id !== base.venue.id ||
        fresh.updatedAt === base.venue.updatedAt
      ) {
        setClientErrors([
          "Couldn't load the latest version of this venue. Your edits are kept; try saving again.",
        ]);
        return;
      }
      const freshState = stateFromVenue(fresh);
      const freshFields = toFields(freshState);
      const mine = diffAgainstBaseline(base.fields, editFields(edited, base.fields));
      const clashing = conflictingFields(mine, base.fields, freshFields);

      let next = freshState;
      for (const key of Object.keys(mine) as FieldKey[]) {
        next = { ...next, [key]: edited[key] };
      }
      setForm(next);
      setSnapshot({ venue: fresh, fields: freshFields });
      confirmedRisks.current = null;
      // Latitude and longitude are one location: a conflict on either marks both.
      const conflictKeys = clashing.some((key) => key === 'latitude' || key === 'longitude')
        ? (Object.keys(freshFields) as FieldKey[]).filter(
            (key) => clashing.includes(key) || key === 'latitude' || key === 'longitude',
          )
        : clashing;
      setConflicts(conflictKeys);
      setNotice(
        'This venue changed since you opened it (a sync or another admin). Your edits are kept on top of the latest version. Review them, then save again.' +
          (conflictKeys.length > 0
            ? ` Also changed on the server, and highlighted: ${conflictKeys.map((key) => FIELD_LABELS[key]).join(', ')}. Saving replaces the server's value with yours.`
            : ''),
      );
    } finally {
      setIsRebasing(false);
    }
  }

  /** Send a validated edit body. JSON turns NaN into null, a silent one-way clear, so none may pass. */
  function sendUpdate(body: UpdateAdminVenueInput, edited: FormState, base: Snapshot) {
    if (isBusy || submitting.current) return;
    if (Object.values(body).some((value) => typeof value === 'number' && !Number.isFinite(value))) {
      setClientErrors(['A number field is invalid.']);
      return;
    }
    submitting.current = true;
    updateVenue(body, {
      onSuccess: () => navigate('/admin/venues'),
      onError: (err) => {
        if (isStaleConflict(err)) void rebase(edited, base);
      },
      onSettled: () => {
        submitting.current = false;
      },
    });
  }

  function submit(confirmDuplicate: boolean) {
    if (isLocked || submitting.current) return;
    setClientErrors([]);
    setNotice(null);
    setConflicts([]);

    const current = isEdit && snapshot ? editFields(form, snapshot.fields) : toFields(form);
    const errors = validate(current, (key) => !isEdit || key in dirty);
    if (errors.length > 0) {
      setClientErrors(errors);
      return;
    }

    if (isEdit && snapshot) {
      if (!hasUnsavedEdits) {
        setClientErrors(['No changes to save.']);
        return;
      }
      // A cleared field is `null` in the diff (not omitted, which the server reads as "no change").
      // The server picks its row-lock strength from the body, so an unchanged slug must not be in it.
      // The dirty keys are a subset of UpdateAdminVenueInput's keys (see FieldKey).
      const body = {
        ...dirty,
        ...(confirmDuplicate ? { confirmDuplicate: true } : {}),
        expectedUpdatedAt: snapshot.venue.updatedAt,
      } as UpdateAdminVenueInput;
      const risks = risksOf(dirty);
      if (risks && risks.signature !== confirmedRisks.current) {
        setPendingConfirm({ risks, body, edited: form, base: snapshot });
        return;
      }
      sendUpdate(body, form, snapshot);
      return;
    }

    // Create omits blanks: the server stamps ADMIN on every field it receives, and defaults the country.
    const input = {
      name: String(current.name),
      city: String(current.city),
    } as CreateAdminVenueInput;
    for (const key of Object.keys(current) as FieldKey[]) {
      const value = current[key];
      if (key === 'name' || key === 'city' || value === null || value === '') continue;
      (input as unknown as Record<string, unknown>)[key] = value;
    }
    if (confirmDuplicate) input.confirmDuplicate = true;
    submitting.current = true;
    createVenue(input, {
      onSuccess: () => navigate('/admin/venues'),
      onSettled: () => {
        submitting.current = false;
      },
    });
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    submit(false);
  }

  function confirmRisks() {
    if (!pendingConfirm) return;
    const { risks, body, edited, base } = pendingConfirm;
    confirmedRisks.current = risks.signature;
    setPendingConfirm(null);
    sendUpdate(body, edited, base);
  }

  function badgeFor(key: FieldKey) {
    if (!isEdit || !venue) return null;
    return (
      <FieldSourceBadge
        label={FIELD_LABELS[key]}
        locked={venue.lockedFields.includes(key)}
        source={venue.fieldProvenance[key]}
      />
    );
  }

  function textField(
    key: FieldKey,
    options: {
      multiline?: boolean;
      maxLength?: number;
      hint?: string;
      inputMode?: 'decimal' | 'numeric';
    } = {},
  ) {
    const inputId = `venue-${key}`;
    const common = {
      id: inputId,
      value: form[key],
      maxLength: options.maxLength,
      onChange: (event: { target: { value: string } }) => setField(key, event.target.value),
    };
    return (
      <div className={fieldClass(key)}>
        <div className={styles.labelRow}>
          <label htmlFor={inputId}>{FIELD_LABELS[key]}</label>
          {badgeFor(key)}
        </div>
        {options.multiline ? (
          <textarea rows={4} {...common} />
        ) : (
          <input
            type={key === 'imageUrl' ? 'url' : 'text'}
            inputMode={options.inputMode}
            {...common}
          />
        )}
        {options.hint && <small>{options.hint}</small>}
      </div>
    );
  }

  const apiFieldErrors =
    error instanceof ApiRequestError && error.code === 'VALIDATION_ERROR'
      ? fieldErrors(error.details)
      : [];
  const showSaveError =
    error &&
    !isStaleConflict(error) &&
    duplicates === null &&
    !(error instanceof ApiRequestError && error.code === 'VALIDATION_ERROR');
  const imagePreview = safeHttpUrl(form.imageUrl.trim());

  return (
    <div className={styles.page}>
      <h1 className={styles.title}>{isEdit ? 'Edit Venue' : 'Create Venue'}</h1>

      {isEdit && venue && (
        <section className={styles.meta} aria-label="Venue details">
          <span>Ticketmaster ID: {venue.ticketmasterId ?? '-'}</span>
          <span>SeatGeek ID: {venue.seatgeekId ?? '-'}</span>
          <span>Events: {venue.eventCount}</span>
          <span>Upcoming: {venue.upcomingEventCount}</span>
          <span>Submissions: {venue.submissionCount}</span>
          <span>Last verified: {formatDate(venue.lastVerifiedAt)}</span>
          {venue.sourceUrl && <ExternalLink url={venue.sourceUrl} className={styles.link} />}
        </section>
      )}

      <p className={styles.help}>
        {isEdit
          ? 'Every field you change becomes owned by you, so a sync will not change it again. Venues have no "hand back to sync": clearing a field is permanent.'
          : 'Every field you fill in is owned by you, so a sync will not change it. Fields you leave blank may be filled by a sync later.'}
      </p>

      <form className={styles.form} onSubmit={handleSubmit} noValidate>
        <fieldset className={styles.fields} disabled={isLocked}>
          {textField('name', { maxLength: 200 })}
          {isEdit && 'name' in dirty && (
            <p className={styles.inlineWarning}>
              Renaming this venue changes how the dedup engine scores it. A name closer to the
              canonical spelling raises venue scores, but existing event titles that embed the old
              name will no longer have it stripped, which lowers their title match.
              {venue && venue.ticketmasterId === null
                ? ' This venue has no Ticketmaster ID, so a new Ticketmaster venue whose name differs from the one you set can create a second copy of this venue.'
                : ''}
            </p>
          )}
          {textField('slug', {
            maxLength: 200,
            hint: isEdit
              ? 'Leave blank to keep the current slug.'
              : 'Leave blank to generate one from the name.',
          })}
          {textField('address', { maxLength: 500 })}
          {textField('city', { maxLength: 100 })}
          {isEdit && 'city' in dirty && (
            <p className={styles.inlineWarning}>
              Changing the city changes which incoming records are matched against this venue's
              events. A new Ticketmaster event that still uses the old spelling will no longer see
              this venue's existing events as possible duplicates.
              {venue && venue.ticketmasterId === null
                ? ' This venue has no Ticketmaster ID, so a new Ticketmaster venue with a different city spelling from the one you set can create a second copy of this venue.'
                : ''}
            </p>
          )}
          {textField('state', { maxLength: 2, hint: 'Two letters, e.g. NY.' })}
          {textField('country', {
            maxLength: 2,
            hint: isEdit
              ? 'Two letters. Leave blank to keep the current country.'
              : 'Two letters. Blank means US.',
          })}
          {textField('postalCode', { maxLength: 20 })}
          {textField('latitude', {
            inputMode: 'decimal',
            hint: 'Latitude and longitude go together. Setting them gives recommendations a real distance.',
          })}
          {textField('longitude', { inputMode: 'decimal' })}
          {textField('timezone', {
            hint: 'An IANA name, e.g. America/New_York.',
          })}
          {isEdit && typeof dirty.timezone === 'string' && (
            <p className={styles.inlineWarning}>
              Changing the timezone also changes the timezone of this venue's events that were never
              given a timezone of their own and were not set by an admin.
            </p>
          )}
          {textField('capacity', { inputMode: 'numeric' })}
          {textField('venueType', { maxLength: 50 })}
          {textField('imageUrl')}
          {imagePreview && (
            <img
              className={styles.preview}
              src={imagePreview}
              alt="Venue preview"
              referrerPolicy="no-referrer"
            />
          )}
          {textField('typicalAgeRestriction', { maxLength: 20 })}
          {textField('typicalBagPolicy', { multiline: true, maxLength: 2000 })}
        </fieldset>

        {notice && (
          <p className={styles.notice} role="status">
            {notice}
          </p>
        )}
        {clientErrors.length > 0 && (
          <ul className={styles.error}>
            {clientErrors.map((message) => (
              <li key={message}>{message}</li>
            ))}
          </ul>
        )}
        {duplicates && (
          <div className={styles.warning} role="alert">
            <p>Another venue in this city has a very similar name:</p>
            <ul>
              {duplicates.map((match) => (
                <li key={match.id}>
                  {match.name}
                  {match.city ? ` (${match.city})` : ''}
                  {typeof match.similarity === 'number'
                    ? ` - ${Math.round(match.similarity * 100)}% similar`
                    : ''}
                </li>
              ))}
            </ul>
            <button
              type="button"
              className={styles.secondaryButton}
              onClick={() => submit(true)}
              disabled={isLocked}
            >
              {isEdit ? 'Save anyway' : 'Create anyway'}
            </button>
          </div>
        )}
        {showSaveError && (
          <p className={styles.error}>
            {isRetryableConflict(error)
              ? 'Another change to the catalog is in progress. Try saving again.'
              : error instanceof ApiRequestError
                ? error.message
                : 'Something went wrong.'}
          </p>
        )}
        {apiFieldErrors.length > 0 && (
          <ul className={styles.error}>
            {apiFieldErrors.map((message) => (
              <li key={message}>{message}</li>
            ))}
          </ul>
        )}

        <button type="submit" className={styles.submitButton} disabled={isLocked}>
          {isPending || isRebasing ? 'Saving...' : isEdit ? 'Save changes' : 'Create venue'}
        </button>
      </form>

      {pendingConfirm && (
        <ConfirmDialog
          title="Confirm these changes"
          message={
            pendingConfirm.risks.cleared.length > 0
              ? `You are clearing ${pendingConfirm.risks.cleared.map((key) => FIELD_LABELS[key]).join(', ')}. This is one-way: venues have no way to hand it back to sync, so the empty value stays yours and a sync will not refill it.`
              : 'Review the timezone change before saving.'
          }
          confirmLabel="Confirm and save"
          tone={pendingConfirm.risks.cleared.length > 0 ? 'danger' : 'primary'}
          onConfirm={confirmRisks}
          onCancel={() => setPendingConfirm(null)}
        >
          <ul className={styles.confirmList}>
            {pendingConfirm.risks.cleared.includes('timezone') && (
              <li>
                A cleared timezone is never refilled. Future events at this venue that arrive
                without a zone will default to America/New_York.
              </li>
            )}
            {(pendingConfirm.risks.cleared.includes('latitude') ||
              pendingConfirm.risks.cleared.includes('longitude')) && (
              <li>
                Cleared coordinates make the recommendation distance neutral for this venue. Event
                dates are unaffected.
              </li>
            )}
            {pendingConfirm.risks.timezoneTo !== null && (
              <li>
                The timezone changes to {pendingConfirm.risks.timezoneTo}. This venue's events that
                were never given a timezone of their own, and were not set by an admin, move to it
                too.
              </li>
            )}
          </ul>
        </ConfirmDialog>
      )}
    </div>
  );
}

/** The route element. Keyed by the URL id, so moving between /new and different venues remounts the form
 * and no edits, baseline or in-flight state carry over from one venue to another. */
export default function AdminVenueForm() {
  const { id } = useParams<{ id: string }>();
  return <AdminVenueFormInner key={id ?? 'new'} />;
}
