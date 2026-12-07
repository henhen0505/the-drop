import {
  AxiosError,
  AxiosHeaders,
  CanceledError,
  type AxiosAdapter,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from 'axios';

/**
 * In-memory model of the API's auth surface for web-client session tests. It is installed as the
 * axios adapter of every client a tab creates (see tabs.tsx), so the code under test runs its real
 * interceptors against server-faithful answers.
 *
 * Modelled on auth.controller.ts, auth.router.ts (middleware order), auth.service.ts
 * rotateRefreshToken, middleware/auth.ts and same-origin.ts, plus the logout session-family design
 * (architecture/design-logout-session-family.md), which the client is built against:
 * - one cookie jar for the whole browser, shared by every tab;
 * - refresh tokens rotate inside a family; a ROTATED replay within the grace window is
 *   ROTATED_RECENTLY while the family is live and `Session ended` once it is dead, and beyond the
 *   window it is reuse, which revokes every family of that user;
 * - logout ends the presented token's family, ignores a cookie that belongs to another user, and
 *   sits behind requireAuth;
 * - access tokens are not checked against the session: they stay valid after logout until
 *   `expireAccessTokens()`.
 */

export const GRACE_MS = 30_000;
const REFRESH_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const CSRF_HEADER = 'X-CSRF-Token';

type RevokeReason = 'ROTATED' | 'LOGOUT' | 'PASSWORD_RESET' | 'REUSE_DETECTED';

interface RefreshRow {
  token: string;
  userId: string;
  family: number;
  expiresAt: number;
  revokedAt: number | null;
  reason: RevokeReason | null;
}

export interface Account {
  id: string;
  email: string;
  password: string;
  displayName: string;
  role: 'USER' | 'ADMIN';
  genreIds: string[];
}

/** `hang` never answers; it rejects only when the request's signal aborts or `config.timeout`
 * elapses (axios-mock-adapter enforces neither, so neither would a mock). A number answers with
 * that status and a generic error body; `{ status, body }` answers exactly that. */
export type Fault = 'network' | 'hang' | number | { status: number; body: unknown };

export type Outcome = number | 'network' | 'timeout' | 'canceled';

export interface LogEntry {
  seq: number;
  tab: number;
  method: string;
  path: string;
  bearer: string | null;
  /** Owner of the bearer as the server issued it (opaque tokens included), valid or not. */
  bearerSub: string | null;
  csrf: boolean;
  /** The refresh cookie the request carried: the jar at send time. */
  cookie: string | null;
  cookieUser: string | null;
  status: Outcome;
  timeout: number | undefined;
  body: unknown;
}

export interface Hold {
  /** Resolves once a request has reached the hold. */
  arrived: Promise<void>;
  /** A request is parked here and not yet released. */
  isWaiting(): boolean;
  /** Processes the held request now, or answers it with `fault` instead. */
  release(fault?: Fault): void;
}

export interface RouteRequest {
  userId: string | null;
  body: unknown;
  params: Record<string, string>;
}

export type RouteAuth = 'public' | 'optional' | 'required';
/** Returns the status and the full response body. */
export type RouteHandler = (req: RouteRequest) => [status: number, body?: unknown];

export const ok = (data: unknown): [number, unknown] => [200, { data }];

interface Route {
  method: string;
  segments: string[];
  auth: RouteAuth;
  handler: RouteHandler;
}

interface PendingHold {
  path: string;
  method: string | undefined;
  arrive: () => void;
  gate: Promise<Fault | undefined>;
  open: (fault?: Fault) => void;
}

/** A server-shaped access token: `h.<base64url {sub}>.s`, which decodeSub reads. */
export function jwt(sub: string, serial = 0): string {
  const payload = btoa(JSON.stringify({ sub, n: serial }))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return `h.${payload}.s`;
}

export const GENRE_TREE = [
  {
    id: 'g-house',
    name: 'House',
    slug: 'house',
    children: [
      { id: 'g-deep', name: 'Deep House', slug: 'deep-house', children: [] },
      { id: 'g-tech', name: 'Tech House', slug: 'tech-house', children: [] },
    ],
  },
  { id: 'g-dnb', name: 'Drum & Bass', slug: 'drum-and-bass', children: [] },
];

function flattenGenres(nodes: typeof GENRE_TREE): { id: string; name: string; slug: string }[] {
  return nodes.flatMap((node) => [
    { id: node.id, name: node.name, slug: node.slug },
    ...flattenGenres(node.children),
  ]);
}

const ERROR_CODES: Record<number, string> = {
  400: 'VALIDATION_ERROR',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  429: 'RATE_LIMITED',
  500: 'INTERNAL_ERROR',
  503: 'SERVICE_UNAVAILABLE',
};

const FAULT_MESSAGES: Record<number, string> = {
  403: 'Cross-site request blocked',
  429: 'Too many requests',
  503: 'Service unavailable',
};

export function errorBody(status: number, message: string, details?: unknown) {
  return {
    error: {
      code: ERROR_CODES[status] ?? 'ERROR',
      message,
      ...(details === undefined ? {} : { details }),
    },
  };
}

/** The AxiosError a real adapter rejects with for a non-2xx answer. */
export function httpError(
  config: InternalAxiosRequestConfig,
  status: number,
  data: unknown,
): AxiosError {
  const response: AxiosResponse = {
    data,
    status,
    statusText: String(status),
    headers: {},
    config,
    request: {},
  };
  return new AxiosError(
    `Request failed with status code ${status}`,
    status >= 500 ? AxiosError.ERR_BAD_RESPONSE : AxiosError.ERR_BAD_REQUEST,
    config,
    {},
    response,
  );
}

export function requestConfig(url: string): InternalAxiosRequestConfig {
  return { url, method: 'post', headers: new AxiosHeaders() };
}

function pathOf(url: string | undefined): string {
  return (url ?? '').split(/[?#]/, 1)[0] ?? '';
}

function parseBody(data: unknown): unknown {
  if (typeof data !== 'string' || data === '') return data;
  try {
    return JSON.parse(data) as unknown;
  } catch {
    return data;
  }
}

export class FakeAuthServer {
  readonly log: LogEntry[] = [];
  /** The browser's refresh cookie. HttpOnly, so only server answers change it. */
  jar: string | null = null;

  private now = 0;
  private serial = 0;
  private families = 0;
  private readonly accounts = new Map<string, Account>();
  private readonly rows = new Map<string, RefreshRow>();
  private readonly accessTokens = new Map<string, { userId: string; valid: boolean }>();
  private readonly faults = new Map<string, Fault[]>();
  private readonly holds: PendingHold[] = [];
  private readonly routes: Route[] = [];
  private opaqueNext: string | null = null;
  private csrfStripped = false;

  constructor() {
    this.addAccount({ id: 'a', displayName: 'Ada' });
    this.addAccount({ id: 'b', displayName: 'Bob' });

    this.route('GET', '/users/me', 'required', ({ userId }) => ok(this.profile(userId!)));
    this.route('PATCH', '/users/me', 'required', ({ userId, body }) => {
      const changes = body as { displayName?: string };
      if (changes.displayName) this.accountOf(userId!).displayName = changes.displayName;
      return ok(this.profile(userId!));
    });
    this.route('GET', '/users/me/genre-preferences', 'required', ({ userId }) =>
      ok(this.genresOf(userId!)),
    );
    this.route('PUT', '/users/me/genre-preferences', 'required', ({ userId, body }) => {
      this.accountOf(userId!).genreIds = (body as { genreIds: string[] }).genreIds;
      return ok(this.genresOf(userId!));
    });
    this.route('GET', '/genres', 'public', () => ok(GENRE_TREE));
    this.route('GET', '/notifications', 'required', () => [
      200,
      { data: [], cursor: null, unreadCount: 0 },
    ]);
  }

  addAccount({ id, displayName, role = 'USER' }: Partial<Account> & { id: string }): Account {
    const account: Account = {
      id,
      email: `${id}@x.com`,
      password: 'pw',
      displayName: displayName ?? id,
      role,
      genreIds: [],
    };
    this.accounts.set(id, account);
    return account;
  }

  /** Registers a resource endpoint. `:name` segments match one path segment. Later routes win. */
  route(method: string, path: string, auth: RouteAuth, handler: RouteHandler): void {
    this.routes.unshift({ method, segments: path.split('/'), auth, handler });
  }

  adapterFor(tab: number): AxiosAdapter {
    return (config) => this.handle(tab, config);
  }

  // ---- knobs ----------------------------------------------------------------------------------

  /** A login in another tab (its broadcast missed), or the cookie a page load finds. */
  signInElsewhere(userId: string): void {
    this.startFamily(userId);
  }

  /** Another tab's refresh: rotates the jar's token and stores the successor in the jar. */
  rotateElsewhere(): void {
    const row = this.jar ? this.rows.get(this.jar) : undefined;
    if (!row || row.revokedAt !== null)
      throw new Error('rotateElsewhere: no live cookie in the jar');
    this.jar = this.rotate(row).token;
  }

  /** Revokes every live refresh token of the user (a password reset, or reuse seen elsewhere). */
  revokeAll(userId: string, reason: RevokeReason = 'PASSWORD_RESET'): void {
    for (const row of this.rows.values()) {
      if (row.userId === userId && row.revokedAt === null) this.revoke(row, reason);
    }
  }

  expireAccessTokens(): void {
    for (const token of this.accessTokens.values()) token.valid = false;
  }

  advance(ms: number): void {
    this.now += ms;
  }

  /** The next refresh issues a non-JWT access token, which the server still accepts. */
  issueOpaqueNext(): string {
    this.opaqueNext = `opaque-${++this.serial}`;
    return this.opaqueNext;
  }

  /** Answers the next `times` requests to `path` with `fault` instead of processing them. */
  fault(path: string, fault: Fault, times = 1): void {
    const queue = this.faults.get(path) ?? [];
    for (let i = 0; i < times; i++) queue.push(fault);
    this.faults.set(path, queue);
  }

  /** Parks the next request to `path` (and `method`, if given) with the cookie it was sent with,
   * until released. Holds on one path are taken in the order they were made. */
  hold(path: string, method?: string): Hold {
    let state: 'empty' | 'waiting' | 'released' = 'empty';
    let arrive: () => void = () => undefined;
    const arrived = new Promise<void>((resolve) => {
      arrive = () => {
        if (state === 'empty') state = 'waiting';
        resolve();
      };
    });
    let open: (fault?: Fault) => void = () => undefined;
    const gate = new Promise<Fault | undefined>((resolve) => {
      open = resolve;
    });
    this.holds.push({ path, method, arrive, gate, open });
    return {
      arrived,
      isWaiting: () => state === 'waiting',
      release: (fault) => {
        state = 'released';
        open(fault);
      },
    };
  }

  /** A proxy that drops the CSRF header from every request from now on. */
  stripCsrfHeader(): void {
    this.csrfStripped = true;
  }

  // ---- inspection -----------------------------------------------------------------------------

  requests(path?: string, tab?: number): LogEntry[] {
    return this.log.filter(
      (entry) =>
        (path === undefined || entry.path === path) && (tab === undefined || entry.tab === tab),
    );
  }

  hasLiveSession(userId: string): boolean {
    return [...this.rows.values()].some(
      (row) => row.userId === userId && row.revokedAt === null && row.expiresAt > this.now,
    );
  }

  jarUser(): string | null {
    return (this.jar && this.rows.get(this.jar)?.userId) ?? null;
  }

  accountOf(userId: string): Account {
    const account = this.accounts.get(userId);
    if (!account) throw new Error(`no account ${userId}`);
    return account;
  }

  /** Sub of an issued access token, opaque ones included. */
  ownerOf(token: string): string | null {
    return this.accessTokens.get(token)?.userId ?? null;
  }

  // ---- request handling -----------------------------------------------------------------------

  private async handle(tab: number, config: InternalAxiosRequestConfig): Promise<AxiosResponse> {
    const method = (config.method ?? 'get').toUpperCase();
    const path = pathOf(config.url);
    const headers = AxiosHeaders.from(config.headers);
    const authorization = headers.get('Authorization');
    const bearer =
      typeof authorization === 'string' && authorization.startsWith('Bearer ')
        ? authorization.slice('Bearer '.length)
        : null;
    const csrf = !this.csrfStripped && Boolean(headers.get(CSRF_HEADER));
    const body = parseBody(config.data);

    // A held request keeps the cookie it was sent with; its answer still lands in today's jar.
    const cookie = this.jar;
    const holdIndex = this.holds.findIndex(
      (hold) => hold.path === path && (hold.method === undefined || hold.method === method),
    );
    let fault: Fault | undefined;
    if (holdIndex >= 0) {
      const [hold] = this.holds.splice(holdIndex, 1);
      hold!.arrive();
      fault = await hold!.gate;
    }
    fault ??= this.faults.get(path)?.shift();

    const record = (status: Outcome) => {
      this.log.push({
        seq: this.log.length,
        tab,
        method,
        path,
        bearer,
        bearerSub: bearer ? this.ownerOf(bearer) : null,
        csrf,
        cookie,
        cookieUser: (cookie && this.rows.get(cookie)?.userId) ?? null,
        status,
        timeout: config.timeout,
        body,
      });
    };

    if (fault === 'network') {
      record('network');
      throw new AxiosError('Network Error', AxiosError.ERR_NETWORK, config, {});
    }
    if (fault === 'hang') {
      return this.hang(config, record);
    }
    if (typeof fault === 'number') {
      record(fault);
      throw httpError(config, fault, errorBody(fault, FAULT_MESSAGES[fault] ?? 'Fault'));
    }
    if (fault) {
      record(fault.status);
      throw httpError(config, fault.status, fault.body);
    }

    const [status, data] = this.process(method, path, { bearer, csrf, cookie, body });
    record(status);
    const response: AxiosResponse = {
      data: data ?? '',
      status,
      statusText: String(status),
      headers: {},
      config,
      request: {},
    };
    const validate = config.validateStatus;
    if (validate && !validate(status)) throw httpError(config, status, response.data);
    return response;
  }

  private hang(
    config: InternalAxiosRequestConfig,
    record: (status: Outcome) => void,
  ): Promise<AxiosResponse> {
    return new Promise((_resolve, reject) => {
      const signal = config.signal as AbortSignal | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => {
        clearTimeout(timer);
        record('canceled');
        reject(new CanceledError(undefined, config, {}));
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      if (config.timeout) {
        const ms = config.timeout;
        timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          record('timeout');
          reject(
            new AxiosError(`timeout of ${ms}ms exceeded`, AxiosError.ECONNABORTED, config, {}),
          );
        }, ms);
      }
    });
  }

  private process(
    method: string,
    path: string,
    req: { bearer: string | null; csrf: boolean; cookie: string | null; body: unknown },
  ): [number, unknown?] {
    if (method === 'POST') {
      switch (path) {
        case '/auth/login':
          return this.login(req.body);
        case '/auth/register':
          return this.register(req.body);
        case '/auth/refresh':
          return this.refresh(req.csrf, req.cookie);
        case '/auth/logout':
          return this.logout(req.bearer, req.csrf, req.cookie);
      }
    }
    return this.resource(method, path, req.bearer, req.body);
  }

  private login(body: unknown): [number, unknown] {
    const { email, password } = (body ?? {}) as { email?: string; password?: string };
    const account = [...this.accounts.values()].find((candidate) => candidate.email === email);
    if (!account || account.password !== password) {
      return [401, errorBody(401, 'Invalid email or password')];
    }
    this.startFamily(account.id);
    return [
      200,
      { data: { user: this.authUser(account), accessToken: this.issueAccess(account.id) } },
    ];
  }

  private register(body: unknown): [number, unknown] {
    const { email, password, displayName } = (body ?? {}) as Record<string, string>;
    if ([...this.accounts.values()].some((account) => account.email === email)) {
      return [409, errorBody(409, 'Email already registered')];
    }
    const account = this.addAccount({ id: email!.split('@')[0]!, displayName });
    account.email = email!;
    account.password = password!;
    this.startFamily(account.id);
    return [
      201,
      { data: { user: this.authUser(account), accessToken: this.issueAccess(account.id) } },
    ];
  }

  private refresh(csrf: boolean, cookie: string | null): [number, unknown] {
    if (!csrf) return [401, errorBody(401, 'Missing CSRF token')];
    if (!cookie) return [401, errorBody(401, 'Missing refresh token')];
    const row = this.rows.get(cookie);
    if (!row) return [401, errorBody(401, 'Invalid refresh token')];

    if (row.revokedAt === null) {
      if (row.expiresAt <= this.now) return [401, errorBody(401, 'Refresh token expired')];
      // Set-Cookie: the successor replaces whatever the jar holds now.
      this.jar = this.rotate(row).token;
      const opaque = this.opaqueNext;
      this.opaqueNext = null;
      return [200, { data: { accessToken: this.issueAccess(row.userId, opaque) } }];
    }

    switch (this.classifyReplay(row)) {
      case 'withinGrace':
        return this.familyLive(row.family)
          ? [401, errorBody(401, 'Refresh token already rotated', { reason: 'ROTATED_RECENTLY' })]
          : [401, errorBody(401, 'Session ended')];
      case 'ended':
        return [401, errorBody(401, 'Session ended')];
      case 'reuse':
        this.revokeAll(row.userId, 'REUSE_DETECTED');
        return [401, errorBody(401, 'Invalid refresh token')];
    }
  }

  private logout(bearer: string | null, csrf: boolean, cookie: string | null): [number, unknown?] {
    if (!bearer) return [401, errorBody(401, 'Missing or invalid Authorization header')];
    const userId = this.validUser(bearer);
    if (!userId) return [401, errorBody(401, 'Invalid or expired access token')];
    if (!csrf) return [401, errorBody(401, 'Missing CSRF token')];
    if (!cookie) return [401, errorBody(401, 'Missing refresh token')];

    const row = this.rows.get(cookie);
    if (!row) {
      this.jar = null;
      return [204];
    }
    // Someone else's cookie: no write, and no Set-Cookie.
    if (row.userId !== userId) return [204];
    if (row.revokedAt !== null && this.classifyReplay(row) === 'reuse') {
      this.revokeAll(userId, 'REUSE_DETECTED');
    } else {
      for (const member of this.rows.values()) {
        if (member.family === row.family && member.revokedAt === null)
          this.revoke(member, 'LOGOUT');
      }
    }
    this.jar = null;
    return [204];
  }

  private resource(
    method: string,
    path: string,
    bearer: string | null,
    body: unknown,
  ): [number, unknown?] {
    const segments = path.split('/');
    for (const route of this.routes) {
      if (route.method !== method || route.segments.length !== segments.length) continue;
      const params: Record<string, string> = {};
      const matches = route.segments.every((segment, i) => {
        if (segment.startsWith(':')) {
          params[segment.slice(1)] = segments[i]!;
          return true;
        }
        return segment === segments[i];
      });
      if (!matches) continue;

      const userId = bearer ? this.validUser(bearer) : null;
      if (route.auth === 'required') {
        if (!bearer) return [401, errorBody(401, 'Missing or invalid Authorization header')];
        if (!userId) return [401, errorBody(401, 'Invalid or expired access token')];
      }
      return route.handler({ userId: route.auth === 'public' ? null : userId, body, params });
    }
    return [404, errorBody(404, `No route for ${method} ${path}`)];
  }

  // ---- model ----------------------------------------------------------------------------------

  private startFamily(userId: string): RefreshRow {
    const row = this.newRow(userId, ++this.families);
    this.jar = row.token;
    return row;
  }

  private newRow(userId: string, family: number): RefreshRow {
    const row: RefreshRow = {
      token: `rt-${userId}-${family}-${++this.serial}`,
      userId,
      family,
      expiresAt: this.now + REFRESH_TTL_MS,
      revokedAt: null,
      reason: null,
    };
    this.rows.set(row.token, row);
    return row;
  }

  private rotate(row: RefreshRow): RefreshRow {
    this.revoke(row, 'ROTATED');
    return this.newRow(row.userId, row.family);
  }

  private revoke(row: RefreshRow, reason: RevokeReason): void {
    row.revokedAt = this.now;
    row.reason = reason;
  }

  private classifyReplay(row: RefreshRow): 'withinGrace' | 'ended' | 'reuse' {
    if (row.reason === 'ROTATED') {
      return this.now - row.revokedAt! <= GRACE_MS ? 'withinGrace' : 'reuse';
    }
    return row.reason === null ? 'reuse' : 'ended';
  }

  private familyLive(family: number): boolean {
    return [...this.rows.values()].some(
      (row) => row.family === family && row.revokedAt === null && row.expiresAt > this.now,
    );
  }

  private issueAccess(userId: string, token?: string | null): string {
    const issued = token ?? jwt(userId, ++this.serial);
    this.accessTokens.set(issued, { userId, valid: true });
    return issued;
  }

  private validUser(bearer: string): string | null {
    const token = this.accessTokens.get(bearer);
    return token?.valid ? token.userId : null;
  }

  private authUser(account: Account) {
    return {
      id: account.id,
      email: account.email,
      displayName: account.displayName,
      role: account.role,
      avatarUrl: null,
    };
  }

  private profile(userId: string) {
    return {
      ...this.authUser(this.accountOf(userId)),
      preferredCity: null,
      preferredState: null,
      travelRadiusKm: null,
      priceMin: null,
      priceMax: null,
      emailVerified: true,
      createdAt: '2026-01-01T00:00:00.000Z',
    };
  }

  private genresOf(userId: string) {
    const ids = this.accountOf(userId).genreIds;
    return flattenGenres(GENRE_TREE).filter((genre) => ids.includes(genre.id));
  }
}
