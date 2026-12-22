import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { basename, delimiter, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Runs the real build-api-image.sh with fake `aws`, `docker` and `git` first on PATH, so no Docker
// or AWS is needed and the real `aws` can never run. Each fake appends its command line to $FAKE_LOG.
// The fake git reports HEAD as $FAKE_HEAD (default: the SHA) and the tree status as $FAKE_DIRTY.
// The script runs from a copy in a temp repo root with only the files it reads, because it writes
// apps/api/build-info.json under its root: run in place, a test during a workstation deploy could
// put the fake SHA into the image.
const REPO = resolve(__dirname, '../../..');
const SHA = 'a'.repeat(40);
const ACCOUNT = '123456789012';
const fwd = (p: string): string => p.replace(/\\/g, '/');

const hasBash = spawnSync('bash', ['--version']).status === 0;

const FAKE_AWS = `#!/usr/bin/env bash
echo "aws $*" >> "$FAKE_LOG"
case "$*" in
  *get-login-password*) echo pw ;;
  *sts*) printf '${ACCOUNT}\\r\\n' ;;
  *describe-images*)
    case "\${FAKE_ECR:-notfound}" in
      found) echo 1 ;;
      notfound) echo "An error occurred (ImageNotFoundException) when calling DescribeImages" >&2; exit 254 ;;
      denied) echo "An error occurred (AccessDeniedException) when calling DescribeImages" >&2; exit 254 ;;
    esac ;;
esac
`;
const FAKE_DOCKER = `#!/usr/bin/env bash
echo "docker $*" >> "$FAKE_LOG"
[ "$1" = login ] && cat > /dev/null
exit 0
`;
const FAKE_GIT = `#!/usr/bin/env bash
echo "git $*" >> "$FAKE_LOG"
case "$1" in
  rev-parse) echo "\${FAKE_HEAD:-${SHA}}" ;;
  status) printf '%s' "\${FAKE_DIRTY:-}" ;;
esac
`;

let dir: string;
let binDir: string;
let script: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'build-api-image-'));
  binDir = join(dir, 'bin');
  mkdirSync(binDir);
  const root = join(dir, 'root');
  script = join(root, 'infra/cdk/scripts/build-api-image.sh');
  mkdirSync(join(root, 'infra/cdk/scripts'), { recursive: true });
  cpSync(join(REPO, 'infra/cdk/scripts/build-api-image.sh'), script);
  cpSync(join(REPO, 'apps/api/Dockerfile'), join(root, 'apps/api/Dockerfile'));
  cpSync(join(REPO, 'apps/api/.ebextensions'), join(root, 'apps/api/.ebextensions'), {
    recursive: true,
  });
  for (const [name, body] of [
    ['aws', FAKE_AWS],
    ['docker', FAKE_DOCKER],
    ['git', FAKE_GIT],
  ] as const) {
    const file = join(binDir, name);
    writeFileSync(file, body, { mode: 0o755 });
    chmodSync(file, 0o755);
  }
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Run {
  status: number | null;
  stderr: string;
  calls: string[];
  out: string;
}

const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
const fakePath = (): Record<string, string> => ({
  [pathKey]: `${binDir}${delimiter}${process.env[pathKey] ?? ''}`,
});

let n = 0;
function run(extra: Record<string, string | undefined>): Run {
  n += 1;
  const log = fwd(join(dir, `log-${n}.txt`));
  const out = fwd(join(dir, `bundle-${n}.zip`));
  writeFileSync(log, '');
  const env: Record<string, string | undefined> = {
    ...process.env,
    ...fakePath(),
    FAKE_LOG: log,
    OUT: out,
    SHA,
    AWS_ACCOUNT_ID: undefined,
    ...extra,
  };
  const res = spawnSync('bash', [fwd(script)], { env, encoding: 'utf8' });
  const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean);
  return { status: res.status, stderr: res.stderr, calls, out };
}

const listing = (zip: string): string[] => {
  const res = spawnSync('unzip', ['-Z1', zip], { encoding: 'utf8' });
  expect(res.status).toBe(0);
  return res.stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .sort();
};

const first = (calls: string[], prefix: string): number =>
  calls.findIndex((c) => c.startsWith(prefix));

describe.skipIf(!hasBash)('build-api-image.sh', () => {
  it('uses only the fake aws, docker and git', () => {
    const res = spawnSync('bash', ['-c', 'command -v aws; command -v docker; command -v git'], {
      env: { ...process.env, ...fakePath() },
      encoding: 'utf8',
    });
    const found = res.stdout.trim().split('\n');
    expect(found).toHaveLength(3);
    for (const p of found) expect(p).toContain(`${basename(dir)}/bin/`);
  });

  it('C-img1: DRY_RUN builds and writes the bundle, with no push and no aws call', () => {
    const r = run({ DRY_RUN: '1', AWS_ACCOUNT_ID: ACCOUNT });
    expect(r.status).toBe(0);
    expect(first(r.calls, 'docker build')).toBe(0);
    expect(r.calls.some((c) => c.startsWith('aws') || c.startsWith('docker push'))).toBe(false);
    expect(existsSync(r.out)).toBe(true);
  });

  it('C-img2: tag not found builds, then pushes, in that order, and writes the bundle', () => {
    const r = run({ FAKE_ECR: 'notfound' });
    expect(r.status).toBe(0);
    const find = first(r.calls, 'aws ecr describe-images');
    const build = first(r.calls, 'docker build');
    const push = first(r.calls, 'docker push');
    expect(find).toBeGreaterThanOrEqual(0);
    expect(build).toBeGreaterThan(find);
    expect(push).toBeGreaterThan(build);
    expect(r.calls[push]).toContain(`/the-drop-api-prod:${SHA}`);
    expect(r.calls).toContain(
      'git status --porcelain -- apps/api packages/types package.json package-lock.json turbo.json tsconfig.json .dockerignore',
    );
    expect(existsSync(r.out)).toBe(true);
  });

  it('C-img3: tag found does not build or push, and still writes the bundle', () => {
    const r = run({ FAKE_ECR: 'found' });
    expect(r.status).toBe(0);
    expect(first(r.calls, 'docker build')).toBe(-1);
    expect(first(r.calls, 'docker push')).toBe(-1);
    expect(existsSync(r.out)).toBe(true);
  });

  it('C-img4: any other describe-images error fails with no build, push or bundle', () => {
    const r = run({ FAKE_ECR: 'denied' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('AccessDeniedException');
    expect(first(r.calls, 'docker build')).toBe(-1);
    expect(first(r.calls, 'docker push')).toBe(-1);
    expect(existsSync(r.out)).toBe(false);
  });

  it('C-img8: HEAD at another commit fails with no build, push or bundle', () => {
    const r = run({ FAKE_ECR: 'notfound', FAKE_HEAD: 'b'.repeat(40) });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(`HEAD is ${'b'.repeat(40)}, not ${SHA}`);
    expect(first(r.calls, 'docker build')).toBe(-1);
    expect(first(r.calls, 'docker push')).toBe(-1);
    expect(existsSync(r.out)).toBe(false);
  });

  it('C-img9: an uncommitted change in an image input fails with no build, push or bundle', () => {
    const r = run({ FAKE_ECR: 'notfound', FAKE_DIRTY: '?? apps/api/src/extra.ts' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('apps/api/src/extra.ts');
    expect(first(r.calls, 'docker build')).toBe(-1);
    expect(first(r.calls, 'docker push')).toBe(-1);
    expect(existsSync(r.out)).toBe(false);
  });

  it('C-img10: the tree check is skipped when no image is built', () => {
    const found = run({ FAKE_ECR: 'found', FAKE_HEAD: 'b'.repeat(40) });
    expect(found.status).toBe(0);
    const dry = run({ DRY_RUN: '1', AWS_ACCOUNT_ID: ACCOUNT, FAKE_DIRTY: ' M apps/api/x.ts' });
    expect(dry.status).toBe(0);
    expect([...found.calls, ...dry.calls].some((c) => c.startsWith('git'))).toBe(false);
  });

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['short', 'abc123'],
    ['uppercase', 'A'.repeat(40)],
    ['not hex', 'g'.repeat(40)],
    ['too long', 'a'.repeat(41)],
  ])('C-img5: %s SHA fails before any aws or docker call', (_name, sha) => {
    const r = run({ SHA: sha });
    expect(r.status).not.toBe(0);
    expect(r.calls).toEqual([]);
    expect(existsSync(r.out)).toBe(false);
  });

  it('C-img6: the bundle holds Dockerrun.aws.json and .ebextensions only, no Dockerfile', () => {
    const r = run({ FAKE_ECR: 'found' });
    expect(r.status).toBe(0);
    const names = listing(r.out).map((x) => x.replace(/\/$/, ''));
    expect(names.filter((x) => x !== '.ebextensions')).toEqual([
      '.ebextensions/healthcheck.config',
      'Dockerrun.aws.json',
    ]);
    expect(names.some((x) => /dockerfile/i.test(x))).toBe(false);
  });

  it('C-img7: Dockerrun.aws.json is v1 and names the SHA-tagged image and the port', () => {
    const r = run({ FAKE_ECR: 'found', AWS_REGION: 'us-east-2', ENV_NAME: 'prod' });
    expect(r.status).toBe(0);
    const res = spawnSync('unzip', ['-p', r.out, 'Dockerrun.aws.json'], { encoding: 'utf8' });
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual({
      AWSEBDockerrunVersion: '1',
      Image: {
        Name: `${ACCOUNT}.dkr.ecr.us-east-2.amazonaws.com/the-drop-api-prod:${SHA}`,
        Update: 'true',
      },
      Ports: [{ ContainerPort: '3000' }],
    });
  });
});
