import type {
  ConfidenceLevel,
  DedupMatchStatus,
  EventStatus,
  NotificationType,
  PromoterApplicationStatus,
  ReportReason,
  ReportResolution,
  ReportStatus,
  SourceType,
  SubmissionStatus,
  UserEventState,
  UserRole,
  VendorClassification,
} from './enums';

/**
 * Full user profile, as returned by GET/PATCH /users/me
 * (apps/api/src/modules/users/user.service.ts ProfileResponse).
 */
export interface User {
  id: string;
  email: string;
  displayName: string;
  role: UserRole;
  avatarUrl: string | null;
  preferredCity: string | null;
  preferredState: string | null;
  travelRadiusKm: number | null;
  priceMin: number | null; // cents
  priceMax: number | null; // cents
  emailVerified: boolean;
  createdAt: string;
}

/**
 * Minimal user shape returned by the auth endpoints (login/register/refresh/google)
 * (apps/api/src/modules/auth/auth.service.ts AuthUser).
 */
export interface AuthUser {
  id: string;
  email: string;
  displayName: string;
  role: UserRole;
  avatarUrl: string | null;
}

// --- Genre (apps/api/src/modules/genres/genre.service.ts GenreNode) ---
export interface GenreSummary {
  id: string;
  name: string;
}

export interface GenreDetail extends GenreSummary {
  slug: string;
}

export interface GenreNode extends GenreDetail {
  children: GenreNode[];
}

// --- Venue (embedded in events; apps/api/src/modules/events/event.service.ts
// EventVenueSummary/EventVenueDetail) ---
export interface VenueSummary {
  id: string;
  name: string;
  slug: string;
  city: string;
  state: string | null;
}

export interface VenueDetail extends VenueSummary {
  address: string | null;
  latitude: number | null;
  longitude: number | null;
  capacity: number | null;
  typicalAgeRestriction: string | null;
}

// --- Venue (standalone list item, for search results etc -- full profile
// page is Phase 3; apps/api/src/modules/venues/venue.service.ts VenueListItem) ---
export interface VenueListItem {
  id: string;
  name: string;
  slug: string;
  city: string;
  state: string | null;
  country: string;
  imageUrl: string | null;
  venueType: string | null;
  capacity: number | null;
}

// --- Artist (apps/api/src/modules/events/event.service.ts
// EventArtistSummary/EventArtistDetail) ---
export interface ArtistSummary {
  id: string;
  name: string;
  slug: string;
  imageUrl: string | null;
  isHeadliner: boolean;
}

export interface ArtistDetail extends ArtistSummary {
  genres: GenreDetail[];
}

// --- Ticket Link (apps/api/src/db/schema/ticket-links.ts,
// apps/api/src/modules/events/event.service.ts TicketLinkSummary) ---
export interface TicketLink {
  id: string;
  vendorName: string;
  vendorClassification: VendorClassification;
  url: string;
  affiliateUrl: string | null;
  priceMinCents: number | null;
  priceMaxCents: number | null;
  currency: string;
  ticketType: string | null;
  feesKnown: boolean;
  lastCheckedAt: string | null;
  ftcDisclosure: string | null;
}

// --- Event Source (apps/api/src/modules/events/event.service.ts EventSourceSummary) ---
export interface EventSource {
  sourceType: SourceType;
  sourceUrl: string | null;
  lastSyncedAt: string;
  confidence: ConfidenceLevel;
}

// --- Event List Item (apps/api/src/modules/events/event.service.ts EventListItem) ---
export interface EventListItem {
  id: string;
  title: string;
  slug: string;
  imageUrl: string | null;
  startsAt: string;
  endsAt: string | null;
  timezone: string;
  venue: VenueSummary | null;
  artists: ArtistSummary[];
  genres: GenreSummary[];
  minPriceCents: number | null;
  status: string;
  ageRestriction: string | null;
  artistCount: number;
  userState: string | null;
  recommendationScore: number | null;
}

// --- Event Detail (apps/api/src/modules/events/event.service.ts EventDetail) ---
export interface EventDetail {
  id: string;
  title: string;
  slug: string;
  description: string | null;
  imageUrl: string | null;
  startsAt: string;
  endsAt: string | null;
  timezone: string;
  venue: VenueDetail | null;
  artists: ArtistDetail[];
  genres: GenreDetail[];
  ticketLinks: TicketLink[];
  sources: EventSource[];
  status: string;
  ageRestriction: string | null;
  doorTime: string | null;
  reentryPolicy: string | null;
  bagPolicy: string | null;
  prohibitedItems: string | null;
  dressCode: string | null;
  minPriceCents: number | null;
  artistCount: number;
  confidence: ConfidenceLevel;
  primarySource: SourceType;
  lastVerifiedAt: string | null;
  userState: string | null;
  createdAt: string;
  updatedAt: string;
}

// --- Event State (apps/api/src/modules/events/user-event-state.service.ts
// SetEventStateResult) ---
export interface EventStateResponse {
  eventId: string;
  state: UserEventState;
  updatedAt: string;
}

// --- Recommendation (apps/api/src/modules/recommendations/recommendation.service.ts
// RecommendationItem; apps/api/src/recommendations/scorer.ts RecommendationFactors) ---
export interface RecommendationFactors {
  artistAffinity: number;
  genreAffinity: number;
  distanceScore: number;
  priceFit: number;
  venueAffinity: number;
}

export interface RecommendationItem {
  event: EventListItem;
  score: number;
  explanation: string;
  factors: RecommendationFactors;
}

// --- Search (apps/api/src/modules/search/search.service.ts) ---
export interface SearchEventResult {
  id: string;
  title: string;
  slug: string;
  startsAt: string;
  venue: { name: string; city: string } | null;
  rank: number;
}

export interface SearchArtistResult {
  id: string;
  name: string;
  slug: string;
  imageUrl: string | null;
  rank: number;
}

export interface SearchVenueResult {
  id: string;
  name: string;
  slug: string;
  city: string;
  rank: number;
}

export interface SearchResult {
  events: SearchEventResult[];
  artists: SearchArtistResult[];
  venues: SearchVenueResult[];
}

export interface AutocompleteItem {
  type: 'artist' | 'event' | 'venue';
  id: string;
  name: string;
  slug: string;
  subtitle: string;
  similarity: number;
}

// --- Artist Profile (apps/api/src/modules/artists/artist.service.ts ArtistDetail) ---
export interface ArtistProfile {
  id: string;
  name: string;
  slug: string;
  imageUrl: string | null;
  bio: string | null;
  genres: GenreDetail[];
  spotifyUrl: string | null;
  soundcloudUrl: string | null;
  appleMusicUrl: string | null;
  followerCount: number;
  isFollowed: boolean;
  confidence: ConfidenceLevel;
  primarySource: SourceType;
  upcomingEventCount: number;
  createdAt: string;
  updatedAt: string;
}

// --- Venue Profile (apps/api/src/modules/venues/venue.service.ts VenueDetail) ---
export interface VenueProfile {
  id: string;
  name: string;
  slug: string;
  address: string | null;
  city: string;
  state: string | null;
  country: string;
  postalCode: string | null;
  latitude: number | null;
  longitude: number | null;
  timezone: string | null;
  capacity: number | null;
  venueType: string | null;
  imageUrl: string | null;
  typicalAgeRestriction: string | null;
  typicalBagPolicy: string | null;
  confidence: ConfidenceLevel;
  primarySource: SourceType;
  upcomingEventCount: number;
  createdAt: string;
  updatedAt: string;
}

// --- My Raves (apps/api/src/modules/events/user-event-state.service.ts
// MyRaveEventSummary/MyRaveItem) ---
export interface MyRaveEventSummary {
  id: string;
  title: string;
  slug: string;
  startsAt: string;
  timezone: string;
  imageUrl: string | null;
  venue: { name: string; city: string } | null;
  artists: ArtistSummary[];
}

export interface MyRaveItem {
  event: MyRaveEventSummary;
  state: UserEventState;
  updatedAt: string;
}

// --- Follow Artist (apps/api/src/modules/artists/artist.service.ts FollowArtistResult) ---
export interface FollowArtistResult {
  artistId: string;
  followedAt: string;
}

// --- Notifications (apps/api/src/modules/notifications/notification.service.ts) ---
export interface NotificationItem {
  id: string;
  type: NotificationType;
  title: string;
  body: string | null;
  data: Record<string, unknown> | null;
  readAt: string | null;
  createdAt: string;
}

export interface MarkReadResult {
  id: string;
  readAt: string;
}

export interface MarkAllReadResult {
  markedCount: number;
}

// --- Notification Preferences (apps/api/src/modules/users/user.service.ts
// NotificationPrefsResponse) ---
export interface NotificationPreferences {
  eventTomorrow: boolean;
  eventCancelled: boolean;
  eventRescheduled: boolean;
  artistNewEvent: boolean;
  submissionUpdates: boolean;
  reportUpdates: boolean;
}

export type UpdateNotificationPreferences = Partial<NotificationPreferences>;

// --- Submissions (apps/api/src/modules/submissions/submission.validation.ts
// createSubmissionSchema / submission.service.ts CreateSubmissionResult /
// submission-view.ts SubmissionView) ---
export interface CreateSubmissionInput {
  eventTitle: string;
  eventStartsAt: string;
  venueId?: string;
  venueNameRaw?: string;
  venueAddressRaw?: string;
  artistNames?: string[];
  description?: string;
  posterImageUrl?: string;
  ticketUrl?: string;
  sourceUrl?: string;
  ageRestriction?: string;
}

export interface CreateSubmissionResult {
  id: string;
  status: SubmissionStatus;
  createdAt: string;
}

export interface SubmissionView {
  id: string;
  eventTitle: string;
  eventStartsAt: string;
  venueId: string | null;
  venueNameRaw: string | null;
  venueAddressRaw: string | null;
  artistNames: string[];
  description: string | null;
  posterImageUrl: string | null;
  ticketUrl: string | null;
  sourceUrl: string | null;
  ageRestriction: string | null;
  status: SubmissionStatus;
  reviewNotes: string | null;
  reviewedAt: string | null;
  mergedEventId: string | null;
  createdAt: string;
  updatedAt: string;
}

// --- Admin: Events (apps/api/src/modules/admin/admin-event.service.ts
// AdminEventSource/AdminEventListItem/AdminEventDetail;
// admin-event.validation.ts CreateAdminEventInput/UpdateAdminEventInput/
// MergeableEventField/MergeEventsInput) ---
export interface AdminEventSource {
  sourceType: SourceType;
  externalId: string | null;
  sourceUrl: string | null;
  lastSyncedAt: string;
}

// The list query selects fewer venue columns than the detail query (no
// slug) -- apps/api/src/modules/admin/admin-event.service.ts:190-213.
export interface AdminEventListItem {
  id: string;
  title: string;
  slug: string;
  startsAt: string;
  status: EventStatus;
  venue: { id: string; name: string; city: string; state: string | null } | null;
  artistCount: number;
  primarySource: SourceType;
  confidence: ConfidenceLevel;
  createdAt: string;
  updatedAt: string;
  sources: AdminEventSource[];
}

// venue/artists/genres reuse the same shapes as the public EventDetail
// (EventVenueSummary/EventArtistSummary/EventGenreDetail in
// event.service.ts are structurally identical to VenueSummary/
// ArtistSummary/GenreDetail above).
export interface AdminEventDetail {
  id: string;
  title: string;
  slug: string;
  description: string | null;
  imageUrl: string | null;
  startsAt: string;
  endsAt: string | null;
  timezone: string;
  status: EventStatus;
  venue: VenueSummary | null;
  artists: ArtistSummary[];
  genres: GenreDetail[];
  ageRestriction: string | null;
  doorTime: string | null;
  reentryPolicy: string | null;
  bagPolicy: string | null;
  prohibitedItems: string | null;
  dressCode: string | null;
  primarySource: SourceType;
  confidence: ConfidenceLevel;
  fieldProvenance: Record<string, string>;
  lastVerifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
  sources: AdminEventSource[];
}

export interface CreateAdminEventInput {
  title: string;
  startsAt: string;
  endsAt?: string;
  timezone?: string;
  venueId?: string;
  artistIds?: string[];
  genreIds?: string[];
  description?: string;
  imageUrl?: string;
  ageRestriction?: string;
  doorTime?: string;
  reentryPolicy?: string;
  bagPolicy?: string;
  prohibitedItems?: string;
  dressCode?: string;
  status?: 'DRAFT' | 'PUBLISHED';
}

/**
 * `details.reason` on a 409 CONFLICT. STALE: the row changed since the client loaded it.
 * DUPLICATE_*: other rows look like the one being saved; resend with the confirm flag to proceed.
 */
export type ConflictReason =
  | 'STALE'
  | 'DUPLICATE_NAME'
  | 'DUPLICATE_VENUE'
  | 'REFERENCED_DRAFT'
  | 'RESOLUTION_MISMATCH';

/** `error.details` of a 409 STALE response; `updatedAt` is the row's current value. */
export interface StaleConflictDetails {
  reason: Extract<ConflictReason, 'STALE'>;
  updatedAt: string;
}

/** `error.details` of the 409 from DELETE /admin/events/:id on a draft that other records still point at. */
export interface ReferencedDraftConflictDetails {
  reason: Extract<ConflictReason, 'REFERENCED_DRAFT'>;
  ingestionCount: number;
  submissionCount: number;
  reportCount: number;
}

/**
 * `error.details` of the 409 from a report PATCH or bulk resolve whose resolution the audit trail does not
 * back (e.g. EVENT_UPDATED with no edit at or after the newest report being closed). The message says why.
 */
export interface ResolutionMismatchDetails {
  reason: Extract<ConflictReason, 'RESOLUTION_MISMATCH'>;
  resolution: ReportResolution;
}

export interface UpdateAdminEventInput {
  /** The `updatedAt` of the snapshot the edit was made against; a mismatch is a 409 STALE. */
  expectedUpdatedAt: string;
  title?: string;
  startsAt?: string;
  endsAt?: string | null;
  timezone?: string;
  venueId?: string | null;
  artistIds?: string[];
  genreIds?: string[];
  description?: string | null;
  imageUrl?: string | null;
  ageRestriction?: string | null;
  doorTime?: string | null;
  reentryPolicy?: string | null;
  bagPolicy?: string | null;
  prohibitedItems?: string | null;
  dressCode?: string | null;
  status?: EventStatus;
}

export type MergeableEventField =
  | 'title'
  | 'description'
  | 'imageUrl'
  | 'startsAt'
  | 'endsAt'
  | 'venueId'
  | 'ageRestriction'
  | 'doorTime'
  | 'reentryPolicy'
  | 'bagPolicy'
  | 'prohibitedItems'
  | 'dressCode';

export interface MergeEventsInput {
  keepEventId: string;
  mergeEventId: string;
  fieldOverrides?: Partial<Record<MergeableEventField, 'keep' | 'merge'>>;
}

// --- Admin: Submissions (apps/api/src/modules/admin/
// submission-review.service.ts AdminSubmissionView/ReviewedSubmission;
// submission-review.validation.ts ReviewSubmissionInput;
// apps/api/src/dedup/types.ts MatchDecision) ---
export interface AdminSubmissionView extends SubmissionView {
  submitter: { id: string; displayName: string; role: UserRole };
  venue: { id: string; name: string; city: string; state: string | null } | null;
}

export type MatchDecision = 'AUTO_MERGE' | 'REVIEW' | 'NO_MATCH';

export interface ReviewedSubmission extends SubmissionView {
  resultEventId: string | null;
  dedupDecision: MatchDecision | null;
}

export interface ReviewSubmissionInput {
  status: 'APPROVED' | 'REJECTED' | 'MERGED';
  reviewNotes?: string;
  mergedEventId?: string;
}

// --- Admin: Dedup (apps/api/src/modules/admin/dedup.service.ts
// DedupCandidateItem/ResolvedCandidate; dedup.validation.ts
// ResolveCandidateInput) ---
export interface DedupCandidateItem {
  id: string;
  status: DedupMatchStatus;
  incoming: {
    title: string;
    startsAt: string;
    venueName: string | null;
    artists: string[];
    sourceType: string | null;
  };
  candidate: {
    id: string;
    title: string;
    startsAt: string;
    venue: { id: string; name: string; city: string } | null;
    artists: string[];
  };
  score: number;
  venueScore: number | null;
  dateScore: number | null;
  titleScore: number | null;
  artistScore: number | null;
  matchDetails: unknown;
  createdAt: string;
}

export interface ResolveCandidateInput {
  action: 'merge' | 'reject';
}

export interface ResolvedCandidate {
  id: string;
  status: DedupMatchStatus;
  resultEventId: string;
  reviewedBy: string;
  reviewedAt: string;
}

// --- Admin: Sync (apps/api/src/db/schema/admin.ts syncStatus;
// apps/api/src/modules/admin/sync.validation.ts triggerSyncSchema) ---
export interface SyncStatusItem {
  sourceType: SourceType;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastError: string | null;
  eventsSynced: number;
  createdAt: string;
  updatedAt: string;
}

export interface TriggerSyncInput {
  sourceType: 'TICKETMASTER';
}

export interface TriggerSyncResult {
  message: string;
}

// --- Admin: Users (apps/api/src/modules/admin/admin-user.service.ts
// AdminUserListItem/AdminUserDetail; admin-user.validation.ts SetUserRoleInput) ---
export interface AdminUserListItem {
  id: string;
  email: string;
  displayName: string;
  avatarUrl: string | null;
  role: UserRole;
  emailVerified: boolean;
  createdAt: string;
  roleChangedAt: string | null;
}

export interface PromoterVetting {
  threshold: number;
  approvedSincePromotion: number;
  vetted: boolean;
}

export interface AdminUserRoleChange {
  from: UserRole;
  to: UserRole;
  changedBy: { id: string; displayName: string } | null;
  reason: string | null;
  applicationId: string | null;
  changedAt: string;
}

export interface AdminUserDetail extends AdminUserListItem {
  authMethods: { password: boolean; google: boolean };
  submissions: { pending: number; approved: number; rejected: number; merged: number };
  reports: { open: number; resolved: number; dismissed: number }; // reports this user filed
  promoterVetting: PromoterVetting | null; // null unless role is PROMOTER
  roleHistory: AdminUserRoleChange[]; // newest first, max 20
  latestPromoterApplication: PromoterApplicationView | null;
}

export interface SetUserRoleInput {
  role: 'USER' | 'PROMOTER';
  reason?: string;
}

// --- Promoter applications (apps/api/src/modules/promoters/promoter-application.service.ts,
// modules/admin/promoter-application-review.service.ts) ---
export interface PromoterApplicationView {
  id: string;
  organizationName: string;
  websiteUrl: string | null;
  socialUrl: string | null;
  message: string | null;
  status: PromoterApplicationStatus;
  reviewNotes: string | null;
  reviewedAt: string | null;
  createdAt: string;
}

export interface AdminPromoterApplicationView extends PromoterApplicationView {
  applicant: {
    id: string;
    email: string;
    displayName: string;
    role: UserRole;
    createdAt: string;
    submissions: { approved: number; rejected: number };
  };
  reviewedBy: { id: string; displayName: string } | null;
}

export interface CreatePromoterApplicationInput {
  organizationName: string;
  websiteUrl?: string;
  socialUrl?: string;
  message?: string;
}

export interface ReviewPromoterApplicationInput {
  status: 'APPROVED' | 'REJECTED';
  reviewNotes?: string;
}

export interface PromoterStatus {
  role: UserRole;
  application: PromoterApplicationView | null;
  vetting: PromoterVetting | null; // only when the DB role is PROMOTER
  canApply: boolean;
  reapplyAfter: string | null; // set while inside the post-rejection cooldown
}

// --- Admin artists (apps/api/src/modules/admin/admin-artist.*) ---

/** Artist fields an admin edit can own; used as `field_provenance` keys. */
export type LockableArtistField =
  | 'name'
  | 'bio'
  | 'imageUrl'
  | 'spotifyUrl'
  | 'soundcloudUrl'
  | 'appleMusicUrl'
  | 'musicbrainzId'
  | 'genres';

/** `details` of a 409 DUPLICATE_NAME / DUPLICATE_VENUE response. */
export interface DuplicateConflictDetails {
  reason: Extract<ConflictReason, 'DUPLICATE_NAME' | 'DUPLICATE_VENUE'>;
  matches: Array<{
    id: string;
    name: string;
    slug?: string;
    city?: string;
    similarity?: number;
    spotifyId?: string | null;
  }>;
}

/** `details` of a 409 when a unique value (slug, spotifyId, musicbrainzId) is already on another row. */
export interface UniqueFieldConflictDetails {
  field: 'slug' | 'spotifyId' | 'musicbrainzId';
  /** The row that holds the value. Absent when the clash was found by the database at write time. */
  artistId?: string;
}

/** `details` of the 409 that blocks deleting an artist something still points at. */
export interface ArtistReferencedConflictDetails {
  eventCount: number;
  followerCount: number;
}

export interface AdminArtistListItem {
  id: string;
  name: string;
  slug: string;
  imageUrl: string | null;
  spotifyId: string | null;
  primarySource: SourceType;
  confidence: ConfidenceLevel;
  followerCount: number;
  eventCount: number;
  lockedFields: LockableArtistField[];
  createdAt: string;
  /** Full microsecond precision; send it back unchanged as `expectedUpdatedAt`. */
  updatedAt: string;
}

export interface AdminArtistDetail {
  id: string;
  name: string;
  slug: string;
  imageUrl: string | null;
  bio: string | null;
  spotifyId: string | null;
  lastfmId: string | null;
  musicbrainzId: string | null;
  spotifyUrl: string | null;
  soundcloudUrl: string | null;
  appleMusicUrl: string | null;
  genres: GenreDetail[];
  primarySource: SourceType;
  confidence: ConfidenceLevel;
  fieldProvenance: Record<string, SourceType>;
  lockedFields: LockableArtistField[];
  followerCount: number;
  eventCount: number;
  upcomingEventCount: number;
  lastVerifiedAt: string | null;
  createdAt: string;
  /** Full microsecond precision; send it back unchanged as `expectedUpdatedAt`. */
  updatedAt: string;
}

export interface CreateAdminArtistInput {
  name: string;
  slug?: string;
  bio?: string;
  imageUrl?: string;
  spotifyId?: string;
  musicbrainzId?: string;
  spotifyUrl?: string;
  soundcloudUrl?: string;
  appleMusicUrl?: string;
  genreIds?: string[];
  confirmDuplicateName?: boolean;
}

export interface UpdateAdminArtistInput {
  /** The `updatedAt` of the snapshot the edit was made against; a mismatch is a 409 STALE. */
  expectedUpdatedAt: string;
  name?: string;
  slug?: string;
  bio?: string | null;
  imageUrl?: string | null;
  spotifyId?: string | null;
  musicbrainzId?: string | null;
  spotifyUrl?: string | null;
  soundcloudUrl?: string | null;
  appleMusicUrl?: string | null;
  genreIds?: string[];
  /** Hand these fields back to sync: removes the ADMIN stamp. */
  unlockFields?: LockableArtistField[];
  confirmDuplicateName?: boolean;
}

// --- Admin venues (apps/api/src/modules/admin/admin-venue.*) ---

/** Venue fields an admin edit stamps ADMIN in `field_provenance`. */
export type AdminVenueField =
  | 'name'
  | 'slug'
  | 'address'
  | 'city'
  | 'state'
  | 'country'
  | 'postalCode'
  | 'latitude'
  | 'longitude'
  | 'timezone'
  | 'capacity'
  | 'venueType'
  | 'imageUrl'
  | 'typicalAgeRestriction'
  | 'typicalBagPolicy';

/** `details` of a 409 when a venue slug is already on another venue. */
export interface VenueSlugConflictDetails {
  field: 'slug';
  /** The venue that holds the slug. Absent when the clash was found by the database at write time. */
  venueId?: string;
}

/** `details` of the 409 that blocks deleting a venue that events or submissions still point at. */
export interface VenueReferencedConflictDetails {
  eventCount: number;
  submissionCount: number;
}

export interface AdminVenueListItem {
  id: string;
  name: string;
  slug: string;
  city: string;
  state: string | null;
  country: string;
  ticketmasterId: string | null;
  seatgeekId: string | null;
  latitude: number | null;
  longitude: number | null;
  timezone: string | null;
  primarySource: SourceType;
  confidence: ConfidenceLevel;
  eventCount: number;
  lockedFields: AdminVenueField[];
  /** Full microsecond precision; send it back unchanged as `expectedUpdatedAt`. */
  updatedAt: string;
}

export interface AdminVenueDetail {
  id: string;
  name: string;
  slug: string;
  address: string | null;
  city: string;
  state: string | null;
  country: string;
  postalCode: string | null;
  latitude: number | null;
  longitude: number | null;
  timezone: string | null;
  capacity: number | null;
  venueType: string | null;
  imageUrl: string | null;
  typicalAgeRestriction: string | null;
  typicalBagPolicy: string | null;
  ticketmasterId: string | null;
  seatgeekId: string | null;
  primarySource: SourceType;
  sourceUrl: string | null;
  confidence: ConfidenceLevel;
  fieldProvenance: Record<string, SourceType>;
  lockedFields: AdminVenueField[];
  eventCount: number;
  upcomingEventCount: number;
  submissionCount: number;
  lastVerifiedAt: string | null;
  createdAt: string;
  /** Full microsecond precision; send it back unchanged as `expectedUpdatedAt`. */
  updatedAt: string;
}

/** Latitude and longitude are sent together or not at all. */
export interface CreateAdminVenueInput {
  name: string;
  slug?: string;
  address?: string;
  city: string;
  state?: string;
  country?: string;
  postalCode?: string;
  latitude?: number;
  longitude?: number;
  timezone?: string;
  capacity?: number;
  venueType?: string;
  imageUrl?: string;
  typicalAgeRestriction?: string;
  typicalBagPolicy?: string;
  confirmDuplicate?: boolean;
}

/** Ticketmaster and SeatGeek ids are not accepted; the schema rejects them. */
export interface UpdateAdminVenueInput {
  /** The `updatedAt` of the snapshot the edit was made against; a mismatch is a 409 STALE. */
  expectedUpdatedAt: string;
  name?: string;
  slug?: string;
  address?: string | null;
  city?: string;
  state?: string | null;
  country?: string;
  postalCode?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  timezone?: string | null;
  capacity?: number | null;
  venueType?: string | null;
  imageUrl?: string | null;
  typicalAgeRestriction?: string | null;
  typicalBagPolicy?: string | null;
  confirmDuplicate?: boolean;
}

// --- Event reports (apps/api/src/modules/reports/report.service.ts) ---
export interface CreateReportInput {
  reason: ReportReason;
  details?: string;
  duplicateOfEventId?: string;
}

/** `event.title` is the title at report time; `slug` is null when the event is now a DRAFT (the link would 404). */
export interface MyReportView {
  id: string;
  eventId: string;
  event: { id: string; title: string; slug: string | null };
  reason: ReportReason;
  details: string | null;
  duplicateOfEventId: string | null;
  status: ReportStatus;
  resolution: ReportResolution | null;
  createdAt: string;
  reviewedAt: string | null;
}

// --- Event reports, admin side (apps/api/src/modules/admin/report-review.service.ts) ---
export interface ReportEventSnapshot {
  title: string;
  startsAt: string;
  status: EventStatus;
  venueId: string | null;
  venueName: string | null;
  updatedAt: string;
}

/**
 * MyReportView plus the reporter, the at-report snapshot and the admin note. `event` is the live row
 * (not the snapshot); `event.updatedAt` is the token for the event PATCH's `expectedUpdatedAt`.
 * `resolutionNote` is admin-only and never part of MyReportView.
 */
export interface AdminReportView extends Omit<MyReportView, 'event'> {
  eventSnapshot: ReportEventSnapshot;
  reporter: {
    id: string;
    displayName: string;
    role: UserRole;
    stats: { open: number; resolved: number; dismissed: number };
  };
  resolutionNote: string | null;
  reviewedBy: { id: string; displayName: string } | null;
  event: {
    id: string;
    title: string;
    slug: string;
    status: EventStatus;
    startsAt: string;
    updatedAt: string;
  };
}

/** One event with at least one OPEN report. */
export interface ReportQueueItem {
  event: {
    id: string;
    title: string;
    slug: string;
    status: EventStatus;
    startsAt: string;
    primarySource: SourceType;
    venue: { id: string; name: string; city: string } | null;
  };
  openCount: number;
  distinctReporters: number;
  reasonCounts: Partial<Record<ReportReason, number>>;
  /** Any OPEN SPAM, SCAM or INAPPROPRIATE report. */
  severe: boolean;
  oldestOpenAt: string;
  latestOpenAt: string;
  submitters: { id: string; displayName: string; role: UserRole }[];
}

export interface ReviewReportInput {
  status: 'RESOLVED' | 'DISMISSED';
  /** Required when status is RESOLVED, forbidden when DISMISSED. */
  resolution?: ReportResolution;
  note?: string;
}

export interface BulkReviewReportsInput extends ReviewReportInput {
  eventId: string;
  /** 1..50; every one must belong to eventId. Takes precedence over filedAtOrBefore. */
  reportIds?: string[];
  /**
   * Required when reportIds is absent: closes every OPEN report on the event with createdAt <= this
   * (UTC ISO text, 0-6 fraction digits: the newest `createdAt` the admin's list showed, copied as is). A
   * bound with up to 3 fraction digits covers the whole millisecond. Reports filed after stay OPEN.
   */
  filedAtOrBefore?: string;
}

export interface BulkReviewReportsResult {
  resolvedCount: number;
  reportIds: string[];
}
