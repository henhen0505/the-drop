import { readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Written by infra/cdk/scripts/build-api-image.sh before it builds the image, as {"sha": "<commit>"}.
 * Resolves to apps/api/build-info.json from both src/ and dist/. Absent in local builds.
 */
export const BUILD_INFO_PATH = path.resolve(__dirname, '..', 'build-info.json');

const COMMIT_SHA = /^[0-9a-f]{40}$/;

/**
 * The deployed commit SHA, or null when the file is missing, unreadable, not JSON, or its sha is not
 * a full lowercase commit SHA. Never throws: a bad file must not stop the API from booting.
 */
export function readBuildVersion(file: string = BUILD_INFO_PATH): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || !('sha' in parsed)) return null;
  const { sha } = parsed;
  return typeof sha === 'string' && COMMIT_SHA.test(sha) ? sha : null;
}
