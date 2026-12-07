// lib/retry.js — retry wrapper for outbound HTTP requests.
//
// Transient failures (DNS hiccups, connection resets, 429 rate limits, 5xx blips) are
// common on shared CI runners, and without a retry a single blip makes an entire source
// return zero items. This wraps a fetch-like function with exponential backoff:
// by default 3 retries after the first attempt, waiting 2s, 4s, then 8s.
//
// What is and isn't retried:
//   - Thrown network errors (ECONNRESET, ENOTFOUND, EAI_AGAIN, socket timeouts): retried.
//   - Response statuses in `retryOnStatus` (default 408/429/500/502/503/504): retried, and
//     a numeric Retry-After header on a 429/503 is honoured (capped at 30s).
//   - AbortError (the caller's own timeout firing): NEVER retried — the caller decided it
//     was too slow, and its abort signal is already spent anyway.
//   - Every other status, including 404/403: returned immediately. Those aren't transient.
// If every attempt returns a retryable status, the LAST response is returned (not thrown),
// so callers keep their normal `res.ok` handling.

const DEFAULT_RETRY_STATUS = [408, 429, 500, 502, 503, 504];

// Process-wide counters, printed in the end-of-run telemetry.
const retryStats = { retries: 0, recovered: 0, gaveUp: 0 };

const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchWithRetry(fetch, url, init = {}, opts = {}) {
  const {
    retries = 3,
    delayMs = 2000,
    factor = 2,
    retryOnStatus = DEFAULT_RETRY_STATUS,
    sleep = realSleep,
    label = url,
  } = opts;

  let lastError = null;
  let lastResponse = null;
  let retriedThisCall = false;
  let retryAfterMs = 0;

  for (let attempt = 0; attempt <= retries; attempt++) {
    retryAfterMs = 0;
    try {
      const res = await fetch(url, init);
      if (!retryOnStatus.includes(res.status)) {
        if (retriedThisCall) retryStats.recovered++;
        return res;
      }
      lastResponse = res;
      lastError = null;
      const header = res.headers && res.headers.get ? Number(res.headers.get("retry-after")) : NaN;
      if (Number.isFinite(header) && header > 0) retryAfterMs = Math.min(header * 1000, 30000);
    } catch (err) {
      if (err && err.name === "AbortError") throw err; // caller's own timeout: not ours to retry
      lastError = err;
      lastResponse = null;
    }

    if (attempt === retries) break;

    // Backoff before the next attempt: delayMs * factor^attempt -> 2s, 4s, 8s by default.
    const sleepFor = Math.max(delayMs * Math.pow(factor, attempt), retryAfterMs);
    retryStats.retries++;
    retriedThisCall = true;
    const why = lastError ? lastError.code || lastError.message : `HTTP ${lastResponse.status}`;
    console.warn(`  [retry] ${label} → ${why}; attempt ${attempt + 2}/${retries + 1} in ${Math.round(sleepFor / 1000)}s`);
    await sleep(sleepFor);
  }

  retryStats.gaveUp++;
  if (lastResponse) return lastResponse;
  throw lastError;
}

module.exports = { fetchWithRetry, retryStats, DEFAULT_RETRY_STATUS };
