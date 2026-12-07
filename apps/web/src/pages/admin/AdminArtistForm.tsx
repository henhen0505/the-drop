import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import type {
  AdminArtistDetail,
  CreateAdminArtistInput,
  LockableArtistField,
  UpdateAdminArtistInput,
} from '@the-drop/types';
import { AdminGenrePicker } from '../../components/admin/AdminGenrePicker';
import { FieldSourceBadge } from '../../components/admin/FieldSourceBadge';
import {
  LOCKABLE_FIELD_LABELS,
  lockableFieldLabel,
} from '../../components/admin/lockable-artist-fields';
import { RecordLoadFailed } from '../../components/admin/RecordLoadFailed';
import { ExternalLink } from '../../components/ui/ExternalLink';
import { LoadingSpinner } from '../../components/ui/LoadingSpinner';
import {
  duplicateMatches,
  uniqueConflictField,
  useAdminArtist,
  useCreateArtist,
  useRefreshArtistFromSpotify,
  useUpdateArtist,
} from '../../hooks/admin/useAdminArtists';
import { ApiRequestError, isRetryableConflict, isStaleConflict } from '../../services/api';
import {
  conflictingFields,
  diffAgainstBaseline,
  valuesEqual,
  type FieldValue,
} from '../../utils/dirty-fields';
import { safeHttpUrl } from '../../utils/safe-url';
import styles from './AdminArtistForm.module.css';

const MAX_NAME_LENGTH = 200;
const MAX_BIO_LENGTH = 10000;

/** The form's raw input state. */
interface FormState {
  name: string;
  slug: string;
  bio: string;
  imageUrl: string;
  spotifyId: string;
  musicbrainzId: string;
  spotifyUrl: string;
  soundcloudUrl: string;
  appleMusicUrl: string;
  genreIds: string[];
}

/** Field names as the API knows them (the keys of UpdateAdminArtistInput that the form edits). */
type FieldKey = keyof FormState;
type TextKey = Exclude<FieldKey, 'genreIds'>;
type Fields = Record<FieldKey, FieldValue>;

const FIELD_LABELS: Record<FieldKey, string> = {
  name: LOCKABLE_FIELD_LABELS.name,
  slug: 'Slug',
  bio: LOCKABLE_FIELD_LABELS.bio,
  imageUrl: LOCKABLE_FIELD_LABELS.imageUrl,
  spotifyId: 'Spotify ID',
  musicbrainzId: LOCKABLE_FIELD_LABELS.musicbrainzId,
  spotifyUrl: LOCKABLE_FIELD_LABELS.spotifyUrl,
  soundcloudUrl: LOCKABLE_FIELD_LABELS.soundcloudUrl,
  appleMusicUrl: LOCKABLE_FIELD_LABELS.appleMusicUrl,
  genreIds: LOCKABLE_FIELD_LABELS.genres,
};

/** The lockable field behind each form field. slug and spotifyId are not lockable. */
const LOCKABLE_OF: Partial<Record<FieldKey, LockableArtistField>> = {
  name: 'name',
  bio: 'bio',
  imageUrl: 'imageUrl',
  musicbrainzId: 'musicbrainzId',
  spotifyUrl: 'spotifyUrl',
  soundcloudUrl: 'soundcloudUrl',
  appleMusicUrl: 'appleMusicUrl',
  genreIds: 'genres',
};

const FORM_KEY_OF: Record<LockableArtistField, FieldKey> = {
  name: 'name',
  bio: 'bio',
  imageUrl: 'imageUrl',
  spotifyUrl: 'spotifyUrl',
  soundcloudUrl: 'soundcloudUrl',
  appleMusicUrl: 'appleMusicUrl',
  musicbrainzId: 'musicbrainzId',
  genres: 'genreIds',
};

// Genres are a set; the order of the picked ids carries no meaning.
const DIFF_OPTIONS = { setFields: ['genreIds'] as FieldKey[] };

function emptyForm(): FormState {
  return {
    name: '',
    slug: '',
    bio: '',
    imageUrl: '',
    spotifyId: '',
    musicbrainzId: '',
    spotifyUrl: '',
    soundcloudUrl: '',
    appleMusicUrl: '',
    genreIds: [],
  };
}

function stateFromArtist(artist: AdminArtistDetail): FormState {
  return {
    name: artist.name,
    slug: artist.slug,
    bio: artist.bio ?? '',
    imageUrl: artist.imageUrl ?? '',
    spotifyId: artist.spotifyId ?? '',
    musicbrainzId: artist.musicbrainzId ?? '',
    spotifyUrl: artist.spotifyUrl ?? '',
    soundcloudUrl: artist.soundcloudUrl ?? '',
    appleMusicUrl: artist.appleMusicUrl ?? '',
    genreIds: artist.genres.map((genre) => genre.id),
  };
}

/** A blank field is `null`: the server reads null as "clear" and undefined as "no change". */
const orNull = (value: string): string | null => value.trim() || null;

/**
 * The comparable/sendable values for a form state. Baseline and current both go through this, so
 * trimming applies to both sides and an untouched field is never dirty. The server stores a
 * MusicBrainz id in lower case, so a case-only edit is not a change.
 */
function toFields(form: FormState): Fields {
  return {
    name: form.name.trim(),
    slug: form.slug.trim(),
    bio: orNull(form.bio),
    imageUrl: orNull(form.imageUrl),
    spotifyId: orNull(form.spotifyId),
    musicbrainzId: orNull(form.musicbrainzId)?.toLowerCase() ?? null,
    spotifyUrl: orNull(form.spotifyUrl),
    soundcloudUrl: orNull(form.soundcloudUrl),
    appleMusicUrl: orNull(form.appleMusicUrl),
    genreIds: form.genreIds,
  };
}

/** Edit-mode values. The server needs a slug, so a blanked one means "leave it". */
function editFields(form: FormState, baseline: Fields): Fields {
  const fields = toFields(form);
  return { ...fields, slug: fields.slug || baseline.slug };
}

/** The server's snapshot the edit is based on. `artist.updatedAt` is an opaque token: it is sent
 * back unchanged as `expectedUpdatedAt` and never parsed (it carries microseconds a Date would drop). */
interface Snapshot {
  artist: AdminArtistDetail;
  fields: Fields;
}

function makeSnapshot(artist: AdminArtistDetail): Snapshot {
  return { artist, fields: toFields(stateFromArtist(artist)) };
}

/** Locked fields the admin ticked "Hand back to sync" on and has not also edited. */
function effectiveUnlock(
  handBack: readonly LockableArtistField[],
  dirty: Partial<Record<FieldKey, FieldValue>>,
  locked: readonly LockableArtistField[],
): LockableArtistField[] {
  return handBack.filter((field) => locked.includes(field) && !(FORM_KEY_OF[field] in dirty));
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

function refreshErrorMessage(error: unknown): string {
  if (uniqueConflictField(error) === 'musicbrainzId') {
    return "Couldn't refresh: this artist's MusicBrainz match is already linked to another artist. Correct or clear the MusicBrainz ID on one of them, then try again.";
  }
  if (isRetryableConflict(error)) {
    return 'Another change to the catalog is in progress. Wait a moment, then try the refresh again.';
  }
  if (error instanceof ApiRequestError) return `Couldn't refresh: ${error.message}`;
  return "Couldn't refresh. Try again.";
}

/** Create (/admin/artists/new) and edit (/admin/artists/:id/edit) share one form. Edit keeps the loaded
 * snapshot as a baseline and sends only the fields the admin changed, plus the snapshot's updatedAt. A
 * 409 STALE (a refresh, a follow, another admin) reloads the artist, keeps the admin's edits on top of it,
 * and waits for a second explicit save. */
function AdminArtistFormInner() {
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
  } = useAdminArtist(id);
  const {
    mutate: createArtist,
    isPending: isCreating,
    error: createError,
    reset: resetCreate,
  } = useCreateArtist();
  const {
    mutate: updateArtist,
    isPending: isUpdating,
    error: updateError,
    reset: resetUpdate,
  } = useUpdateArtist(id ?? '');
  const { mutateAsync: refreshArtist } = useRefreshArtistFromSpotify();

  const [form, setForm] = useState<FormState>(emptyForm);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [handBack, setHandBack] = useState<LockableArtistField[]>([]);
  const [conflicts, setConflicts] = useState<FieldKey[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [isRebasing, setIsRebasing] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [refreshMessage, setRefreshMessage] = useState<{
    error: boolean;
    text: string;
    artistId?: string;
  } | null>(null);
  const [clientError, setClientError] = useState<string | null>(null);
  // isPending only renders a tick after mutate(); these block a second submit/refresh in that gap.
  // Each is cleared by its own call's settlement, so a fast error response can't leave it stuck.
  const submitting = useRef(false);
  const refreshing = useRef(false);

  // Seed once per mount (the route keys the form by id), from a fetch that happened after this mount (a
  // cached copy from an earlier visit could already be stale). Later refetches (window focus) must not
  // overwrite what the admin is typing; a stale save and a refresh reload explicitly.
  useEffect(() => {
    if (!existing || !isFetchedAfterMount || snapshot) return;
    setForm(stateFromArtist(existing));
    setSnapshot(makeSnapshot(existing));
  }, [existing, isFetchedAfterMount, snapshot]);

  if (isEdit && !snapshot && !isLoadingExisting && !existing) {
    return (
      <RecordLoadFailed
        error={loadError}
        notFoundTitle="Artist not found"
        loadErrorTitle="Couldn't load this artist"
        onRetry={() => void refetchExisting()}
        isRetrying={isFetchingExisting}
      />
    );
  }
  if (isEdit && !snapshot) {
    return <LoadingSpinner size="lg" />;
  }

  const isPending = isCreating || isUpdating;
  const isBusy = isPending || isRebasing || isRefreshing;
  const error = isEdit ? updateError : createError;
  const duplicates = duplicateMatches(error);

  // Edit mode: what the admin has changed so far.
  const dirty =
    isEdit && snapshot
      ? diffAgainstBaseline(snapshot.fields, editFields(form, snapshot.fields), DIFF_OPTIONS)
      : {};
  const unlock = snapshot ? effectiveUnlock(handBack, dirty, snapshot.artist.lockedFields) : [];
  const hasUnsavedEdits = Object.keys(dirty).length > 0 || unlock.length > 0;
  const savedSpotifyId = snapshot?.fields.spotifyId;

  function setField<K extends keyof FormState>(key: K, value: FormState[K]) {
    setForm((previous) => ({ ...previous, [key]: value }));
    // A changed name or slug makes the duplicate warning, and its "anyway" button, obsolete.
    if (key === 'name' || key === 'slug') {
      resetCreate();
      resetUpdate();
    }
  }

  function fieldClass(key: FieldKey): string | undefined {
    return conflicts.includes(key) ? `${styles.field} ${styles.conflict}` : styles.field;
  }

  /** Reload the artist, put the admin's pending edits back on top of it, and ask for a second save. */
  async function rebase(edited: FormState, base: Snapshot, editedHandBack: LockableArtistField[]) {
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
        fresh.id !== base.artist.id ||
        fresh.updatedAt === base.artist.updatedAt
      ) {
        setClientError(
          "Couldn't load the latest version of this artist. Your edits are kept; try saving again.",
        );
        return;
      }
      const freshState = stateFromArtist(fresh);
      const freshFields = toFields(freshState);
      const mine = diffAgainstBaseline(base.fields, editFields(edited, base.fields), DIFF_OPTIONS);
      const clashing = conflictingFields(mine, base.fields, freshFields, DIFF_OPTIONS);

      let next = freshState;
      for (const key of Object.keys(mine) as FieldKey[]) {
        next = { ...next, [key]: edited[key] };
      }
      setForm(next);
      setSnapshot({ artist: fresh, fields: freshFields });
      // A hand-back is a decision about the value the admin saw. If the field's value or owner moved
      // since, ticking it would silently drop someone else's lock: untick it and say so.
      const keptHandBack: LockableArtistField[] = [];
      const droppedHandBack: LockableArtistField[] = [];
      for (const field of editedHandBack) {
        const key = FORM_KEY_OF[field];
        const moved =
          !fresh.lockedFields.includes(field) ||
          base.artist.fieldProvenance[field] !== fresh.fieldProvenance[field] ||
          !valuesEqual(base.fields[key], freshFields[key], key === 'genreIds' ? 'set' : 'ordered');
        (moved ? droppedHandBack : keptHandBack).push(field);
      }
      setHandBack(keptHandBack);
      setConflicts(clashing);
      setNotice(
        'This artist changed since you opened it (a refresh, a follower, or another admin). Your edits are kept on top of the latest version. Review them, then save again.' +
          (clashing.length > 0
            ? ` Also changed on the server, and highlighted: ${clashing.map((key) => FIELD_LABELS[key]).join(', ')}. Saving replaces the server's value with yours.`
            : '') +
          (droppedHandBack.length > 0
            ? ` "Hand back to sync" was cleared for ${droppedHandBack.map((field) => LOCKABLE_FIELD_LABELS[field]).join(', ')} because it changed on the server. Tick it again if you still want to.`
            : ''),
      );
    } finally {
      setIsRebasing(false);
    }
  }

  function submit(confirmDuplicate: boolean) {
    if (isBusy || submitting.current) return;
    setClientError(null);
    setNotice(null);
    setConflicts([]);
    setRefreshMessage(null);

    const fields = toFields(form);
    if (!fields.name) {
      setClientError('Name is required.');
      return;
    }

    if (isEdit && snapshot) {
      // A cleared field is `null` in the diff (not omitted, which the server reads as "no change").
      // Only changed fields are sent: the server picks its row-lock strength from the body, so an
      // unchanged slug, spotifyId or musicbrainzId must not be in it.
      if (!hasUnsavedEdits) {
        setClientError('No changes to save.');
        return;
      }
      const edited = form;
      const base = snapshot;
      const editedHandBack = handBack;
      submitting.current = true;
      updateArtist(
        // The dirty keys are a subset of UpdateAdminArtistInput's keys (see FieldKey).
        {
          ...dirty,
          ...(unlock.length > 0 ? { unlockFields: unlock } : {}),
          ...(confirmDuplicate ? { confirmDuplicateName: true } : {}),
          expectedUpdatedAt: base.artist.updatedAt,
        } as UpdateAdminArtistInput,
        {
          onSuccess: () => navigate('/admin/artists'),
          onError: (err) => {
            if (isStaleConflict(err)) void rebase(edited, base, editedHandBack);
          },
          onSettled: () => {
            submitting.current = false;
          },
        },
      );
      return;
    }

    // Create omits blanks: the server stamps ADMIN on every field it receives.
    const input: CreateAdminArtistInput = { name: fields.name as string };
    const optional = {
      slug: fields.slug,
      bio: fields.bio,
      imageUrl: fields.imageUrl,
      spotifyId: fields.spotifyId,
      musicbrainzId: fields.musicbrainzId,
      spotifyUrl: fields.spotifyUrl,
      soundcloudUrl: fields.soundcloudUrl,
      appleMusicUrl: fields.appleMusicUrl,
    };
    for (const [key, value] of Object.entries(optional)) {
      if (typeof value === 'string' && value !== '') {
        (input as unknown as Record<string, unknown>)[key] = value;
      }
    }
    if (form.genreIds.length > 0) input.genreIds = form.genreIds;
    if (confirmDuplicate) input.confirmDuplicateName = true;
    submitting.current = true;
    createArtist(input, {
      onSuccess: () => navigate('/admin/artists'),
      onSettled: () => {
        submitting.current = false;
      },
    });
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    submit(false);
  }

  /** Re-pull the linked Spotify profile, reload the artist, and reset the baseline to what came back. */
  async function handleRefresh() {
    if (!snapshot || hasUnsavedEdits || refreshing.current || typeof savedSpotifyId !== 'string') {
      return;
    }
    refreshing.current = true;
    setIsRefreshing(true);
    setRefreshMessage(null);
    setClientError(null);
    setNotice(null);
    setConflicts([]);
    try {
      const result = await refreshArtist(savedSpotifyId);
      // The endpoint is keyed by Spotify id, not artist id: if the id moved or no row holds it any more,
      // it creates or refreshes some other artist. Don't present that as this artist's refresh.
      if (result.isNew || result.artistId.toLowerCase() !== snapshot.artist.id.toLowerCase()) {
        setRefreshMessage({
          error: true,
          text: `Spotify ID ${savedSpotifyId} no longer belongs to this artist; the refresh ${result.isNew ? 'created a new artist' : 'updated a different artist'} instead. This artist was not refreshed.`,
          artistId: result.artistId,
        });
        return;
      }
      const reloaded = await refetchExisting();
      const fresh = reloaded.data;
      if (reloaded.isError || !fresh) {
        setRefreshMessage({
          error: true,
          text: "Refreshed from Spotify, but couldn't reload the artist. Reload this page before editing.",
        });
        return;
      }
      setForm(stateFromArtist(fresh));
      setSnapshot(makeSnapshot(fresh));
      setHandBack([]);
      const skipped = result.skippedLocked ?? [];
      setRefreshMessage({
        error: false,
        text:
          'Refreshed from Spotify.' +
          (skipped.length > 0
            ? ` Left alone because they are admin-owned: ${skipped.map(lockableFieldLabel).join(', ')}.`
            : ''),
      });
    } catch (err) {
      setRefreshMessage({ error: true, text: refreshErrorMessage(err) });
    } finally {
      refreshing.current = false;
      setIsRefreshing(false);
    }
  }

  function toggleHandBack(field: LockableArtistField, checked: boolean) {
    setHandBack((previous) =>
      checked
        ? [...previous.filter((item) => item !== field), field]
        : previous.filter((item) => item !== field),
    );
  }

  function badgeFor(key: FieldKey) {
    const lockable = LOCKABLE_OF[key];
    if (!isEdit || !snapshot || !lockable) return null;
    return (
      <FieldSourceBadge
        label={FIELD_LABELS[key]}
        locked={snapshot.artist.lockedFields.includes(lockable)}
        source={snapshot.artist.fieldProvenance[lockable]}
        handBack={handBack.includes(lockable)}
        handBackDisabled={key in dirty}
        onHandBackChange={(checked) => toggleHandBack(lockable, checked)}
      />
    );
  }

  function textField(
    key: TextKey,
    options: { type?: 'text' | 'url'; multiline?: boolean; maxLength?: number; hint?: string } = {},
  ) {
    const inputId = `artist-${key}`;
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
          <textarea rows={5} {...common} />
        ) : (
          <input type={options.type ?? 'text'} {...common} />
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
  const artist = snapshot?.artist;

  return (
    <div className={styles.page}>
      <h1 className={styles.title}>{isEdit ? 'Edit Artist' : 'Create Artist'}</h1>

      {isEdit && artist && (
        <section className={styles.meta} aria-label="Artist details">
          <span>Last.fm ID: {artist.lastfmId ?? '-'}</span>
          <span>Followers: {artist.followerCount}</span>
          <span>Events: {artist.eventCount}</span>
          <span>Upcoming: {artist.upcomingEventCount}</span>
          <span>Last verified: {formatDate(artist.lastVerifiedAt)}</span>
          {[artist.spotifyUrl, artist.soundcloudUrl, artist.appleMusicUrl].map(
            (url) => url && <ExternalLink key={url} url={url} className={styles.link} />,
          )}
        </section>
      )}

      {!isEdit && (
        <p className={styles.help}>
          Every field you fill in is owned by you, so a Spotify refresh will not change it. Fields
          you leave blank are filled from Spotify on the next refresh.
        </p>
      )}

      {isEdit && (
        <div className={styles.refreshBox}>
          {typeof savedSpotifyId === 'string' ? (
            <>
              <button
                type="button"
                className={styles.secondaryButton}
                onClick={() => void handleRefresh()}
                disabled={hasUnsavedEdits || isBusy}
                title={hasUnsavedEdits ? 'Save or discard your edits first' : undefined}
              >
                {isRefreshing ? 'Refreshing...' : 'Refresh from Spotify'}
              </button>
              {hasUnsavedEdits && (
                <small>Save your edits before refreshing, so the two can't mix.</small>
              )}
            </>
          ) : (
            <small>Set a Spotify ID and save to enable "Refresh from Spotify".</small>
          )}
          {refreshMessage && (
            <p
              className={refreshMessage.error ? styles.error : styles.notice}
              role={refreshMessage.error ? 'alert' : 'status'}
            >
              {refreshMessage.text}
              {refreshMessage.artistId && (
                <>
                  {' '}
                  <Link to={`/admin/artists/${refreshMessage.artistId}/edit`}>
                    Open that artist
                  </Link>
                </>
              )}
            </p>
          )}
        </div>
      )}

      <form className={styles.form} onSubmit={handleSubmit} noValidate>
        <fieldset className={styles.fields} disabled={isBusy}>
          {textField('name', { maxLength: MAX_NAME_LENGTH })}
          {textField('slug', {
            hint: isEdit
              ? 'Leave blank to keep the current slug.'
              : 'Leave blank to generate one from the name.',
          })}
          {textField('bio', { multiline: true, maxLength: MAX_BIO_LENGTH })}
          {textField('imageUrl', { type: 'url' })}
          {imagePreview && (
            <img
              className={styles.preview}
              src={imagePreview}
              alt="Artist preview"
              referrerPolicy="no-referrer"
            />
          )}
          {textField('spotifyId', {
            hint: "The 22-character id from the artist's Spotify link.",
          })}
          {textField('musicbrainzId')}
          {textField('spotifyUrl', { type: 'url' })}
          {textField('soundcloudUrl', { type: 'url' })}
          {textField('appleMusicUrl', { type: 'url' })}

          <div className={fieldClass('genreIds')}>
            <div className={styles.labelRow}>
              <span className={styles.groupLabel}>{FIELD_LABELS.genreIds}</span>
              {badgeFor('genreIds')}
            </div>
            <AdminGenrePicker
              selectedIds={form.genreIds}
              onChange={(genreIds) => setField('genreIds', genreIds)}
            />
          </div>
        </fieldset>

        {notice && (
          <p className={styles.notice} role="status">
            {notice}
          </p>
        )}
        {clientError && <p className={styles.error}>{clientError}</p>}
        {duplicates && (
          <div className={styles.warning} role="alert">
            <p>Another artist already has this name:</p>
            <ul>
              {duplicates.map((match) => (
                <li key={match.id}>
                  {match.name}
                  {match.slug ? ` (${match.slug})` : ''}
                  {match.spotifyId ? ` - Spotify ${match.spotifyId}` : ''}
                </li>
              ))}
            </ul>
            <button
              type="button"
              className={styles.secondaryButton}
              onClick={() => submit(true)}
              disabled={isBusy}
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

        <button type="submit" className={styles.submitButton} disabled={isBusy}>
          {isPending || isRebasing ? 'Saving...' : isEdit ? 'Save changes' : 'Create artist'}
        </button>
      </form>
    </div>
  );
}

/** The route element. Keyed by the URL id, so moving between /new and different artists remounts the form
 * and no edits, baseline or in-flight state carry over from one artist to another. */
export default function AdminArtistForm() {
  const { id } = useParams<{ id: string }>();
  return <AdminArtistFormInner key={id ?? 'new'} />;
}
