// The API steps of .github/workflows/deploy.yml that poll AWS:
//
//   node infra/cdk/scripts/deploy-api.mjs rollout   (env: SHA, EB_ENVIRONMENT, CLOUDFRONT_DIST_ID)
//   node infra/cdk/scripts/deploy-api.mjs verify    (env: SHA, CLOUDFRONT_DIST_ID)
//
// rollout points the EB environment at version SHA and waits until EB has finished and stays Green.
// verify then waits until the API answers on SHA through CloudFront, the only way in once BFD-2
// closed direct access. The AWS CLI, fetch, the clock and sleep are passed in, so
// test/deploy-api.test.ts checks every rule offline.

import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const SHA_PATTERN = /^[0-9a-f]{40}$/;

const EB_APPLICATION = 'the-drop-api-prod';

// Kills a hung AWS CLI call, so one stuck poll can't hold a loop long past its bound.
export const CLI_KILL_MS = 120_000;

export const ROLLOUT = {
  // 80 polls, 15 s apart. It covers the whole step: waiting for an earlier update to finish, the
  // update, the wait for Green, and the wait after an ERROR.
  timeoutMs: 20 * 60_000,
  intervalMs: 15_000,
  greenPolls: 3,
  // Where the ERROR check starts is the runner's clock minus this margin, moved forward past the
  // newest event EB already had before the update (see eventCutoff). The margin only matters when
  // EB has no recent event, and covers skew between the runner's clock and AWS's, both NTP-synced.
  clockSkewMs: 60_000,
  requestTimeoutMs: 10_000,
  // An update needs this much of the budget left, or it is not started: EB's update plus the Green
  // wait would outlast the deadline and the run would abandon an update nobody is watching.
  minUpdateMs: 12 * 60_000,
};

export const VERIFY = {
  timeoutMs: 3 * 60_000,
  intervalMs: 10_000,
  requestTimeoutMs: 10_000,
  // Good samples in a row, with a short gap, so a process that dies right after boot is caught.
  samples: 2,
  sampleGapMs: 5_000,
};

// Each loop checks its deadline before a pass, so its last pass can end after the deadline. The
// longest rollout pass is the first: describe, events, distribution lookup and update-environment
// (four CLI calls) plus the two probe requests. The longest verify pass is the lookup, the two
// requests and the sleep. deploy.yml's step timeouts must outlast these, so the script reports the
// failure, not GitHub.
export const WORST_CASE_MS = {
  rollout: ROLLOUT.timeoutMs + 4 * CLI_KILL_MS + 2 * ROLLOUT.requestTimeoutMs + ROLLOUT.intervalMs,
  verify: VERIFY.timeoutMs + CLI_KILL_MS + 2 * VERIFY.requestTimeoutMs + VERIFY.intervalMs,
};

export class DeployError extends Error {}

// AWS CLI v2 exit codes: 252 bad arguments, 253 bad credentials or config. runAws reports 127 when
// aws is not on PATH. None of these, and no permission error, gets better on the next poll.
const FATAL_EXIT_CODES = new Set([127, 252, 253]);
// Permission, credential and bad-request errors, and a distribution that doesn't exist.
const FATAL_ERROR = new RegExp(
  `\\((${[
    'AccessDenied',
    'AccessDeniedException',
    'UnauthorizedOperation',
    'InsufficientPrivileges',
    'InvalidClientTokenId',
    'InvalidAccessKeyId',
    'UnrecognizedClientException',
    'SignatureDoesNotMatch',
    'ExpiredToken',
    'ExpiredTokenException',
    'InvalidParameterValue',
    'InvalidParameterCombination',
    'NoSuchDistribution',
  ].join('|')})\\)|is not authorized to perform`,
);

/** Whether a failed CLI call is worth repeating on the next poll (throttling, a 5xx, the network). */
export function isTransient(result) {
  return !FATAL_EXIT_CODES.has(result.code) && !FATAL_ERROR.test(result.stderr);
}

function failure(what, result) {
  const detail = result.stderr.trim() || `exit code ${result.code}`;
  return { ok: false, transient: isTransient(result), message: `${what} failed: ${detail}` };
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Status, version label and health of the environment. Deleted environments are left out: with
 * them, Environments[0] can be a terminated environment of the same name.
 */
async function describeEnvironment(aws, environment) {
  const result = await aws([
    'elasticbeanstalk',
    'describe-environments',
    '--application-name',
    EB_APPLICATION,
    '--environment-names',
    environment,
    '--no-include-deleted',
    '--output',
    'json',
  ]);
  if (result.code !== 0) return failure('describe-environments', result);
  const parsed = parseJson(result.stdout);
  if (!Array.isArray(parsed?.Environments)) {
    return {
      ok: false,
      transient: true,
      message: 'describe-environments returned no Environments',
    };
  }
  const env = parsed.Environments[0];
  if (!env) {
    return { ok: false, transient: false, message: `EB environment ${environment} not found` };
  }
  return { ok: true, env: { status: env.Status, label: env.VersionLabel, health: env.Health } };
}

const ERROR_SEVERITIES = new Set(['ERROR', 'FATAL']);

/** Events at or after sinceMs. An event whose date doesn't parse counts. */
function eventsSince(events, sinceMs) {
  return events.filter((event) => {
    const at = Date.parse(event.EventDate);
    return Number.isNaN(at) || at >= sinceMs;
  });
}

/** ERROR and FATAL events at or after sinceMs. */
export function errorEventsSince(events, sinceMs) {
  return eventsSince(events, sinceMs).filter((event) => ERROR_SEVERITIES.has(event.Severity));
}

/**
 * Where the ERROR check starts. The runner's clock minus the skew margin, but never before the
 * newest event EB already has: it is stamped by AWS's clock, and everything the update causes comes
 * after it. That keeps an earlier deploy's errors out of this one.
 */
function eventCutoff(existingEvents, runnerCutoffMs) {
  let cutoff = runnerCutoffMs;
  for (const event of existingEvents) {
    const at = Date.parse(event.EventDate);
    if (!Number.isNaN(at)) cutoff = Math.max(cutoff, at + 1);
  }
  return cutoff;
}

/** Events of every severity since sinceMs, so the caller can tell EB is logging at all. */
async function describeEvents(aws, environment, sinceMs) {
  const result = await aws([
    'elasticbeanstalk',
    'describe-events',
    '--application-name',
    EB_APPLICATION,
    '--environment-name',
    environment,
    '--start-time',
    new Date(sinceMs).toISOString(),
    '--output',
    'json',
  ]);
  if (result.code !== 0) return failure('describe-events', result);
  const parsed = parseJson(result.stdout);
  if (!Array.isArray(parsed?.Events)) {
    return { ok: false, transient: true, message: 'describe-events returned no Events' };
  }
  return { ok: true, events: eventsSince(parsed.Events, sinceMs) };
}

// Statuses an update doesn't come back from.
const FAILED_STATUSES = new Set(['Aborting', 'Terminating', 'Terminated']);

/**
 * One poll's verdict: green when Ready on sha with Green health, wait for anything still in
 * progress or on another label, fail otherwise. Red fails only once EB reports Ready on sha;
 * mid-update states are waited on.
 */
export function judge(env, sha) {
  if (FAILED_STATUSES.has(env.status)) {
    return { state: 'fail', reason: `environment is ${env.status}` };
  }
  if (env.status !== 'Ready' || env.label !== sha) return { state: 'wait' };
  if (env.health === 'Red') {
    return { state: 'fail', reason: `environment is Ready on ${sha} but health is Red` };
  }
  return { state: env.health === 'Green' ? 'green' : 'wait' };
}

/** What EB says about a version that may already be live. rollout also asks CloudFront. */
function isAlreadyDeployed(env, sha) {
  return env.status === 'Ready' && env.label === sha && env.health === 'Green';
}

function formatEvents(events) {
  return events.map((event) => `${event.EventDate} ${event.Severity} ${event.Message}`).join('\n');
}

// An update (or a launch, or an abort of one) is still in flight.
const BUSY_STATUSES = new Set(['Launching', 'Updating', 'Aborting']);

async function pollEnvironment(aws, environment, sha, sinceMs) {
  const described = await describeEnvironment(aws, environment);
  if (!described.ok) {
    return { state: described.transient ? 'retry' : 'fail', reason: described.message };
  }
  const events = await describeEvents(aws, environment, sinceMs);
  if (!events.ok) return { state: events.transient ? 'retry' : 'fail', reason: events.message };
  const { status, label, health } = described.env;
  const errors = errorEventsSince(events.events, sinceMs);
  if (errors.length > 0) {
    return {
      state: 'fail',
      errored: true,
      status,
      reason: `EB reported errors during the deploy:\n${formatEvents(errors)}`,
    };
  }
  return {
    ...judge(described.env, sha),
    seen: `${status} ${label} ${health}`,
    sawEvent: events.events.length > 0,
  };
}

/**
 * Updates the environment to version sha and waits until EB reports Ready on sha with Green health
 * on greenPolls polls in a row, all inside one timeoutMs budget.
 *
 * - An update already in flight (a previous run's) is waited out first, since update-environment
 *   is rejected until EB is Ready.
 * - The update is not started with less than minUpdateMs of the budget left.
 * - The update is skipped when EB reports Ready, sha and Green and a probe through CloudFront
 *   already shows sha. EB's labels alone don't prove the instance runs it: after a failed build EB
 *   keeps the new label.
 * - Any ERROR event since the update fails the run, but only once EB has left Updating, so the
 *   deploy lock covers EB's whole update. Events EB already had before the update don't count.
 * - On an update, EB must also have logged an event since the cutoff before the run can pass. It
 *   logs one when an update starts, so an events call that returns nothing can't blind the check.
 * - A describe call that fails transiently is retried on the next poll and breaks the Green run,
 *   since nothing was seen.
 */
export async function rollout({
  sha,
  environment,
  distributionId,
  aws,
  fetch: fetchFn,
  now,
  sleep,
  log,
  ...limits
}) {
  const { timeoutMs, intervalMs, greenPolls, clockSkewMs, requestTimeoutMs, minUpdateMs } = {
    ...ROLLOUT,
    ...limits,
  };
  const startedMs = now();
  const deadline = startedMs + timeoutMs;
  const minutes = timeoutMs / 60_000;

  // Waits until EB can take an update, and records where this run's events start.
  async function waitUntilReady() {
    let last = 'nothing';
    while (now() < deadline) {
      const described = await describeEnvironment(aws, environment);
      if (!described.ok) {
        if (!described.transient) throw new DeployError(described.message);
        last = described.message;
        log(`${last}; retrying`);
      } else if (BUSY_STATUSES.has(described.env.status)) {
        last = described.env.status;
        log(`${environment} is ${last}; waiting for it to finish before updating`);
      } else {
        const runnerCutoffMs = now() - clockSkewMs;
        const events = await describeEvents(aws, environment, runnerCutoffMs);
        if (events.ok) {
          return { env: described.env, cutoffMs: eventCutoff(events.events, runnerCutoffMs) };
        }
        if (!events.transient) throw new DeployError(events.message);
        last = events.message;
        log(`${last}; retrying`);
      }
      await sleep(intervalMs);
    }
    throw new DeployError(
      `Timed out after ${minutes} minutes waiting for ${environment} to be ready for an update; last seen: ${last}`,
    );
  }

  // Whether the probe through CloudFront already shows sha. Only a settled lookup failure stops the
  // run; anything else means update.
  async function servesSha() {
    const found = await distributionDomain(aws, distributionId);
    if (!found.ok) {
      if (!found.transient) throw new DeployError(found.message);
      log(`${found.message}; updating`);
      return false;
    }
    const check = await checkApi(fetchFn, `https://${found.domain}`, sha, requestTimeoutMs);
    if (!check.ok) log(`CloudFront does not serve ${sha} yet (${check.reason}); updating`);
    return check.ok;
  }

  // After an ERROR event: waits (inside the budget) until EB leaves Updating, then fails.
  async function failOnceSettled(poll) {
    let status = poll.status;
    while (BUSY_STATUSES.has(status) && now() < deadline) {
      log(`${environment} is still ${status}; waiting for EB to finish before failing`);
      await sleep(intervalMs);
      const described = await describeEnvironment(aws, environment);
      if (described.ok) status = described.env.status;
      else if (!described.transient) break;
    }
    const note = BUSY_STATUSES.has(status)
      ? `\n${environment} was still ${status} when the wait ended`
      : '';
    throw new DeployError(poll.reason + note);
  }

  const { env, cutoffMs } = await waitUntilReady();

  let updated = false;
  if (isAlreadyDeployed(env, sha) && (await servesSha())) {
    log(
      `${environment} is already Ready on ${sha}, Green and served through CloudFront; not updating it`,
    );
  } else {
    const leftMs = deadline - now();
    if (leftMs < minUpdateMs) {
      throw new DeployError(
        `EB was busy for ${Math.round((now() - startedMs) / 60_000)} min; not starting an update with ${Math.floor(leftMs / 60_000)} min left. Re-run once ${environment} is Ready.`,
      );
    }
    const result = await aws([
      'elasticbeanstalk',
      'update-environment',
      '--environment-name',
      environment,
      '--version-label',
      sha,
      '--output',
      'json',
    ]);
    if (result.code !== 0) throw new DeployError(failure('update-environment', result).message);
    updated = true;
    log(`Updating ${environment} to ${sha}`);
  }

  let streak = 0;
  let sawEvent = false;
  let last = 'nothing';
  while (now() < deadline) {
    const poll = await pollEnvironment(aws, environment, sha, cutoffMs);
    if (poll.errored) await failOnceSettled(poll);
    if (poll.state === 'fail') throw new DeployError(poll.reason);
    if (poll.state === 'retry') {
      streak = 0;
      log(`${poll.reason}; retrying`);
    } else {
      streak = poll.state === 'green' ? streak + 1 : 0;
      last = poll.seen;
      sawEvent ||= poll.sawEvent;
      log(`${poll.seen} (Green ${streak}/${greenPolls})`);
      if (streak >= greenPolls) {
        if (sawEvent || !updated) return;
        log('Green, but EB has logged no event since the update; waiting for one');
      }
    }
    await sleep(intervalMs);
  }
  const noEvent = updated && !sawEvent ? '; EB logged no event since the update' : '';
  throw new DeployError(
    `Timed out after ${minutes} minutes waiting for ${environment} to be Ready and Green on ${sha}; last seen: ${last}${noEvent}`,
  );
}

/** The distribution's own *.cloudfront.net name, which answers whatever aliases it has. */
async function distributionDomain(aws, distributionId) {
  const result = await aws([
    'cloudfront',
    'get-distribution',
    '--id',
    distributionId,
    '--query',
    'Distribution.DomainName',
    '--output',
    'text',
  ]);
  if (result.code !== 0) return failure('cloudfront get-distribution', result);
  const domain = result.stdout.trim();
  if (!/^[a-z0-9]+\.cloudfront\.net$/.test(domain)) {
    return { ok: false, transient: false, message: `unexpected distribution domain "${domain}"` };
  }
  return { ok: true, domain };
}

async function get(fetchFn, url, timeoutMs) {
  try {
    const res = await fetchFn(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    const body = await res.text();
    return { status: res.status, type: res.headers.get('content-type') ?? '', body };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/** The version field of a health response, or null. */
function healthVersion(body) {
  const version = parseJson(body)?.version;
  return typeof version === 'string' ? version : null;
}

/** Whether the API at baseUrl serves sha and passes its guards, with the reason when not. */
export async function checkApi(fetchFn, baseUrl, sha, timeoutMs) {
  const health = await get(fetchFn, `${baseUrl}/api/v1/health`, timeoutMs);
  if (health.error) return { ok: false, reason: `GET /api/v1/health: ${health.error}` };
  if (health.status !== 200) {
    return { ok: false, reason: `GET /api/v1/health returned ${health.status}` };
  }
  const version = healthVersion(health.body);
  if (version !== sha) {
    return { ok: false, reason: `health reports version ${version}, want ${sha}` };
  }

  // Health is exempt from the origin-secret and proxy-chain guards, so only a guarded route
  // catches a wrong X-Origin-Verify value or a short X-Forwarded-For chain.
  const guarded = await get(fetchFn, `${baseUrl}/api/v1/genres`, timeoutMs);
  if (guarded.error) return { ok: false, reason: `GET /api/v1/genres: ${guarded.error}` };
  if (guarded.status !== 200 || !/^application\/json\b/.test(guarded.type)) {
    return {
      ok: false,
      reason: `GET /api/v1/genres returned ${guarded.status} ${guarded.type || '(no content type)'}`,
    };
  }
  return { ok: true };
}

/**
 * Waits until /api/v1/health through the distribution reports sha and a guarded GET returns 200,
 * on `samples` checks in a row. The /api/* behavior doesn't cache, so each poll reaches the
 * instance.
 */
export async function verify({
  sha,
  distributionId,
  aws,
  fetch: fetchFn,
  now,
  sleep,
  log,
  ...limits
}) {
  const { timeoutMs, intervalMs, requestTimeoutMs, samples, sampleGapMs } = {
    ...VERIFY,
    ...limits,
  };
  const deadline = now() + timeoutMs;
  let baseUrl;
  let good = 0;
  let last = 'nothing';
  while (now() < deadline) {
    if (!baseUrl) {
      const found = await distributionDomain(aws, distributionId);
      if (found.ok) {
        baseUrl = `https://${found.domain}`;
        log(`Checking ${baseUrl}`);
      } else if (!found.transient) {
        throw new DeployError(found.message);
      } else {
        last = found.message;
      }
    }
    if (baseUrl) {
      const check = await checkApi(fetchFn, baseUrl, sha, requestTimeoutMs);
      if (check.ok) {
        good += 1;
        log(`CloudFront serves ${sha} (${good}/${samples})`);
        if (good >= samples) return;
        last = `${good} of ${samples} good samples`;
        await sleep(sampleGapMs);
        continue;
      }
      good = 0;
      last = check.reason;
    }
    log(`${last}; retrying`);
    await sleep(intervalMs);
  }
  throw new DeployError(
    `CloudFront did not serve ${sha} within ${timeoutMs / 60_000} minutes; last: ${last}`,
  );
}

function requireEnv(env, name) {
  const value = env[name];
  if (!value) throw new DeployError(`${name} is not set`);
  return value;
}

/** Runs one subcommand. argv is the arguments after the script path. */
export async function main(argv, env, deps) {
  const [command] = argv;
  if (command !== 'rollout' && command !== 'verify') {
    throw new DeployError('usage: deploy-api.mjs rollout|verify');
  }
  const sha = env.SHA ?? '';
  if (!SHA_PATTERN.test(sha)) {
    throw new DeployError(`SHA must be a full lowercase commit SHA, got "${sha}"`);
  }
  if (command === 'rollout') {
    return rollout({
      ...deps,
      sha,
      environment: requireEnv(env, 'EB_ENVIRONMENT'),
      distributionId: requireEnv(env, 'CLOUDFRONT_DIST_ID'),
    });
  }
  return verify({ ...deps, sha, distributionId: requireEnv(env, 'CLOUDFRONT_DIST_ID') });
}

function runAws(args) {
  return new Promise((resolve) => {
    execFile(
      'aws',
      args,
      { timeout: CLI_KILL_MS, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        const code = typeof err.code === 'number' ? err.code : err.code === 'ENOENT' ? 127 : 1;
        resolve({ code, stdout, stderr: stderr || err.message });
      },
    );
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const deps = {
    aws: runAws,
    fetch: globalThis.fetch,
    now: Date.now,
    sleep: (ms) => delay(ms),
    log: (line) => console.log(line),
  };
  main(process.argv.slice(2), process.env, deps).catch((err) => {
    console.error(err instanceof DeployError ? err.message : err);
    process.exitCode = 1;
  });
}
