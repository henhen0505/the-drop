/**
 * No static imports of app-internal modules here. config/index.ts
 * validates process.env at module-load time, and utils/logger.ts
 * statically imports config -- so if either were imported at the top of
 * this file, they'd run before loadSecretsFromSsm has a chance to
 * populate process.env with SSM-fetched values (DB password, JWT
 * secret). Everything app-internal is loaded via dynamic import inside
 * main(), after secrets are in place.
 */
async function main(): Promise<void> {
  if (process.env.SSM_PARAM_PREFIX) {
    const { loadSecretsFromSsm } = await import('./config/secrets');
    await loadSecretsFromSsm(process.env.SSM_PARAM_PREFIX);
  }

  const { config } = await import('./config/index');
  const { logger } = await import('./utils/logger');

  if (config.loginThrottle.ephemeral) {
    // Only reachable outside deployed environments: config refuses to boot a deployed one without the secret.
    logger.warn(
      { event: 'login_throttle', outcome: 'ephemeral_secret' },
      'LOGIN_THROTTLE_SECRET is not set: device cookies and throttle state reset on restart',
    );
  }

  // Deployed, the schema is brought up to date before any app module loads or the port opens, so
  // new code never serves on an old schema. A rejection (a failed migration, an unreachable CA, a
  // lock held too long) reaches main().catch below: exit 1, nothing listens. Dev, e2e and tests
  // migrate through drizzle-kit instead.
  if (config.deployed) {
    const { runMigrations } = await import('./db/migrate');
    const { pgConnectionConfig } = await import('./db/client');
    await runMigrations({ connection: pgConnectionConfig, log: logger });
  }

  const { createApp } = await import('./app');
  const app = createApp();

  app.listen(config.port, () => {
    logger.info(`The Drop API listening on port ${config.port} [${config.env}]`);
  });

  // Start SQS poller if queue URL is configured (AWS deployments only)
  if (process.env.SQS_QUEUE_URL) {
    const { startPoller } = await import('./jobs/poller');
    startPoller(process.env.SQS_QUEUE_URL, logger);
  }
}

/**
 * What the fatal-startup line may print: the error's type, a code and (for a config error) the
 * names of the failing variables, nothing else. A Postgres
 * error carries row data in `detail` ("Failing row contains (...)") and `where`, and its `message`
 * can echo a value too ('invalid input syntax for type integer: "<value>"'); a config error echoes
 * the rejected env value. console.error would print all of it to the EB logs, past the logger's
 * errSerializer, which can't load here (it needs config). The migrator logs its own failure
 * through the scrubbed logger, with the code and the phase.
 */
const SAFE_TOKEN = /^[A-Za-z0-9_.-]{1,64}$/;

async function describeFatal(
  err: unknown,
): Promise<{ type: string; code?: string; paths?: string[] }> {
  const token = (value: unknown): string | undefined =>
    typeof value === 'string' && SAFE_TOKEN.test(value) ? value : undefined;
  const type =
    token(err instanceof Error ? err.constructor.name : undefined) ??
    token(err instanceof Error ? err.name : undefined) ??
    typeof err;

  let code: string | undefined;
  try {
    const { pgErrorCode } = await import('./utils/pg-error');
    code = pgErrorCode(err);
  } catch {
    // the import is pure; if it ever fails, fall through to the plain code walk
  }
  let current: unknown = err;
  for (let depth = 0; code === undefined && depth < 5; depth += 1) {
    if (typeof current !== 'object' || current === null) break;
    const { code: own, cause } = current as { code?: unknown; cause?: unknown };
    code = token(own);
    current = cause;
  }
  // ConfigError (config/index.ts) lists the failing variable names; no message, no values.
  const rawPaths =
    typeof err === 'object' && err !== null ? (err as { paths?: unknown }).paths : [];
  const paths = Array.isArray(rawPaths)
    ? rawPaths.map((p) => token(p)).filter((p): p is string => p !== undefined)
    : [];
  return { type, ...(code === undefined ? {} : { code }), ...(paths.length > 0 ? { paths } : {}) };
}

main().catch(async (err) => {
  try {
    console.error('Fatal startup error:', await describeFatal(err));
  } finally {
    process.exit(1);
  }
});
