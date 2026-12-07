'use strict';

// Preloaded into the e2e API process only (node --require). Every browser request reaches the API
// through the Vite proxy, so the whole suite shares one client IP and would exhaust the anonymous
// 20/min and signup 10/hour budgets within seconds. This multiplies each limiter's `limit` and
// leaves everything else in the chain (optionalAuth, key generators, headers) as the app built it.
// The unit and integration lanes cover the real limits (tests/integration/rate-limit.test.ts);
// the integration tests replace the limiters outright with tests/helpers/no-rate-limit.ts.

const FACTOR = 1000;

const target = require.resolve('express-rate-limit', { paths: [process.cwd()] });
const original = require(target);

function relaxedRateLimit(options = {}) {
  const limit = typeof options.limit === 'number' ? options.limit * FACTOR : options.limit;
  return original({ ...options, limit });
}

Object.assign(relaxedRateLimit, original, {
  default: relaxedRateLimit,
  rateLimit: relaxedRateLimit,
});

require.cache[target].exports = relaxedRateLimit;
