import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import type { CreateAdminEventInput, EventStatus, UpdateAdminEventInput } from '@the-drop/types';
import {
  AdminArtistPicker,
  type AdminArtistPickerValue,
} from '../../components/admin/AdminArtistPicker';
import { AdminGenrePicker } from '../../components/admin/AdminGenrePicker';
import { RecordLoadFailed } from '../../components/admin/RecordLoadFailed';
import { VenuePicker, type VenuePickerValue } from '../../components/submissions/VenuePicker';
import { EmptyState } from '../../components/ui/EmptyState';
import { LoadingSpinner } from '../../components/ui/LoadingSpinner';
import { useAdminEvent, useCreateEvent, useUpdateEvent } from '../../hooks/admin/useAdminEvents';
import { useEventHasOpenReport } from '../../hooks/admin/useAdminReports';
import { ApiRequestError, isStaleConflict } from '../../services/api';
import { AGE_OPTIONS } from '../../utils/age-options';
import { conflictingFields, diffAgainstBaseline, type FieldValue } from '../../utils/dirty-fields';
import { isUuid } from '../../utils/uuid';
import styles from './AdminEventForm.module.css';

const MAX_TITLE_LENGTH = 200;
const MAX_DESCRIPTION_LENGTH = 10000;
const MAX_AGE_RESTRICTION_LENGTH = 20;
const CREATE_STATUSES: EventStatus[] = ['DRAFT', 'PUBLISHED'];
// @the-drop/types ships a CommonJS build apps/web's Rollup bundler can't
// statically resolve runtime enum-array exports from (see AdminEvents.tsx for
// detail); mirrors admin-event.validation.ts updateAdminEventSchema's status enum.
const EDIT_STATUSES: EventStatus[] = ['DRAFT', 'PUBLISHED', 'CANCELLED', 'POSTPONED', 'COMPLETED'];

/** The form's raw input state. `toFields` turns it into the comparable/sendable values. */
interface FormState {
  title: string;
  startsAt: string;
  endsAt: string;
  timezone: string;
  venue: VenuePickerValue;
  /** Edit only: the admin pressed "Remove venue". The only way to send venueId null. */
  venueRemoved: boolean;
  artists: AdminArtistPickerValue[];
  genreIds: string[];
  description: string;
  imageUrl: string;
  status: EventStatus;
  ageRestriction: string;
  doorTime: string;
  reentryPolicy: string;
  bagPolicy: string;
  prohibitedItems: string;
  dressCode: string;
}

/** Field names as the API knows them (the keys of UpdateAdminEventInput, minus expectedUpdatedAt). */
type FieldKey =
  | 'title'
  | 'startsAt'
  | 'endsAt'
  | 'timezone'
  | 'venueId'
  | 'artistIds'
  | 'genreIds'
  | 'description'
  | 'imageUrl'
  | 'status'
  | 'ageRestriction'
  | 'doorTime'
  | 'reentryPolicy'
  | 'bagPolicy'
  | 'prohibitedItems'
  | 'dressCode';

type Fields = Record<FieldKey, FieldValue>;

/** FieldKeys whose form state lives under a different name. */
const STATE_KEY: Partial<Record<FieldKey, keyof FormState>> = {
  venueId: 'venue',
  artistIds: 'artists',
};

const FIELD_LABELS: Record<FieldKey, string> = {
  title: 'Title',
  startsAt: 'Starts at',
  endsAt: 'Ends at',
  timezone: 'Timezone',
  venueId: 'Venue',
  artistIds: 'Artists',
  genreIds: 'Genres',
  description: 'Description',
  imageUrl: 'Image URL',
  status: 'Status',
  ageRestriction: 'Age restriction',
  doorTime: 'Door time',
  reentryPolicy: 'Re-entry policy',
  bagPolicy: 'Bag policy',
  prohibitedItems: 'Prohibited items',
  dressCode: 'Dress code',
};

// Genres are a set; artists are in billing order (the first is the headliner), so a reorder is an edit.
const DIFF_OPTIONS = { setFields: ['genreIds'] as FieldKey[] };

function emptyVenue(): VenuePickerValue {
  return { mode: 'search', venueId: null, venueNameRaw: '', venueAddressRaw: '' };
}

function emptyForm(): FormState {
  return {
    title: '',
    startsAt: '',
    endsAt: '',
    // Blank on create: the server follows the venue's timezone unless the admin names one.
    timezone: '',
    venue: emptyVenue(),
    venueRemoved: false,
    artists: [],
    genreIds: [],
    description: '',
    imageUrl: '',
    status: 'DRAFT',
    ageRestriction: '',
    doorTime: '',
    reentryPolicy: '',
    bagPolicy: '',
    prohibitedItems: '',
    dressCode: '',
  };
}

/** Converts an <input type="datetime-local"> value to an ISO string, or
 * undefined for a blank input. */
function toIso(localValue: string): string | undefined {
  if (!localValue) return undefined;
  const date = new Date(localValue);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** Converts an ISO string to the value <input type="datetime-local"> expects
 * (local time, no timezone/seconds). */
function toLocalInput(iso: string | null | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

type LoadedEvent = NonNullable<ReturnType<typeof useAdminEvent>['data']>;

function stateFromEvent(event: LoadedEvent): FormState {
  return {
    title: event.title,
    startsAt: toLocalInput(event.startsAt),
    endsAt: toLocalInput(event.endsAt),
    timezone: event.timezone,
    venue: event.venue
      ? {
          mode: 'search',
          venueId: event.venue.id,
          venueNameRaw: event.venue.name,
          venueAddressRaw: '',
        }
      : emptyVenue(),
    venueRemoved: false,
    artists: event.artists.map((artist) => ({ id: artist.id, name: artist.name })),
    genreIds: event.genres.map((genre) => genre.id),
    description: event.description ?? '',
    imageUrl: event.imageUrl ?? '',
    status: event.status,
    ageRestriction: event.ageRestriction ?? '',
    doorTime: event.doorTime ?? '',
    reentryPolicy: event.reentryPolicy ?? '',
    bagPolicy: event.bagPolicy ?? '',
    prohibitedItems: event.prohibitedItems ?? '',
    dressCode: event.dressCode ?? '',
  };
}

/** A blank field is `null`: the server reads null as "clear" and undefined as "no change", and null equals an already-empty baseline. */
const orNull = (value: string): string | null => value.trim() || null;

/**
 * The comparable/sendable values for a form state. Baseline and current both go through this, so the
 * datetime inputs' minute precision and the trimming apply to both sides and an untouched field is
 * never dirty.
 */
function toFields(form: FormState): Fields {
  return {
    title: form.title.trim(),
    startsAt: toIso(form.startsAt) ?? '',
    endsAt: toIso(form.endsAt) ?? null,
    timezone: form.timezone.trim(),
    venueId: form.venue.mode === 'search' && form.venue.venueId ? form.venue.venueId : null,
    artistIds: form.artists.map((artist) => artist.id),
    genreIds: form.genreIds,
    description: orNull(form.description),
    imageUrl: orNull(form.imageUrl),
    status: form.status,
    ageRestriction: orNull(form.ageRestriction),
    doorTime: orNull(form.doorTime),
    reentryPolicy: orNull(form.reentryPolicy),
    bagPolicy: orNull(form.bagPolicy),
    prohibitedItems: orNull(form.prohibitedItems),
    dressCode: orNull(form.dressCode),
  };
}

/**
 * Edit-mode values. The server requires a valid timezone, so a blanked one means "leave it". A venue
 * search with nothing picked also means "leave it": the picker clears its id as soon as the admin types,
 * so only a pick (new id) or "Remove venue" changes the venue.
 */
function editFields(form: FormState, baseline: Fields): Fields {
  const fields = toFields(form);
  return {
    ...fields,
    timezone: fields.timezone || baseline.timezone,
    venueId: form.venueRemoved || fields.venueId !== null ? fields.venueId : baseline.venueId,
  };
}

/** The server's snapshot the edit is based on: its values for diffing, and its updatedAt for the stale check. */
interface Snapshot {
  id: string;
  updatedAt: string;
  fields: Fields;
}

/** The row's current updatedAt from a 409 STALE body, if present. */
function staleUpdatedAt(error: unknown): string | undefined {
  if (!(error instanceof ApiRequestError)) return undefined;
  const value = (error.details as { updatedAt?: unknown } | undefined)?.updatedAt;
  return typeof value === 'string' ? value : undefined;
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

/** Create (/admin/events/new) and edit (/admin/events/:id/edit) share one form. Edit keeps the loaded
 * snapshot as a baseline and sends only the fields the admin changed, plus the snapshot's updatedAt.
 * If the server rejects that as STALE (a sync or ticket-link refresh bumped the row), the form reloads,
 * keeps the admin's edits on top of the fresh values, and waits for a second explicit save. */
function AdminEventFormInner() {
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
  } = useAdminEvent(id);
  const { mutate: createEvent, isPending: isCreating, error: createError } = useCreateEvent();
  const {
    mutate: updateEvent,
    isPending: isUpdating,
    error: updateError,
  } = useUpdateEvent(id ?? '');
  const { data: hasOpenReports } = useEventHasOpenReport(id);

  const [form, setForm] = useState<FormState>(emptyForm);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [conflicts, setConflicts] = useState<FieldKey[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [isRebasing, setIsRebasing] = useState(false);
  const [clientError, setClientError] = useState<string | null>(null);

  // Seed once per event, from a fetch that happened after this mount (a cached copy from an earlier
  // visit could already be stale). Later refetches (window focus) must not overwrite what the admin is
  // typing; a stale save reloads explicitly in rebase().
  useEffect(() => {
    if (!existing || !isFetchedAfterMount || snapshot?.id === existing.id) return;
    const state = stateFromEvent(existing);
    setForm(state);
    setSnapshot({ id: existing.id, updatedAt: existing.updatedAt, fields: toFields(state) });
  }, [existing, isFetchedAfterMount, snapshot]);

  if (isEdit && !snapshot && !isLoadingExisting && !existing) {
    return (
      <RecordLoadFailed
        error={loadError}
        notFoundTitle="Event not found"
        loadErrorTitle="Couldn't load this event"
        onRetry={() => void refetchExisting()}
        isRetrying={isFetchingExisting}
      />
    );
  }
  if (isEdit && !snapshot) {
    return <LoadingSpinner size="lg" />;
  }

  const isPending = isCreating || isUpdating;
  const error = isEdit ? updateError : createError;

  function setField<K extends keyof FormState>(key: K, value: FormState[K]) {
    setForm((previous) => ({ ...previous, [key]: value }));
  }

  function fieldClass(key: FieldKey): string | undefined {
    return conflicts.includes(key) ? `${styles.field} ${styles.conflict}` : styles.field;
  }

  /** Reload the event, put the admin's pending edits back on top of it, and ask for a second save. */
  async function rebase(edited: FormState, base: Snapshot, serverUpdatedAt: string | undefined) {
    setIsRebasing(true);
    try {
      // refetch() does not throw: on failure it resolves with the cached (old) copy and isError set.
      // A copy that doesn't match the updatedAt the 409 reported is the old one too.
      const result = await refetchExisting();
      const fresh = result.data;
      const matches =
        serverUpdatedAt === undefined ||
        (fresh !== undefined &&
          new Date(fresh.updatedAt).getTime() === new Date(serverUpdatedAt).getTime());
      if (result.isError || !fresh || !matches) {
        setClientError(
          "Couldn't load the latest version of this event. Your edits are kept; try saving again.",
        );
        return;
      }
      const freshState = stateFromEvent(fresh);
      const freshFields = toFields(freshState);
      const mine = diffAgainstBaseline(base.fields, editFields(edited, base.fields), DIFF_OPTIONS);
      const clashing = conflictingFields(mine, base.fields, freshFields, DIFF_OPTIONS);

      let next = freshState;
      for (const key of Object.keys(mine) as FieldKey[]) {
        const stateKey = STATE_KEY[key] ?? (key as keyof FormState);
        next = { ...next, [stateKey]: edited[stateKey] };
      }
      if (mine.venueId !== undefined) next = { ...next, venueRemoved: edited.venueRemoved };
      setForm(next);
      setSnapshot({ id: fresh.id, updatedAt: fresh.updatedAt, fields: freshFields });
      setConflicts(clashing);
      setNotice(
        'This event changed since you opened it (a sync or another admin). Your edits are kept on top of the latest version. Review them, then save again.' +
          (clashing.length > 0
            ? ` Also changed on the server, and highlighted: ${clashing.map((key) => FIELD_LABELS[key]).join(', ')}. Saving replaces the server's value with yours.`
            : ''),
      );
    } finally {
      setIsRebasing(false);
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setClientError(null);
    setNotice(null);
    setConflicts([]);

    const fields = toFields(form);
    if (!fields.startsAt) {
      setClientError('Start date and time is required.');
      return;
    }

    if (isEdit && snapshot) {
      // A cleared field is `null` in `current`, so it appears in the diff as `null` (not omitted, which
      // the server reads as "no change").
      const dirty = diffAgainstBaseline(
        snapshot.fields,
        editFields(form, snapshot.fields),
        DIFF_OPTIONS,
      );
      if (Object.keys(dirty).length === 0) {
        setClientError('No changes to save.');
        return;
      }
      const edited = form;
      const base = snapshot;
      updateEvent(
        // The dirty keys are a subset of UpdateAdminEventInput's keys (see FieldKey).
        { ...dirty, expectedUpdatedAt: base.updatedAt } as UpdateAdminEventInput,
        {
          onSuccess: () => navigate('/admin/events'),
          onError: (err) => {
            if (isStaleConflict(err)) void rebase(edited, base, staleUpdatedAt(err));
          },
        },
      );
    } else {
      const venueId = typeof fields.venueId === 'string' ? fields.venueId : undefined;
      const input: CreateAdminEventInput = {
        title: form.title,
        startsAt: fields.startsAt as string,
        endsAt: (fields.endsAt as string | null) ?? undefined,
        // Blank is omitted: the server uses the venue's timezone.
        timezone: fields.timezone ? (fields.timezone as string) : undefined,
        venueId,
        artistIds: form.artists.map((artist) => artist.id),
        genreIds: form.genreIds,
        description: form.description.trim() || undefined,
        imageUrl: form.imageUrl.trim() || undefined,
        ageRestriction: form.ageRestriction.trim() || undefined,
        doorTime: form.doorTime.trim() || undefined,
        reentryPolicy: form.reentryPolicy.trim() || undefined,
        bagPolicy: form.bagPolicy.trim() || undefined,
        prohibitedItems: form.prohibitedItems.trim() || undefined,
        dressCode: form.dressCode.trim() || undefined,
        status: form.status === 'PUBLISHED' ? 'PUBLISHED' : 'DRAFT',
      };
      createEvent(input, { onSuccess: () => navigate('/admin/events') });
    }
  }

  const apiFieldErrors =
    error instanceof ApiRequestError && error.code === 'VALIDATION_ERROR'
      ? fieldErrors(error.details)
      : [];

  return (
    <div className={styles.page}>
      <h1 className={styles.title}>{isEdit ? 'Edit Event' : 'Create Event'}</h1>
      {isEdit && id && hasOpenReports === true && (
        <p className={styles.notice} role="status">
          This listing has open reports.{' '}
          <Link to={`/admin/reports/${id.toLowerCase()}`}>Review them</Link>
        </p>
      )}
      <form className={styles.form} onSubmit={handleSubmit} noValidate>
        <fieldset className={styles.fields} disabled={isPending || isRebasing}>
          <div className={fieldClass('title')}>
            <label htmlFor="title">Title</label>
            <input
              id="title"
              type="text"
              maxLength={MAX_TITLE_LENGTH}
              value={form.title}
              onChange={(event) => setField('title', event.target.value)}
              required
            />
          </div>

          <div className={styles.row}>
            <div className={fieldClass('startsAt')}>
              <label htmlFor="startsAt">Starts at</label>
              <input
                id="startsAt"
                type="datetime-local"
                value={form.startsAt}
                onChange={(event) => setField('startsAt', event.target.value)}
                required
              />
            </div>
            <div className={fieldClass('endsAt')}>
              <label htmlFor="endsAt">Ends at</label>
              <input
                id="endsAt"
                type="datetime-local"
                value={form.endsAt}
                onChange={(event) => setField('endsAt', event.target.value)}
              />
            </div>
            <div className={fieldClass('timezone')}>
              <label htmlFor="timezone">Timezone (IANA)</label>
              <input
                id="timezone"
                type="text"
                placeholder={isEdit ? undefined : "Use the venue's timezone"}
                value={form.timezone}
                onChange={(event) => setField('timezone', event.target.value)}
              />
              <small>
                {isEdit
                  ? 'Leave blank to keep the current timezone.'
                  : "Leave blank to use the venue's timezone."}
              </small>
            </div>
          </div>

          <div className={fieldClass('venueId')}>
            <label>Venue</label>
            <VenuePicker
              value={form.venue}
              allowManual={false}
              onChange={(venue) =>
                setForm((previous) => ({
                  ...previous,
                  venue,
                  venueRemoved: venue.venueId ? false : previous.venueRemoved,
                }))
              }
            />
            {isEdit && snapshot?.fields.venueId && !form.venueRemoved && (
              <button
                type="button"
                className={styles.linkButton}
                onClick={() =>
                  setForm((previous) => ({ ...previous, venue: emptyVenue(), venueRemoved: true }))
                }
              >
                Remove venue
              </button>
            )}
            {form.venueRemoved && <small>The venue will be removed when you save.</small>}
          </div>

          <div className={fieldClass('artistIds')}>
            <label>Artists</label>
            <AdminArtistPicker
              selected={form.artists}
              onChange={(artists) => setField('artists', artists)}
            />
          </div>

          <div className={fieldClass('genreIds')}>
            <label>Genres</label>
            <AdminGenrePicker
              selectedIds={form.genreIds}
              onChange={(genreIds) => setField('genreIds', genreIds)}
            />
          </div>

          <div className={fieldClass('description')}>
            <label htmlFor="description">Description</label>
            <textarea
              id="description"
              maxLength={MAX_DESCRIPTION_LENGTH}
              rows={5}
              value={form.description}
              onChange={(event) => setField('description', event.target.value)}
            />
          </div>

          <div className={fieldClass('imageUrl')}>
            <label htmlFor="imageUrl">Image URL</label>
            <input
              id="imageUrl"
              type="url"
              value={form.imageUrl}
              onChange={(event) => setField('imageUrl', event.target.value)}
            />
          </div>

          <div className={fieldClass('status')}>
            <label htmlFor="status">Status</label>
            <select
              id="status"
              value={form.status}
              onChange={(event) => setField('status', event.target.value as EventStatus)}
            >
              {(isEdit ? EDIT_STATUSES : CREATE_STATUSES).map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
          </div>

          <div className={styles.row}>
            <div className={fieldClass('ageRestriction')}>
              <label htmlFor="ageRestriction">Age restriction</label>
              <input
                id="ageRestriction"
                type="text"
                maxLength={MAX_AGE_RESTRICTION_LENGTH}
                list="age-restriction-options"
                placeholder="e.g. 18+, 21+, All Ages"
                value={form.ageRestriction}
                onChange={(event) => setField('ageRestriction', event.target.value)}
              />
              <datalist id="age-restriction-options">
                {AGE_OPTIONS.map((option) => (
                  <option key={option} value={option} />
                ))}
              </datalist>
            </div>
            <div className={fieldClass('doorTime')}>
              <label htmlFor="doorTime">Door time (HH:MM)</label>
              <input
                id="doorTime"
                type="text"
                placeholder="22:00"
                value={form.doorTime}
                onChange={(event) => setField('doorTime', event.target.value)}
              />
            </div>
          </div>

          <div className={fieldClass('reentryPolicy')}>
            <label htmlFor="reentryPolicy">Re-entry policy</label>
            <textarea
              id="reentryPolicy"
              rows={2}
              value={form.reentryPolicy}
              onChange={(event) => setField('reentryPolicy', event.target.value)}
            />
          </div>

          <div className={fieldClass('bagPolicy')}>
            <label htmlFor="bagPolicy">Bag policy</label>
            <textarea
              id="bagPolicy"
              rows={2}
              value={form.bagPolicy}
              onChange={(event) => setField('bagPolicy', event.target.value)}
            />
          </div>

          <div className={fieldClass('prohibitedItems')}>
            <label htmlFor="prohibitedItems">Prohibited items</label>
            <textarea
              id="prohibitedItems"
              rows={2}
              value={form.prohibitedItems}
              onChange={(event) => setField('prohibitedItems', event.target.value)}
            />
          </div>

          <div className={fieldClass('dressCode')}>
            <label htmlFor="dressCode">Dress code</label>
            <textarea
              id="dressCode"
              rows={2}
              value={form.dressCode}
              onChange={(event) => setField('dressCode', event.target.value)}
            />
          </div>
        </fieldset>

        {notice && (
          <p className={styles.notice} role="status">
            {notice}
          </p>
        )}
        {clientError && <p className={styles.error}>{clientError}</p>}
        {error &&
          !isStaleConflict(error) &&
          !(error instanceof ApiRequestError && error.code === 'VALIDATION_ERROR') && (
            <p className={styles.error}>
              {error instanceof ApiRequestError ? error.message : 'Something went wrong.'}
            </p>
          )}
        {apiFieldErrors.length > 0 && (
          <ul className={styles.error}>
            {apiFieldErrors.map((message) => (
              <li key={message}>{message}</li>
            ))}
          </ul>
        )}

        <button type="submit" className={styles.submitButton} disabled={isPending || isRebasing}>
          {isPending || isRebasing ? 'Saving...' : isEdit ? 'Save changes' : 'Create event'}
        </button>
      </form>
    </div>
  );
}

/** The route element. Keyed by the URL id, so moving between /new and different events remounts the form
 * and no edits, baseline or in-flight state carry over. A malformed id never reaches the API. */
export default function AdminEventForm() {
  const { id } = useParams<{ id: string }>();
  if (id !== undefined && !isUuid(id)) {
    return <EmptyState title="Event not found" description="That is not a valid event id." />;
  }
  return <AdminEventFormInner key={id?.toLowerCase() ?? 'new'} />;
}
