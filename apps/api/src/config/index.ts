import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';

// 'true' / 'false' only, so a typo like 1 or yes fails boot instead of silently meaning false.
const booleanFlag = z
  .enum(['true', 'false'])
  .default('false')
  .transform((v) => v === 'true');

// Connection parameters db/client.ts owns. `options` can carry the startup ones as `-c name=value`,
// and query_timeout would turn on pg's client-side timeout, which leaves the query running on a
// connection that goes back to the pool.
const POOL_STARTUP_PARAMS = [
  'lock_timeout',
  'statement_timeout',
  'idle_in_transaction_session_timeout',
  'application_name',
  'options',
  'query_timeout',
] as const;

/**
 * Env var schema. Validated once at process startup so misconfiguration
 * fails loudly before the server accepts traffic, rather than surfacing
 * as an obscure runtime error later (e.g. an unparsable DATABASE_URL
 * breaking the first query).
 */
const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().positive().default(3000),
    DATABASE_URL: z
      .string()
      .min(1, 'DATABASE_URL is required')
      .url('DATABASE_URL must be a valid connection string'),
    JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
    // Postgres timeouts for the app pool (db/client.ts), in milliseconds. The minimums reject 0, which
    // would switch the setting off in Postgres, and a value typed in seconds. A lock wait must end in
    // 55P03, so the statement timeout has to exceed the lock timeout (refine below).
    DB_LOCK_TIMEOUT_MS: z.coerce.number().int().min(4_000).max(60_000).default(5_000),
    // Above 30 s a statement outlives CloudFront's origin timeout. The range allows it as an
    // incident lever only; a job that needs a long statement sets its own SET LOCAL.
    DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(5_000).max(600_000).default(15_000),
    DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .min(10_000)
      .max(3_600_000)
      .default(60_000),
    DB_POOL_ACQUIRE_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(60_000).default(5_000),
    // HMAC and HKDF input for the login throttle's bucket keys and device cookies. Required when
    // deployed; elsewhere an absent one becomes a per-process random secret. The PREVIOUS one is set
    // only during a rotation. Messages name the variable and never print a value.
    LOGIN_THROTTLE_SECRET: z
      .string()
      .min(32, 'LOGIN_THROTTLE_SECRET must be at least 32 characters')
      .optional(),
    LOGIN_THROTTLE_SECRET_PREVIOUS: z
      .string()
      .min(32, 'LOGIN_THROTTLE_SECRET_PREVIOUS must be at least 32 characters')
      .optional(),
    // Proxies in front of the app that append to X-Forwarded-For: 2 behind CloudFront and nginx, 1 behind
    // nginx alone, 0 with none. Set by CDK, never SSM. Required, and never 0, when deployed (below).
    TRUST_PROXY_HOPS: z.enum(['0', '1', '2']).optional(),
    // The X-Origin-Verify value CloudFront sends. Set if and only if TRUST_PROXY_HOPS=2 when deployed.
    ORIGIN_SECRET: z.string().min(32, 'ORIGIN_SECRET must be at least 32 characters').optional(),
    FRONTEND_URL: z.string().url().optional(),
    // Shown only on the login page's 429 state, so a throttled user can ask for a sign-in link.
    // Required when deployed (below). The message names the variable and never the value.
    SUPPORT_CONTACT: z.string().email('SUPPORT_CONTACT must be an email address').optional(),
    GOOGLE_CLIENT_ID: z.string().optional(),
    SPOTIFY_CLIENT_ID: z.string().optional(),
    SPOTIFY_CLIENT_SECRET: z.string().optional(),
    LASTFM_API_KEY: z.string().optional(),
    TICKETMASTER_API_KEY: z.string().optional(),
    JWT_ACCESS_EXPIRY: z.string().default('15m'),
    JWT_REFRESH_DAYS: z.coerce.number().int().positive().default(7),
    // A refresh token presented again within this many seconds of being rotated gets a 401 but
    // does not revoke the user's sessions (two tabs or a double send). 0 disables the grace.
    JWT_REFRESH_REUSE_GRACE_SECONDS: z.coerce.number().int().min(0).max(300).default(30),
    // architecture/dedup-engine.md "Review-Only Launch Mode": auto-merge stays off
    // until the first 50-100 decisions have been manually reviewed.
    DEDUP_AUTO_MERGE_ENABLED: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    DEDUP_AUTO_MERGE_THRESHOLD: z.coerce.number().min(0).max(1).default(0.85),
    DEDUP_REVIEW_THRESHOLD: z.coerce.number().min(0).max(1).default(0.55),
    // api-contracts.md "POST /submissions": a PROMOTER's submissions auto-publish once this many of
    // their earlier submissions have been approved (or merged) by an admin. 0 auto-publishes always.
    PROMOTER_AUTO_PUBLISH_AFTER: z.coerce.number().int().min(0).default(3),
    // Set by Elastic Beanstalk (see server.ts); declared here only so the dev-flag guard can see it.
    SSM_PARAM_PREFIX: z.string().optional(),
    // Node's own switch for TLS certificate checks. Declared so a deployed boot can refuse '0'.
    NODE_TLS_REJECT_UNAUTHORIZED: z.string().optional(),
    // Local-dev conveniences. Each is refused in production and on any SSM-backed (AWS) host.
    LOG_PRETTY: booleanFlag,
    DEV_LOG_RESET_LINKS: booleanFlag,
    DEV_EXPOSE_ERROR_DETAILS: booleanFlag,
  })
  .refine((e) => e.DEDUP_REVIEW_THRESHOLD < e.DEDUP_AUTO_MERGE_THRESHOLD, {
    message: 'DEDUP_REVIEW_THRESHOLD must be lower than DEDUP_AUTO_MERGE_THRESHOLD',
    path: ['DEDUP_REVIEW_THRESHOLD'],
  })
  .refine((e) => e.DB_STATEMENT_TIMEOUT_MS >= e.DB_LOCK_TIMEOUT_MS + 1_000, {
    message:
      'DB_STATEMENT_TIMEOUT_MS must be at least DB_LOCK_TIMEOUT_MS + 1000, so a lock wait ends in a lock timeout and not a statement timeout',
    path: ['DB_STATEMENT_TIMEOUT_MS'],
  })
  // pg lets query parameters in the connection string override the Pool's own timeouts, which would
  // switch them off (or set them to 0) without any sign. The message names the parameter, never the URL.
  .superRefine((e, ctx) => {
    let keys: string[];
    try {
      keys = [...new URL(e.DATABASE_URL).searchParams.keys()].map((k) => k.toLowerCase());
    } catch {
      return; // the url() check above already reported it
    }
    for (const reserved of POOL_STARTUP_PARAMS) {
      if (keys.includes(reserved)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `DATABASE_URL must not set the ${reserved} query parameter; db/client.ts owns the pool's settings`,
          path: ['DATABASE_URL'],
        });
      }
    }
  })
  // A deployed API reaches RDS over verified TLS with the pinned CA (db/client.ts). pg merges the
  // connection string over its `ssl` option, so `?sslmode=require` would replace the pinned CA with
  // an empty one and `?sslmode=disable` would turn TLS off. Refuse every query string, and the
  // switch that turns certificate checks off process-wide. Messages never print the URL.
  .superRefine((e, ctx) => {
    if (e.NODE_ENV !== 'production' && !e.SSM_PARAM_PREFIX) return;
    try {
      if (new URL(e.DATABASE_URL).search !== '') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'DATABASE_URL must not have a query string when NODE_ENV=production or SSM_PARAM_PREFIX is set; TLS settings belong to db/client.ts',
          path: ['DATABASE_URL'],
        });
      }
    } catch {
      // the url() check above already reported it
    }
    if (e.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'NODE_TLS_REJECT_UNAUTHORIZED=0 is not allowed when NODE_ENV=production or SSM_PARAM_PREFIX is set',
        path: ['NODE_TLS_REJECT_UNAUTHORIZED'],
      });
    }
  })
  // Dev-only flags must never be on in a deployed environment. "Deployed" is NODE_ENV=production
  // or an SSM prefix (same truthiness as server.ts, so '' is unset). Messages name the flag only.
  .superRefine((e, ctx) => {
    if (e.NODE_ENV !== 'production' && !e.SSM_PARAM_PREFIX) return;
    for (const flag of ['LOG_PRETTY', 'DEV_LOG_RESET_LINKS', 'DEV_EXPOSE_ERROR_DETAILS'] as const) {
      if (e[flag]) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${flag} is not allowed in production or when SSM_PARAM_PREFIX is set`,
          path: [flag],
        });
      }
    }
  })
  .superRefine((e, ctx) => {
    const fail = (path: string, message: string) =>
      ctx.addIssue({ code: z.ZodIssueCode.custom, message, path: [path] });
    const deployed = e.NODE_ENV === 'production' || !!e.SSM_PARAM_PREFIX;
    if (deployed && !e.LOGIN_THROTTLE_SECRET) {
      fail(
        'LOGIN_THROTTLE_SECRET',
        'LOGIN_THROTTLE_SECRET is required when NODE_ENV=production or SSM_PARAM_PREFIX is set',
      );
    }
    if (deployed && !e.SUPPORT_CONTACT) {
      fail(
        'SUPPORT_CONTACT',
        'SUPPORT_CONTACT is required when NODE_ENV=production or SSM_PARAM_PREFIX is set',
      );
    }
    if (e.LOGIN_THROTTLE_SECRET && e.LOGIN_THROTTLE_SECRET === e.JWT_SECRET) {
      fail('LOGIN_THROTTLE_SECRET', 'LOGIN_THROTTLE_SECRET must differ from JWT_SECRET');
    }
    const previous = e.LOGIN_THROTTLE_SECRET_PREVIOUS;
    if (previous) {
      if (!e.LOGIN_THROTTLE_SECRET) {
        fail(
          'LOGIN_THROTTLE_SECRET_PREVIOUS',
          'LOGIN_THROTTLE_SECRET_PREVIOUS requires LOGIN_THROTTLE_SECRET',
        );
      } else if (previous === e.LOGIN_THROTTLE_SECRET) {
        fail(
          'LOGIN_THROTTLE_SECRET_PREVIOUS',
          'LOGIN_THROTTLE_SECRET_PREVIOUS must differ from LOGIN_THROTTLE_SECRET',
        );
      }
      if (previous === e.JWT_SECRET) {
        fail(
          'LOGIN_THROTTLE_SECRET_PREVIOUS',
          'LOGIN_THROTTLE_SECRET_PREVIOUS must differ from JWT_SECRET',
        );
      }
    }
    // ORIGIN_SECRET is visible in CloudFront's config, so it must not double as another secret.
    const secret = e.ORIGIN_SECRET;
    if (secret) {
      for (const other of [
        'JWT_SECRET',
        'LOGIN_THROTTLE_SECRET',
        'LOGIN_THROTTLE_SECRET_PREVIOUS',
      ] as const) {
        if (secret === e[other]) fail('ORIGIN_SECRET', `ORIGIN_SECRET must differ from ${other}`);
      }
    }
    if (!deployed) return;
    // A wrong hop count puts every client in one bucket, or lets a forged X-Forwarded-For pick its own.
    if (e.TRUST_PROXY_HOPS === undefined) {
      fail(
        'TRUST_PROXY_HOPS',
        'TRUST_PROXY_HOPS is required when NODE_ENV=production or SSM_PARAM_PREFIX is set',
      );
    } else if (e.TRUST_PROXY_HOPS === '0') {
      fail(
        'TRUST_PROXY_HOPS',
        'TRUST_PROXY_HOPS must be 1 or 2 when NODE_ENV=production or SSM_PARAM_PREFIX is set',
      );
    }
    if (e.TRUST_PROXY_HOPS === '2' && !secret) {
      fail('ORIGIN_SECRET', 'ORIGIN_SECRET is required when TRUST_PROXY_HOPS=2');
    }
    if (e.TRUST_PROXY_HOPS !== '2' && secret) {
      fail('ORIGIN_SECRET', 'ORIGIN_SECRET is only allowed when TRUST_PROXY_HOPS=2');
    }
  })
  .refine((e) => !e.DEV_LOG_RESET_LINKS || !!e.FRONTEND_URL, {
    message: 'DEV_LOG_RESET_LINKS requires FRONTEND_URL',
    path: ['DEV_LOG_RESET_LINKS'],
  })
  // STEP 9 (revertible alone): an SSM-backed host is a deployed environment, and a deployed build
  // must run NODE_ENV=production (Secure refresh cookie, no dev affordances). infra/cdk sets it for
  // both stacks.
  .refine((e) => !e.SSM_PARAM_PREFIX || e.NODE_ENV === 'production', {
    message: 'SSM_PARAM_PREFIX requires NODE_ENV=production',
    path: ['NODE_ENV'],
  })
  // Without FRONTEND_URL, app.ts sends no CORS headers. That is fine for
  // same-origin setups, but production should state its origin: refuse to boot.
  .refine((e) => e.NODE_ENV !== 'production' || !!e.FRONTEND_URL, {
    message: 'FRONTEND_URL is required in production',
    path: ['FRONTEND_URL'],
  });

export type Env = z.infer<typeof envSchema>;

/**
 * Thrown for an invalid environment. `paths` are the failing variable names only, so a caller that
 * must not print the message (server.ts's fatal line: a zod message can echo the rejected value)
 * can still tell the operator which variables to fix.
 */
export class ConfigError extends Error {
  constructor(
    message: string,
    readonly paths: string[],
  ) {
    super(message);
    this.name = 'ConfigError';
  }
}

function loadEnv(): Env {
  const parsed = envSchema.safeParse(process.env);

  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n');
    // Fail fast: an invalid/missing env var at startup is a boundary
    // violation, not something to limp along with defaults.
    throw new ConfigError(
      `Invalid environment configuration:\n${details}`,
      parsed.error.issues.map((issue) => issue.path.join('.') || '(root)'),
    );
  }

  return parsed.data;
}

export const env = loadEnv();

export const config = {
  env: env.NODE_ENV,
  port: env.PORT,
  isProduction: env.NODE_ENV === 'production',
  // The one "deployed" test (the same as the dev-flag and secret checks above): the API migrates
  // the schema at boot and talks to Postgres over verified TLS.
  deployed: env.NODE_ENV === 'production' || !!env.SSM_PARAM_PREFIX,
  isTest: env.NODE_ENV === 'test',
  database: {
    url: env.DATABASE_URL,
    lockTimeoutMs: env.DB_LOCK_TIMEOUT_MS,
    statementTimeoutMs: env.DB_STATEMENT_TIMEOUT_MS,
    idleInTransactionTimeoutMs: env.DB_IDLE_IN_TRANSACTION_TIMEOUT_MS,
    poolAcquireTimeoutMs: env.DB_POOL_ACQUIRE_TIMEOUT_MS,
  },
  frontendUrl: env.FRONTEND_URL,
  // Read by createApp() at call time, not at import, so a test can flip it before creating an app.
  proxy: {
    trustHops: Number(env.TRUST_PROXY_HOPS ?? '0'),
    originSecret: env.ORIGIN_SECRET,
  },
  supportContact: env.SUPPORT_CONTACT,
  logging: {
    pretty: env.LOG_PRETTY,
  },
  // Refused at boot in production / on SSM hosts. Read at call time (config.devOnly.x), not
  // destructured at import, so a test can flip one.
  devOnly: {
    logResetLinks: env.DEV_LOG_RESET_LINKS,
    exposeErrorDetails: env.DEV_EXPOSE_ERROR_DETAILS,
  },
  google: {
    clientId: env.GOOGLE_CLIENT_ID,
  },
  spotify: {
    clientId: env.SPOTIFY_CLIENT_ID,
    clientSecret: env.SPOTIFY_CLIENT_SECRET,
  },
  lastfm: {
    apiKey: env.LASTFM_API_KEY,
  },
  ticketmaster: {
    apiKey: env.TICKETMASTER_API_KEY,
  },
  dedup: {
    autoMergeEnabled: env.DEDUP_AUTO_MERGE_ENABLED,
    autoMergeThreshold: env.DEDUP_AUTO_MERGE_THRESHOLD,
    reviewThreshold: env.DEDUP_REVIEW_THRESHOLD,
  },
  submissions: {
    promoterAutoPublishAfter: env.PROMOTER_AUTO_PUBLISH_AFTER,
  },
  jwt: {
    secret: env.JWT_SECRET,
    accessExpiry: env.JWT_ACCESS_EXPIRY,
    refreshDays: env.JWT_REFRESH_DAYS,
    refreshReuseGraceSeconds: env.JWT_REFRESH_REUSE_GRACE_SECONDS,
  },
  // Only a non-deployed process can reach the random branch (the schema requires the secret when
  // deployed). It resets device cookies and throttle keys on every restart, which server.ts warns about.
  loginThrottle: {
    secret: env.LOGIN_THROTTLE_SECRET
      ? Buffer.from(env.LOGIN_THROTTLE_SECRET, 'utf8')
      : randomBytes(32),
    previous: env.LOGIN_THROTTLE_SECRET_PREVIOUS
      ? Buffer.from(env.LOGIN_THROTTLE_SECRET_PREVIOUS, 'utf8')
      : undefined,
    ephemeral: !env.LOGIN_THROTTLE_SECRET,
  },
} as const;
