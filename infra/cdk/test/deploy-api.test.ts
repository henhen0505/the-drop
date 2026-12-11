import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  CLI_KILL_MS,
  DeployError,
  ROLLOUT,
  VERIFY,
  WORST_CASE_MS,
  checkApi,
  errorEventsSince,
  isTransient,
  judge,
  main,
  rollout,
  verify,
} from '../scripts/deploy-api.mjs';

// Every AWS CLI call, fetch, the clock and sleep are fakes: nothing here touches AWS or the network,
// and sleep only moves the fake clock forward.

const SHA = '0123456789abcdef0123456789abcdef01234567';
const OLD = 'fedcba9876543210fedcba9876543210fedcba98';
const ENV = 'the-drop-api-prod';
const T0 = Date.parse('2026-12-11T12:00:00.000Z');
const DOMAIN = 'd111111abcdef8.cloudfront.net';

interface Reply {
  code: number;
  stdout?: string;
  stderr?: string;
}

interface EbEvent {
  EventDate: string;
  Severity: string;
  Message: string;
}

const ok = (body: unknown): Reply => ({ code: 0, stdout: JSON.stringify(body) });

const env = (Status: string, VersionLabel: string, Health: string): Reply =>
  ok({
    Environments: [{ EnvironmentName: ENV, ApplicationName: ENV, Status, VersionLabel, Health }],
  });

const READY_OLD = env('Ready', OLD, 'Green');
const UPDATING = env('Updating', SHA, 'Grey');
const UPDATING_OLD = env('Updating', OLD, 'Grey');
const GREEN = env('Ready', SHA, 'Green');
const YELLOW = env('Ready', SHA, 'Yellow');
const RED = env('Ready', SHA, 'Red');

const throttled = (operation: string): Reply => ({
  code: 254,
  stderr: `\nAn error occurred (Throttling) when calling the ${operation} operation (reached max retries: 2): Rate exceeded\n`,
});

const accessDenied = (operation: string, action: string): Reply => ({
  code: 254,
  stderr: `\nAn error occurred (AccessDenied) when calling the ${operation} operation: User: arn:aws:iam::123456789012:user/the-drop-deploy is not authorized to perform: ${action}\n`,
});

// The CLI prints microseconds and an offset.
const stamp = (ms: number) => new Date(ms).toISOString().replace('Z', '000+00:00');

const event = (
  offsetMs: number,
  Severity = 'ERROR',
  Message = 'Failed to deploy application.',
): EbEvent => ({ EventDate: stamp(T0 + offsetMs), Severity, Message });

function fakeClock() {
  let t = T0;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
    advance: (ms: number) => {
      t += ms;
    },
    elapsed: () => t - T0,
  };
}

interface FakeAwsOptions {
  /** describe-environments replies in order, the first one for the pre-update check. The last repeats. */
  environments?: Reply[];
  /**
   * Events EB has recorded, each shown once the clock reaches its date, or a reply per
   * describe-events call that is given the events the update itself caused so far.
   */
  events?: EbEvent[] | ((args: string[], own: EbEvent[]) => Reply);
  update?: Reply;
  onUpdate?: () => void;
  distribution?: Reply[];
  /** Leaves out the INFO event EB records when an update starts. */
  silentUpdate?: boolean;
}

function fakeAws(options: FakeAwsOptions, now: () => number = () => T0) {
  const calls: string[][] = [];
  const own: EbEvent[] = [];
  let envIndex = 0;
  let distIndex = 0;
  const pick = (replies: Reply[], index: number) => replies[Math.min(index, replies.length - 1)]!;

  const aws = async (args: string[]): Promise<Reply> => {
    calls.push(args);
    const operation = `${args[0]} ${args[1]}`;
    if (operation === 'elasticbeanstalk describe-environments') {
      return pick(options.environments ?? [GREEN], envIndex++);
    }
    if (operation === 'elasticbeanstalk describe-events') {
      if (typeof options.events === 'function') return options.events(args, own);
      const recorded = [...(options.events ?? []), ...own];
      return ok({ Events: recorded.filter((e) => Date.parse(e.EventDate) <= now()) });
    }
    if (operation === 'elasticbeanstalk update-environment') {
      options.onUpdate?.();
      const reply = options.update ?? ok({ EnvironmentName: ENV, Status: 'Updating' });
      if (reply.code === 0 && !options.silentUpdate) {
        own.push({
          EventDate: stamp(now()),
          Severity: 'INFO',
          Message: 'Environment update is starting.',
        });
      }
      return reply;
    }
    if (operation === 'cloudfront get-distribution') {
      return pick(options.distribution ?? [{ code: 0, stdout: `${DOMAIN}\n` }], distIndex++);
    }
    throw new Error(`unexpected aws call: ${args.join(' ')}`);
  };

  const count = (operation: string) =>
    calls.filter((args) => `${args[0]} ${args[1]}` === operation).length;
  const argOf = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

  return { aws, calls, count, argOf };
}

type FetchReply = Response | Error;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
const health = (version: string | null, status = 200) =>
  json({ status: status === 200 ? 'ok' : 'degraded', version }, status);
const html = (status: number) =>
  new Response('<html><body>error</body></html>', {
    status,
    headers: { 'content-type': 'text/html' },
  });
const GENRES = () => json({ data: [] });

type Routes = Record<string, (() => FetchReply)[]>;

/** fetch that answers each path from its own list, in order; the last reply repeats. */
function fakeFetch(routes: Routes) {
  const urls: string[] = [];
  const index: Record<string, number> = {};
  const fetchFn = async (url: string) => {
    urls.push(url);
    const path = new URL(url).pathname;
    const replies = routes[path];
    if (!replies) throw new Error(`unexpected fetch: ${url}`);
    const i = index[path] ?? 0;
    index[path] = i + 1;
    const reply = replies[Math.min(i, replies.length - 1)]!();
    if (reply instanceof Error) throw reply;
    return reply;
  };
  return { fetchFn, urls };
}

/** CloudFront serving SHA. */
const SERVING: Routes = { '/api/v1/health': [() => health(SHA)], '/api/v1/genres': [GENRES] };
/** CloudFront still serving the old version. */
const SERVING_OLD: Routes = { '/api/v1/health': [() => health(OLD)], '/api/v1/genres': [GENRES] };

function startRollout(
  options: FakeAwsOptions,
  limits: Record<string, number> = {},
  routes: Routes = SERVING,
) {
  const clock = fakeClock();
  const fake = fakeAws(options, clock.now);
  const http = fakeFetch(routes);
  const logs: string[] = [];
  const run = rollout({
    sha: SHA,
    environment: ENV,
    distributionId: 'E2EXAMPLE123',
    aws: fake.aws,
    fetch: http.fetchFn,
    now: clock.now,
    sleep: clock.sleep,
    log: (line: string) => logs.push(line),
    ...limits,
  });
  return { run, fake, http, clock, logs };
}

/** Pre-update check on the old version, one Updating poll, then the given polls. */
const deploying = (...polls: Reply[]): Reply[] => [READY_OLD, UPDATING, ...polls];

const eventCalls = (fake: ReturnType<typeof fakeAws>) =>
  fake.calls.filter((args) => args[1] === 'describe-events');

describe('rollout: EB events since the update', () => {
  it('fails on an ERROR event dated after the update', async () => {
    const { run } = startRollout({
      environments: deploying(GREEN),
      events: [event(30_000, 'ERROR', 'Failed to deploy application.')],
    });
    await expect(run).rejects.toThrow(DeployError);
    await expect(run).rejects.toThrow(/Failed to deploy application/);
  });

  it('fails on a FATAL event', async () => {
    const { run } = startRollout({
      environments: deploying(GREEN),
      events: [event(30_000, 'FATAL', 'Instance deployment failed.')],
    });
    await expect(run).rejects.toThrow(/Instance deployment failed/);
  });

  it('fails as soon as the error shows up, without waiting for health', async () => {
    let call = 0;
    const { run, fake } = startRollout({
      environments: [READY_OLD, UPDATING, UPDATING, UPDATING, RED],
      events: (_args, own) => ok({ Events: ++call < 4 ? own : [...own, event(40_000)] }),
    });
    await expect(run).rejects.toThrow(/Failed to deploy application/);
    // The pre-check, three polls, and one more while EB finishes the update.
    expect(fake.count('elasticbeanstalk describe-environments')).toBe(1 + 3 + 1);
  });

  it('ignores an ERROR event from before the cutoff', async () => {
    const before = event(-ROLLOUT.clockSkewMs - 1_000, 'ERROR', 'An earlier deploy failed.');
    const { run } = startRollout({
      environments: deploying(GREEN, GREEN, GREEN),
      events: [before],
    });
    await expect(run).resolves.toBeUndefined();
  });

  it('ignores an ERROR event EB already had when the update started (an earlier deploy)', async () => {
    const { run } = startRollout({
      environments: deploying(GREEN, GREEN, GREEN),
      events: [event(-30_000, 'ERROR', 'An earlier deploy failed.')],
    });
    await expect(run).resolves.toBeUndefined();
  });

  it('still fails on an ERROR event that comes after the earlier deploy errors', async () => {
    const { run } = startRollout({
      environments: deploying(GREEN, GREEN, GREEN),
      events: [
        event(-30_000, 'ERROR', 'An earlier deploy failed.'),
        event(20_000, 'ERROR', 'This deploy failed.'),
      ],
    });
    const err = await run.catch((e: Error) => e);
    expect(err).toBeInstanceOf(DeployError);
    expect((err as Error).message).toContain('This deploy failed.');
    expect((err as Error).message).not.toContain('An earlier deploy failed.');
  });

  it('ignores WARN and INFO events', async () => {
    const { run } = startRollout({
      environments: deploying(GREEN, GREEN, GREEN),
      events: [
        event(10_000, 'WARN', 'Environment health has transitioned from Ok to Warning.'),
        event(20_000, 'INFO', 'Environment update is starting.'),
      ],
    });
    await expect(run).resolves.toBeUndefined();
  });

  it('asks EB for the application and environment from a cutoff taken before update-environment', async () => {
    const clock = fakeClock();
    const fake = fakeAws(
      {
        environments: deploying(GREEN, GREEN, GREEN),
        // update-environment itself takes 30 s; the cutoff must not move with it.
        onUpdate: () => clock.advance(30_000),
      },
      clock.now,
    );
    await rollout({
      sha: SHA,
      environment: ENV,
      distributionId: 'E2EXAMPLE123',
      aws: fake.aws,
      fetch: fakeFetch(SERVING).fetchFn,
      now: clock.now,
      sleep: clock.sleep,
      log: () => {},
    });

    const calls = eventCalls(fake);
    expect(calls.length).toBeGreaterThan(1);
    for (const args of calls) {
      expect(fake.argOf(args, '--application-name')).toBe('the-drop-api-prod');
      expect(fake.argOf(args, '--environment-name')).toBe(ENV);
      expect(fake.argOf(args, '--start-time')).toBe('2026-12-11T11:59:00.000Z');
      // The positive control needs events of every severity.
      expect(args).not.toContain('--severity');
    }
  });

  it("moves the cutoff past the newest event EB already has, on EB's own clock", async () => {
    const { run, fake } = startRollout({
      environments: deploying(GREEN, GREEN, GREEN),
      events: [event(-40_000), event(-30_000, 'ERROR', 'An earlier deploy failed.')],
    });
    await run;
    const starts = eventCalls(fake).map((args) => fake.argOf(args, '--start-time'));
    // The first call is the look before the update; the rest start 1 ms after the newest event.
    expect(starts[0]).toBe('2026-12-11T11:59:00.000Z');
    expect(starts.length).toBeGreaterThan(1);
    for (const start of starts.slice(1)) expect(start).toBe('2026-12-11T11:59:30.001Z');
  });

  it('never moves the cutoff before the clock-skew margin, whatever EB already has', async () => {
    const { run, fake } = startRollout({
      environments: deploying(GREEN, GREEN, GREEN),
      events: [event(-ROLLOUT.clockSkewMs - 10_000)],
    });
    await run;
    for (const args of eventCalls(fake)) {
      expect(fake.argOf(args, '--start-time')).toBe('2026-12-11T11:59:00.000Z');
    }
  });

  it('counts an ERROR event whose date does not parse, trusting the server-side cutoff', () => {
    expect(
      errorEventsSince([{ EventDate: 'garbage', Severity: 'ERROR', Message: 'x' }], T0),
    ).toHaveLength(1);
  });
});

describe('rollout: EB has to show it saw the update', () => {
  it('does not pass on Green alone when EB has logged nothing since the update', async () => {
    const { run, clock } = startRollout({
      environments: deploying(GREEN),
      silentUpdate: true,
      events: [],
    });
    await expect(run).rejects.toThrow(/Timed out after 20 minutes.*EB logged no event/);
    expect(clock.elapsed()).toBe(ROLLOUT.timeoutMs);
  });

  it('does not count an event from before the update', async () => {
    const { run } = startRollout({
      environments: deploying(GREEN),
      silentUpdate: true,
      events: [event(-30_000, 'INFO', 'Environment health has transitioned from Ok to Warning.')],
    });
    await expect(run).rejects.toThrow(/EB logged no event/);
  });

  it('waits for the first event, then passes', async () => {
    const { run, clock, logs } = startRollout({
      environments: deploying(GREEN),
      silentUpdate: true,
      events: [event(60_000, 'INFO', 'Environment update is starting.')],
    });
    await expect(run).resolves.toBeUndefined();
    expect(clock.elapsed()).toBe(60_000);
    expect(logs.some((line) => line.includes('no event since the update'))).toBe(true);
  });

  it('is not needed when the update was skipped', async () => {
    const { run, fake } = startRollout({ environments: [GREEN], events: [] });
    await expect(run).resolves.toBeUndefined();
    expect(fake.count('elasticbeanstalk update-environment')).toBe(0);
  });

  it('names the application on every describe-environments call', async () => {
    const { run, fake } = startRollout({ environments: deploying(GREEN, GREEN, GREEN) });
    await run;
    const calls = fake.calls.filter((args) => args[1] === 'describe-environments');
    expect(calls.length).toBeGreaterThan(1);
    for (const args of calls) expect(fake.argOf(args, '--application-name')).toBe(ENV);
  });
});

describe('rollout: a previous update still in flight', () => {
  it('waits for EB to leave Updating before calling update-environment', async () => {
    let describesAtUpdate = -1;
    const clock = fakeClock();
    const fake = fakeAws(
      {
        environments: [UPDATING_OLD, UPDATING_OLD, READY_OLD, UPDATING, GREEN],
        onUpdate: () => {
          describesAtUpdate = fake.count('elasticbeanstalk describe-environments');
        },
      },
      clock.now,
    );
    await rollout({
      sha: SHA,
      environment: ENV,
      distributionId: 'E2EXAMPLE123',
      aws: fake.aws,
      fetch: fakeFetch(SERVING).fetchFn,
      now: clock.now,
      sleep: clock.sleep,
      log: () => {},
    });
    expect(describesAtUpdate).toBe(3);
    expect(fake.count('elasticbeanstalk update-environment')).toBe(1);
  });

  it('waits out an update that is being aborted or launched too', async () => {
    let describesAtUpdate = -1;
    const clock = fakeClock();
    const fake = fakeAws(
      {
        environments: [
          env('Aborting', OLD, 'Grey'),
          env('Launching', OLD, 'Grey'),
          READY_OLD,
          GREEN,
        ],
        onUpdate: () => {
          describesAtUpdate = fake.count('elasticbeanstalk describe-environments');
        },
      },
      clock.now,
    );
    await rollout({
      sha: SHA,
      environment: ENV,
      distributionId: 'E2EXAMPLE123',
      aws: fake.aws,
      fetch: fakeFetch(SERVING).fetchFn,
      now: clock.now,
      sleep: clock.sleep,
      log: () => {},
    });
    expect(describesAtUpdate).toBe(3);
  });

  it('does not start an update when the wait for an earlier one left too little time', async () => {
    const busy = Array.from({ length: 60 }, () => UPDATING_OLD);
    const { run, fake, clock } = startRollout({ environments: [...busy, READY_OLD, GREEN] });
    await expect(run).rejects.toThrow(
      /EB was busy for 15 min; not starting an update with 5 min left/,
    );
    expect(fake.count('elasticbeanstalk update-environment')).toBe(0);
    expect(clock.elapsed()).toBe(15 * 60_000);
  });

  it('still updates after a short wait', async () => {
    const busy = Array.from({ length: 4 }, () => UPDATING_OLD);
    const { run, fake } = startRollout({ environments: [...busy, READY_OLD, UPDATING, GREEN] });
    await expect(run).resolves.toBeUndefined();
    expect(fake.count('elasticbeanstalk update-environment')).toBe(1);
  });

  it('updates with exactly the minimum budget left', async () => {
    const waitMs = ROLLOUT.timeoutMs - ROLLOUT.minUpdateMs;
    const busy = Array.from({ length: waitMs / ROLLOUT.intervalMs }, () => UPDATING_OLD);
    const { run, fake } = startRollout({ environments: [...busy, READY_OLD, UPDATING, GREEN] });
    await run.catch(() => {});
    expect(fake.count('elasticbeanstalk update-environment')).toBe(1);
  });

  it('gives up inside the budget when EB never leaves Updating, without updating', async () => {
    const { run, fake, clock } = startRollout({ environments: [UPDATING_OLD] });
    await expect(run).rejects.toThrow(
      /Timed out after 20 minutes waiting for the-drop-api-prod to be ready for an update; last seen: Updating/,
    );
    expect(fake.count('elasticbeanstalk update-environment')).toBe(0);
    expect(clock.elapsed()).toBe(ROLLOUT.timeoutMs);
  });

  it('retries a transient failure of the pre-update look', async () => {
    let call = 0;
    const { run, fake } = startRollout({
      environments: [READY_OLD, READY_OLD, UPDATING, GREEN],
      events: (_args, own) => (++call === 1 ? throttled('DescribeEvents') : ok({ Events: own })),
    });
    await expect(run).resolves.toBeUndefined();
    expect(fake.count('elasticbeanstalk update-environment')).toBe(1);
    // Retried, so the second look comes after the first environment read again.
    expect(fake.count('elasticbeanstalk describe-environments')).toBeGreaterThanOrEqual(2);
  });

  it('stops before updating when the pre-update look is denied', async () => {
    const { run, fake } = startRollout({
      environments: [READY_OLD],
      events: () => accessDenied('DescribeEvents', 'elasticbeanstalk:DescribeEvents'),
    });
    await expect(run).rejects.toThrow(/AccessDenied/);
    expect(fake.count('elasticbeanstalk update-environment')).toBe(0);
  });
});

describe('rollout: holding the lock through a failed update', () => {
  it('keeps polling until EB leaves Updating, then fails naming the ERROR event', async () => {
    const { run, fake, clock } = startRollout({
      environments: [READY_OLD, UPDATING, UPDATING, UPDATING, UPDATING, RED],
      events: [event(5_000)],
    });
    await expect(run).rejects.toThrow(/Failed to deploy application/);
    // Poll 2 sees the error; two more reads follow until Ready.
    expect(fake.count('elasticbeanstalk describe-environments')).toBe(1 + 2 + 3);
    expect(clock.elapsed()).toBe((1 + 3) * ROLLOUT.intervalMs);
  });

  it('fails inside the budget when EB stays Updating, and says so', async () => {
    const { run, clock } = startRollout({
      environments: [READY_OLD, UPDATING],
      events: [event(5_000)],
    });
    await expect(run).rejects.toThrow(
      /Failed to deploy application[\s\S]*still Updating when the wait ended/,
    );
    expect(clock.elapsed()).toBe(ROLLOUT.timeoutMs);
  });

  it('does not add a note when EB had already settled', async () => {
    const { run } = startRollout({ environments: deploying(GREEN), events: [event(30_000)] });
    const err = await run.catch((e: Error) => e);
    expect((err as Error).message).not.toContain('still');
  });

  it('keeps waiting through a transient describe failure', async () => {
    const { run, fake } = startRollout({
      environments: [READY_OLD, UPDATING, UPDATING, throttled('DescribeEnvironments'), RED],
      events: [event(5_000)],
    });
    await expect(run).rejects.toThrow(/Failed to deploy application/);
    expect(fake.count('elasticbeanstalk describe-environments')).toBe(1 + 2 + 2);
  });

  it('reports the ERROR event, not a permission error, when the wait cannot continue', async () => {
    const { run, clock } = startRollout({
      environments: [
        READY_OLD,
        UPDATING,
        UPDATING,
        accessDenied('DescribeEnvironments', 'elasticbeanstalk:DescribeEnvironments'),
      ],
      events: [event(5_000)],
    });
    const err = await run.catch((e: Error) => e);
    expect((err as Error).message).toContain('Failed to deploy application');
    expect((err as Error).message).not.toContain('AccessDenied');
    expect(clock.elapsed()).toBeLessThan(ROLLOUT.timeoutMs);
  });
});

describe('rollout: health', () => {
  it('passes on the third consecutive Green poll on the SHA', async () => {
    const { run, fake, logs } = startRollout({ environments: deploying(GREEN, GREEN, GREEN) });
    await expect(run).resolves.toBeUndefined();
    // Pre-check, Updating, then three Green polls and no more.
    expect(fake.count('elasticbeanstalk describe-environments')).toBe(5);
    expect(fake.count('elasticbeanstalk update-environment')).toBe(1);
    expect(logs).toContain(`Ready ${SHA} Green (Green 3/3)`);
  });

  it('never passes when Green comes at most twice in a row', async () => {
    const polls = Array.from({ length: 100 }, (_, i) => (i % 3 === 2 ? YELLOW : GREEN));
    const { run } = startRollout({ environments: [READY_OLD, ...polls] });
    await expect(run).rejects.toThrow(/Timed out after 20 minutes/);
  });

  it('starts the count again after a non-Green poll', async () => {
    const { run, fake } = startRollout({
      environments: deploying(GREEN, GREEN, YELLOW, GREEN, GREEN, GREEN),
    });
    await expect(run).resolves.toBeUndefined();
    expect(fake.count('elasticbeanstalk describe-environments')).toBe(8);
  });

  it('keeps waiting while EB is Ready on another version label, then times out after 20 minutes', async () => {
    const { run, fake, clock } = startRollout({ environments: [READY_OLD, UPDATING, READY_OLD] });
    await expect(run).rejects.toThrow(
      /Timed out after 20 minutes.*last seen: Ready fedcba98\w+ Green/,
    );
    expect(clock.elapsed()).toBe(ROLLOUT.timeoutMs);
    // 80 polls 15 s apart, plus the pre-check.
    expect(fake.count('elasticbeanstalk describe-environments')).toBe(1 + 80);
  });

  it('keeps waiting while the update is in progress', async () => {
    const { run } = startRollout({
      environments: deploying(UPDATING, UPDATING, GREEN, GREEN, GREEN),
    });
    await expect(run).resolves.toBeUndefined();
  });

  it('fails at once when Ready on the SHA with Red health', async () => {
    const { run, fake } = startRollout({ environments: deploying(RED) });
    await expect(run).rejects.toThrow(/Ready on 0123456789\w+ but health is Red/);
    expect(fake.count('elasticbeanstalk describe-environments')).toBe(3);
  });

  it('waits through Red while the update is still in progress', async () => {
    const { run } = startRollout({
      environments: deploying(env('Updating', SHA, 'Red'), GREEN, GREEN, GREEN),
    });
    await expect(run).resolves.toBeUndefined();
  });

  it.each(['Aborting', 'Terminating', 'Terminated'])(
    'fails at once when the environment is %s',
    async (status) => {
      const { run, fake } = startRollout({ environments: deploying(env(status, SHA, 'Grey')) });
      await expect(run).rejects.toThrow(`environment is ${status}`);
      expect(fake.count('elasticbeanstalk describe-environments')).toBe(3);
    },
  );

  it('fails when the environment does not exist', async () => {
    const { run, fake } = startRollout({ environments: [ok({ Environments: [] })] });
    await expect(run).rejects.toThrow(`EB environment ${ENV} not found`);
    expect(fake.count('elasticbeanstalk update-environment')).toBe(0);
  });

  it('leaves out terminated environments of the same name', async () => {
    const { run, fake } = startRollout({ environments: deploying(GREEN, GREEN, GREEN) });
    await run;
    for (const args of fake.calls.filter((a) => a[1] === 'describe-environments')) {
      expect(args).toContain('--no-include-deleted');
      expect(fake.argOf(args, '--environment-names')).toBe(ENV);
    }
  });
});

describe('rollout: describe failures', () => {
  it('retries a throttled describe-environments instead of failing', async () => {
    const { run, logs } = startRollout({
      environments: deploying(
        throttled('DescribeEnvironments'),
        throttled('DescribeEnvironments'),
        GREEN,
        GREEN,
        GREEN,
      ),
    });
    await expect(run).resolves.toBeUndefined();
    expect(logs.filter((line) => line.includes('(Throttling)'))).toHaveLength(2);
  });

  it('retries a failed describe-events instead of failing', async () => {
    let call = 0;
    const { run } = startRollout({
      environments: deploying(GREEN, GREEN, GREEN, GREEN),
      events: (_args, own) => (++call === 3 ? throttled('DescribeEvents') : ok({ Events: own })),
    });
    await expect(run).resolves.toBeUndefined();
  });

  it('retries a network failure and output that is not JSON', async () => {
    const { run } = startRollout({
      environments: deploying(
        { code: 255, stderr: 'Could not connect to the endpoint URL' },
        { code: 0, stdout: 'not json' },
        GREEN,
        GREEN,
        GREEN,
      ),
    });
    await expect(run).resolves.toBeUndefined();
  });

  it('starts the Green count again after a failed poll', async () => {
    const { run, fake } = startRollout({
      environments: deploying(GREEN, GREEN, throttled('DescribeEnvironments'), GREEN, GREEN, GREEN),
    });
    await expect(run).resolves.toBeUndefined();
    expect(fake.count('elasticbeanstalk describe-environments')).toBe(8);
  });

  it('times out when describe keeps failing', async () => {
    const { run } = startRollout({ environments: [READY_OLD, throttled('DescribeEnvironments')] });
    await expect(run).rejects.toThrow(/Timed out after 20 minutes/);
  });

  it('stops at once on a permission error', async () => {
    const { run, fake } = startRollout({
      environments: deploying(GREEN),
      events: () => accessDenied('DescribeEvents', 'elasticbeanstalk:DescribeEvents'),
    });
    await expect(run).rejects.toThrow(/AccessDenied/);
    expect(fake.count('elasticbeanstalk describe-events')).toBe(1);
  });

  it.each([
    ['a transient error', throttled('DescribeEvents'), true],
    [
      'a 5xx',
      {
        code: 254,
        stderr: 'An error occurred (InternalFailure) when calling the DescribeEvents operation',
      },
      true,
    ],
    ['a network error', { code: 255, stderr: 'Could not connect to the endpoint URL' }, true],
    ['a killed call', { code: 1, stderr: 'Command failed: aws' }, true],
    ['AccessDenied', accessDenied('DescribeEvents', 'elasticbeanstalk:DescribeEvents'), false],
    [
      'AccessDeniedException',
      { code: 254, stderr: 'An error occurred (AccessDeniedException) when calling' },
      false,
    ],
    [
      'InvalidClientTokenId',
      { code: 254, stderr: 'An error occurred (InvalidClientTokenId) when calling' },
      false,
    ],
    [
      'SignatureDoesNotMatch',
      { code: 254, stderr: 'An error occurred (SignatureDoesNotMatch) when calling' },
      false,
    ],
    [
      'NoSuchDistribution',
      {
        code: 254,
        stderr:
          'An error occurred (NoSuchDistribution) when calling the GetDistribution operation: The specified distribution does not exist.',
      },
      false,
    ],
    [
      'InvalidParameterValue',
      { code: 254, stderr: 'An error occurred (InvalidParameterValue) when calling' },
      false,
    ],
    [
      'InvalidParameterCombination',
      { code: 254, stderr: 'An error occurred (InvalidParameterCombination) when calling' },
      false,
    ],
    [
      'ExpiredToken',
      {
        code: 254,
        stderr:
          'An error occurred (ExpiredToken) when calling the DescribeEvents operation: The security token included in the request is expired',
      },
      false,
    ],
    [
      'ExpiredTokenException',
      { code: 254, stderr: 'An error occurred (ExpiredTokenException) when calling' },
      false,
    ],
    [
      'InsufficientPrivileges',
      { code: 254, stderr: 'An error occurred (InsufficientPrivileges) when calling' },
      false,
    ],
    [
      'InvalidAccessKeyId',
      { code: 254, stderr: 'An error occurred (InvalidAccessKeyId) when calling' },
      false,
    ],
    [
      'UnrecognizedClientException',
      { code: 254, stderr: 'An error occurred (UnrecognizedClientException) when calling' },
      false,
    ],
    [
      'a CLI usage error',
      { code: 252, stderr: 'aws: error: argument --severity: Invalid choice' },
      false,
    ],
    ['missing credentials', { code: 253, stderr: 'Unable to locate credentials.' }, false],
    ['aws missing from PATH', { code: 127, stderr: 'spawn aws ENOENT' }, false],
  ])('isTransient for %s', (_name, reply, expected) => {
    expect(isTransient({ stdout: '', ...reply })).toBe(expected);
  });
});

describe('rollout: same-SHA re-run', () => {
  it('skips update-environment when EB is Ready on the SHA and Green and CloudFront serves it, and still checks health', async () => {
    const { run, fake, http, logs } = startRollout({ environments: [GREEN] });
    await expect(run).resolves.toBeUndefined();
    expect(fake.count('elasticbeanstalk update-environment')).toBe(0);
    expect(fake.count('elasticbeanstalk describe-environments')).toBe(1 + 3);
    expect(http.urls).toEqual([
      `https://${DOMAIN}/api/v1/health`,
      `https://${DOMAIN}/api/v1/genres`,
    ]);
    expect(logs.some((line) => /already Ready on 0123456789\w+, Green and served/.test(line))).toBe(
      true,
    );
  });

  it.each([
    ['health still reports the old version', SERVING_OLD],
    [
      'health is a 502',
      { '/api/v1/health': [() => html(502)], '/api/v1/genres': [GENRES] } as Routes,
    ],
    ['the request fails', { '/api/v1/health': [() => new TypeError('fetch failed')] } as Routes],
    [
      'the guarded route fails',
      {
        '/api/v1/health': [() => health(SHA)],
        '/api/v1/genres': [() => json({ error: { code: 'FORBIDDEN' } }, 403)],
      } as Routes,
    ],
  ])('updates when EB reports Ready, the SHA and Green but %s', async (_name, routes) => {
    const { run, fake } = startRollout(
      { environments: [GREEN, UPDATING, GREEN, GREEN, GREEN] },
      {},
      routes,
    );
    await expect(run).resolves.toBeUndefined();
    const updates = fake.calls.filter((args) => args[1] === 'update-environment');
    expect(updates).toHaveLength(1);
    expect(fake.argOf(updates[0]!, '--version-label')).toBe(SHA);
  });

  it('updates when the distribution lookup fails transiently', async () => {
    const { run, fake } = startRollout({
      environments: [GREEN, UPDATING, GREEN, GREEN, GREEN],
      distribution: [throttled('GetDistribution')],
    });
    await expect(run).resolves.toBeUndefined();
    expect(fake.count('elasticbeanstalk update-environment')).toBe(1);
  });

  it('stops before updating when the distribution lookup is denied', async () => {
    const { run, fake } = startRollout({
      environments: [GREEN],
      distribution: [accessDenied('GetDistribution', 'cloudfront:GetDistribution')],
    });
    await expect(run).rejects.toThrow(/AccessDenied/);
    expect(fake.count('elasticbeanstalk update-environment')).toBe(0);
  });

  it.each([
    ['Ready on the SHA but Yellow', YELLOW],
    ['Ready on the SHA but Grey', env('Ready', SHA, 'Grey')],
    ['Ready and Green on another label', READY_OLD],
  ])(
    'updates the environment, without asking CloudFront, when it is %s',
    async (_name, current) => {
      const { run, fake, http } = startRollout({ environments: [current, GREEN, GREEN, GREEN] });
      await expect(run).resolves.toBeUndefined();
      const updates = fake.calls.filter((args) => args[1] === 'update-environment');
      expect(updates).toHaveLength(1);
      expect(fake.argOf(updates[0]!, '--environment-name')).toBe(ENV);
      expect(fake.argOf(updates[0]!, '--version-label')).toBe(SHA);
      expect(http.urls).toHaveLength(0);
      expect(fake.count('cloudfront get-distribution')).toBe(0);
    },
  );

  it('retries a transient pre-check failure before updating', async () => {
    const { run, fake, logs } = startRollout({
      environments: [throttled('DescribeEnvironments'), READY_OLD, UPDATING, GREEN, GREEN, GREEN],
    });
    await expect(run).resolves.toBeUndefined();
    expect(fake.count('elasticbeanstalk update-environment')).toBe(1);
    expect(logs.some((line) => line.includes('(Throttling)'))).toBe(true);
  });

  it('stops before updating when the pre-check is denied', async () => {
    const { run, fake, clock } = startRollout({
      environments: [accessDenied('DescribeEnvironments', 'elasticbeanstalk:DescribeEnvironments')],
    });
    await expect(run).rejects.toThrow(/AccessDenied/);
    expect(fake.count('elasticbeanstalk update-environment')).toBe(0);
    // At once, not after the 20 minutes.
    expect(clock.elapsed()).toBe(0);
  });

  it('does not skip an environment that is Terminating on the SHA', async () => {
    const { run, fake } = startRollout({
      environments: [env('Terminating', SHA, 'Green'), GREEN, GREEN, GREEN],
    });
    await expect(run).resolves.toBeUndefined();
    expect(fake.count('elasticbeanstalk update-environment')).toBe(1);
  });

  it('fails when update-environment is rejected', async () => {
    const { run, fake } = startRollout({
      environments: [READY_OLD],
      update: {
        code: 254,
        stderr:
          'An error occurred (InvalidParameterValue) when calling the UpdateEnvironment operation: Environment named the-drop-api-prod is in an invalid state for this operation. Must be Ready.',
      },
    });
    await expect(run).rejects.toThrow(/update-environment failed: .*Must be Ready/);
    expect(fake.count('elasticbeanstalk describe-environments')).toBe(1);
  });
});

describe('judge', () => {
  it.each([
    ['Ready', SHA, 'Green', 'green'],
    ['Ready', SHA, 'Yellow', 'wait'],
    ['Ready', SHA, 'Grey', 'wait'],
    ['Ready', SHA, 'Red', 'fail'],
    ['Ready', OLD, 'Green', 'wait'],
    ['Ready', OLD, 'Red', 'wait'],
    ['Updating', SHA, 'Green', 'wait'],
    ['Updating', SHA, 'Red', 'wait'],
    ['Launching', SHA, 'Grey', 'wait'],
    ['Aborting', SHA, 'Grey', 'fail'],
    ['Terminating', SHA, 'Grey', 'fail'],
    ['Terminated', SHA, 'Grey', 'fail'],
  ])('%s %s %s -> %s', (status, label, health, state) => {
    expect(judge({ status, label, health }, SHA).state).toBe(state);
  });
});

function startVerify(routes: Routes, aws: FakeAwsOptions = {}) {
  const clock = fakeClock();
  const fake = fakeAws(aws);
  const http = fakeFetch(routes);
  const logs: string[] = [];
  const run = verify({
    sha: SHA,
    distributionId: 'E2EXAMPLE123',
    aws: fake.aws,
    fetch: http.fetchFn,
    now: clock.now,
    sleep: clock.sleep,
    log: (line: string) => logs.push(line),
  });
  return { run, fake, http, clock, logs };
}

const healthUrl = `https://${DOMAIN}/api/v1/health`;
const genresUrl = `https://${DOMAIN}/api/v1/genres`;

describe('verify: through CloudFront', () => {
  it('passes once health reports the SHA and the guarded GET returns 200, twice in a row', async () => {
    const { run, http, fake, clock } = startVerify({
      '/api/v1/health': [() => health(SHA)],
      '/api/v1/genres': [GENRES],
    });
    await expect(run).resolves.toBeUndefined();
    expect(http.urls).toEqual([healthUrl, genresUrl, healthUrl, genresUrl]);
    expect(clock.elapsed()).toBe(VERIFY.sampleGapMs);
    const [lookup] = fake.calls;
    expect(lookup).toEqual([
      'cloudfront',
      'get-distribution',
      '--id',
      'E2EXAMPLE123',
      '--query',
      'Distribution.DomainName',
      '--output',
      'text',
    ]);
  });

  it('does not pass on one good sample when the next one fails', async () => {
    const { run, http } = startVerify({
      '/api/v1/health': [() => health(SHA), () => new TypeError('fetch failed'), () => health(SHA)],
      '/api/v1/genres': [GENRES],
    });
    await expect(run).resolves.toBeUndefined();
    // good, fail, then two good in a row.
    expect(http.urls.filter((url) => url.endsWith('/health'))).toHaveLength(4);
  });

  it('never passes when good samples alternate with bad ones', async () => {
    const { run } = startVerify({
      '/api/v1/health': Array.from({ length: 60 }, (_, i) =>
        i % 2 === 0 ? () => health(SHA) : () => html(502),
      ),
      '/api/v1/genres': [GENRES],
    });
    await expect(run).rejects.toThrow(/CloudFront did not serve/);
  });

  it('keeps polling while health reports the old version', async () => {
    const { run, http } = startVerify({
      '/api/v1/health': [() => health(OLD), () => health(OLD), () => health(SHA)],
      '/api/v1/genres': [GENRES],
    });
    await expect(run).resolves.toBeUndefined();
    expect(http.urls.filter((url) => url.endsWith('/health'))).toHaveLength(4);
  });

  it('times out when health never reports the SHA', async () => {
    const { run, clock } = startVerify({
      '/api/v1/health': [() => health(OLD)],
      '/api/v1/genres': [GENRES],
    });
    await expect(run).rejects.toThrow(
      /CloudFront did not serve 0123456789\w+ within 3 minutes; last: health reports version fedcba98/,
    );
    expect(clock.elapsed()).toBe(VERIFY.timeoutMs);
  });

  it('times out when health has no version (build-info.json missing)', async () => {
    const { run } = startVerify({
      '/api/v1/health': [() => health(null)],
      '/api/v1/genres': [GENRES],
    });
    await expect(run).rejects.toThrow(/last: health reports version null/);
  });

  it('retries gateway errors, network failures and non-JSON health bodies', async () => {
    const { run } = startVerify({
      '/api/v1/health': [
        () => html(502),
        () => new TypeError('fetch failed'),
        () => new Response('ok', { status: 200 }),
        () => html(504),
        () => health(SHA),
      ],
      '/api/v1/genres': [GENRES],
    });
    await expect(run).resolves.toBeUndefined();
  });

  it('fails when health answers 503, even with the SHA in a JSON body', async () => {
    const { run, http } = startVerify({
      '/api/v1/health': [() => health(SHA, 503)],
      '/api/v1/genres': [GENRES],
    });
    await expect(run).rejects.toThrow(/last: GET \/api\/v1\/health returned 503/);
    expect(http.urls.every((url) => url.endsWith('/health'))).toBe(true);
  });

  it.each([
    ['403 (origin secret mismatch)', () => json({ error: { code: 'FORBIDDEN' } }, 403)],
    ['500 (short proxy chain)', () => json({ error: { code: 'INTERNAL_ERROR' } }, 500)],
    ['502 from CloudFront', () => html(502)],
    ['a redirect', () => new Response(null, { status: 301, headers: { location: '/' } })],
    ['200 with an HTML page', () => html(200)],
  ])('fails when the guarded GET returns %s', async (_name, reply) => {
    const { run } = startVerify({
      '/api/v1/health': [() => health(SHA)],
      '/api/v1/genres': [reply],
    });
    await expect(run).rejects.toThrow(/last: GET \/api\/v1\/genres returned/);
  });

  it('passes when the guarded GET recovers within the bound', async () => {
    const { run } = startVerify({
      '/api/v1/health': [() => health(SHA)],
      '/api/v1/genres': [() => html(502), () => new TypeError('fetch failed'), GENRES],
    });
    await expect(run).resolves.toBeUndefined();
  });

  it('retries a transient get-distribution failure', async () => {
    const { run, fake } = startVerify(
      { '/api/v1/health': [() => health(SHA)], '/api/v1/genres': [GENRES] },
      { distribution: [throttled('GetDistribution'), { code: 0, stdout: `${DOMAIN}\n` }] },
    );
    await expect(run).resolves.toBeUndefined();
    expect(fake.count('cloudfront get-distribution')).toBe(2);
  });

  it('stops at once when get-distribution is denied', async () => {
    const { run, http } = startVerify(
      { '/api/v1/health': [() => health(SHA)] },
      { distribution: [accessDenied('GetDistribution', 'cloudfront:GetDistribution')] },
    );
    await expect(run).rejects.toThrow(/AccessDenied/);
    expect(http.urls).toHaveLength(0);
  });

  it('stops at once when the distribution does not exist', async () => {
    const { run, fake } = startVerify(
      { '/api/v1/health': [() => health(SHA)] },
      {
        distribution: [
          {
            code: 254,
            stderr:
              'An error occurred (NoSuchDistribution) when calling the GetDistribution operation: The specified distribution does not exist.',
          },
        ],
      },
    );
    await expect(run).rejects.toThrow(/NoSuchDistribution/);
    expect(fake.count('cloudfront get-distribution')).toBe(1);
  });

  it.each(['None', '', 'example.com', 'd111111abcdef8.cloudfront.net.evil.example'])(
    'refuses an unexpected distribution domain %j',
    async (domain) => {
      const { run, http } = startVerify(
        { '/api/v1/health': [() => health(SHA)] },
        { distribution: [{ code: 0, stdout: `${domain}\n` }] },
      );
      await expect(run).rejects.toThrow(/unexpected distribution domain/);
      expect(http.urls).toHaveLength(0);
    },
  );
});

describe('checkApi', () => {
  it('does not follow redirects and sets a per-request timeout', async () => {
    const seen: RequestInit[] = [];
    const fetchFn = async (_url: string, init: RequestInit) => {
      seen.push(init);
      return _url.endsWith('/health') ? health(SHA) : GENRES();
    };
    await expect(checkApi(fetchFn, `https://${DOMAIN}`, SHA, 5_000)).resolves.toEqual({ ok: true });
    for (const init of seen) {
      expect(init.redirect).toBe('manual');
      expect(init.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it('fails on a non-200 health response whose JSON body carries the SHA', async () => {
    const fetchFn = async (url: string) => (url.endsWith('/health') ? health(SHA, 503) : GENRES());
    await expect(checkApi(fetchFn, `https://${DOMAIN}`, SHA, 5_000)).resolves.toEqual({
      ok: false,
      reason: 'GET /api/v1/health returned 503',
    });
  });
});

describe('main', () => {
  const deps = {
    aws: async () => {
      throw new Error('no AWS call expected');
    },
    fetch: async () => {
      throw new Error('no fetch expected');
    },
    now: () => T0,
    sleep: async () => {},
    log: () => {},
  };

  it.each([
    ['unset', undefined],
    ['short', SHA.slice(0, 7)],
    ['uppercase', SHA.toUpperCase()],
    ['with a newline', `${SHA}\n`],
  ])('refuses a SHA that is %s', async (_name, sha) => {
    await expect(
      main(['rollout'], { SHA: sha, EB_ENVIRONMENT: ENV, CLOUDFRONT_DIST_ID: 'E2' }, deps),
    ).rejects.toThrow(/SHA must be a full lowercase commit SHA/);
  });

  it('refuses an unknown command', async () => {
    await expect(main(['deploy'], { SHA }, deps)).rejects.toThrow(/usage/);
    await expect(main([], { SHA }, deps)).rejects.toThrow(/usage/);
  });

  it('requires EB_ENVIRONMENT and CLOUDFRONT_DIST_ID for rollout, CLOUDFRONT_DIST_ID for verify', async () => {
    await expect(main(['rollout'], { SHA }, deps)).rejects.toThrow('EB_ENVIRONMENT is not set');
    await expect(main(['rollout'], { SHA, EB_ENVIRONMENT: ENV }, deps)).rejects.toThrow(
      'CLOUDFRONT_DIST_ID is not set',
    );
    await expect(main(['verify'], { SHA }, deps)).rejects.toThrow('CLOUDFRONT_DIST_ID is not set');
  });
});

describe('deploy.yml', () => {
  const workflow = readFileSync(
    new URL('../../../.github/workflows/deploy.yml', import.meta.url),
    'utf8',
  );
  const step = (name: string) => {
    const block = workflow.split(/^ {6}- /m).find((b) => b.startsWith(`name: ${name}`));
    if (!block) throw new Error(`no step "${name}"`);
    return block;
  };
  const stepMinutes = (name: string) => {
    const match = /timeout-minutes: (\d+)/.exec(step(name));
    if (!match) throw new Error(`no timeout-minutes on step "${name}"`);
    return Number(match[1]);
  };
  const rolloutMinutes = stepMinutes('Deploy API to EB');
  const verifyMinutes = stepMinutes('Check the API through CloudFront');
  const jobMinutes = Number(/^ {4}timeout-minutes: (\d+)\r?$/m.exec(workflow)?.[1]);

  it('passes the rollout step the distribution it probes', () => {
    expect(step('Deploy API to EB')).toMatch(
      /CLOUDFRONT_DIST_ID: \$\{\{ secrets\.CLOUDFRONT_DIST_ID \}\}/,
    );
    expect(step('Deploy API to EB')).toMatch(/EB_ENVIRONMENT: the-drop-api-prod/);
  });

  it("gives each API step a timeout above the script's worst case, so the script reports the failure", () => {
    expect(rolloutMinutes * 60_000).toBeGreaterThan(WORST_CASE_MS.rollout);
    expect(verifyMinutes * 60_000).toBeGreaterThan(WORST_CASE_MS.verify);
  });

  it('fits both steps inside the job timeout with room for the uploads', () => {
    expect(jobMinutes).toBeGreaterThanOrEqual(rolloutMinutes + verifyMinutes + 10);
  });
});

describe('worst-case runtime', () => {
  // Every AWS CLI call runs to its kill timeout and every request to its own, and the last pass
  // starts 1 s before the deadline.
  function slow() {
    const clock = fakeClock();
    const slowAws = (aws: (args: string[]) => Promise<Reply>) => async (args: string[]) => {
      clock.advance(CLI_KILL_MS);
      return aws(args);
    };
    const slowFetch = (fetchFn: (url: string) => Promise<Response>) => async (url: string) => {
      clock.advance(ROLLOUT.requestTimeoutMs);
      return fetchFn(url);
    };
    return { clock, slowAws, slowFetch };
  }

  it('keeps a rollout whose last pass is the longest inside WORST_CASE_MS', async () => {
    const { clock, slowAws, slowFetch } = slow();
    let call = 0;
    const fake = fakeAws(
      {
        environments: [GREEN],
        events: (_args, own) => (++call === 1 ? throttled('DescribeEvents') : ok({ Events: own })),
      },
      clock.now,
    );
    await expect(
      rollout({
        sha: SHA,
        environment: ENV,
        distributionId: 'E2EXAMPLE123',
        aws: slowAws(fake.aws),
        fetch: slowFetch(fakeFetch(SERVING).fetchFn),
        now: clock.now,
        sleep: clock.sleep,
        log: () => {},
        // The second pass starts 1 s before the deadline.
        intervalMs: ROLLOUT.timeoutMs - 1_000 - 2 * CLI_KILL_MS,
      }),
    ).rejects.toThrow(/Timed out/);
    expect(clock.elapsed()).toBeGreaterThan(ROLLOUT.timeoutMs);
    expect(clock.elapsed()).toBeLessThanOrEqual(WORST_CASE_MS.rollout);
  });

  it('keeps a verify whose last pass is the longest inside WORST_CASE_MS', async () => {
    const { clock, slowAws, slowFetch } = slow();
    const fake = fakeAws({
      distribution: [throttled('GetDistribution'), { code: 0, stdout: `${DOMAIN}\n` }],
    });
    await expect(
      verify({
        sha: SHA,
        distributionId: 'E2EXAMPLE123',
        aws: slowAws(fake.aws),
        fetch: slowFetch(fakeFetch(SERVING).fetchFn),
        now: clock.now,
        sleep: clock.sleep,
        log: () => {},
        intervalMs: VERIFY.timeoutMs - 1_000 - CLI_KILL_MS,
      }),
    ).rejects.toThrow(/CloudFront did not serve/);
    expect(clock.elapsed()).toBeGreaterThan(VERIFY.timeoutMs);
    expect(clock.elapsed()).toBeLessThanOrEqual(WORST_CASE_MS.verify);
  });
});
