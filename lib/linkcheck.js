// lib/linkcheck.js — drop opportunities whose application link is actually dead OR
// whose page says the call is closed.
//
// isValid() in lib/validate.js checks that a link is *shaped* like a real, deep
// (non-homepage) URL. It never checks whether the URL is actually reachable, or
// whether the page itself says the call has already closed — a program can leave its
// old apply page online for months after the deadline passes (common!), returning a
// perfectly healthy 200 the whole time, with "Applications are now closed" printed
// right on it. Two checks live here:
//   1. Is the link reachable at all? (HTTP status / timeout)
//   2. Does the page's own text say the call is closed? (phrase scan)
// Both run as a late, narrowly-scoped pass — only over the handful of items about to
// actually be written — so a slow or flaky host can't meaningfully slow down the
// whole scrape.

const { fetchWithRetry } = require("./retry");

const DEAD_STATUSES = new Set([404, 410]);

// Link checks only retry genuine network errors (DNS blips, resets). Statuses are not
// retried here — a 404/410 is the answer we want, and a 5xx just means "keep it" — and
// our own abort-timeout is never retried (see lib/retry.js).
const LINK_RETRY = { retries: 2, delayMs: 1000, retryOnStatus: [] };

// Case-insensitive phrases that mean "this call is over", regardless of what the
// scraped deadline field says. Checked against the page's actual current text, not
// anything we scraped earlier — this is specifically for the case where the DATE
// looked fine (or was never found) but the page is telling visitors, in plain
// language, that it's too late.
const CLOSED_PHRASES = [
  "applications are closed",
  "submissions are closed",
  "deadline has passed",
  "no longer accepting",
  "applications closed",
  "winners announced",
];

// How much of a page body to read before giving up on the closed-phrase scan. Full
// pages can be large; we only need enough to catch a status banner near the top (or
// occasionally the bottom), not the entire HTML document.
const MAX_BODY_BYTES = 300 * 1024;

function containsClosedLanguage(bodyText) {
  if (!bodyText) return false;
  const lower = bodyText.toLowerCase();
  return CLOSED_PHRASES.some((phrase) => lower.includes(phrase));
}

// Reads a fetch Response's body as text, capped at maxBytes. Prefers streaming via
// the Node Readable on res.body (so we can stop early on a huge page) but falls back
// to a plain res.text() for any response shape that doesn't expose one (e.g. a
// simplified fetch mock in tests) rather than throwing.
async function readBodyCapped(res, maxBytes) {
  if (!res.body || typeof res.body[Symbol.asyncIterator] !== "function") {
    return res.text();
  }
  let received = 0;
  const chunks = [];
  for await (const chunk of res.body) {
    chunks.push(chunk);
    received += chunk.length;
    if (received >= maxBytes) break;
  }
  return Buffer.concat(chunks).toString("utf8");
}

// Checks one URL and returns { alive, reason }. reason is null when alive, otherwise
// one of "broken" (404/410/timeout/network error) or "closed" (page content says the
// call is over). Two network round trips happen for a link that passes the first
// check: a cheap HEAD first (to catch outright-dead links without downloading a
// body), then a GET to actually read the content for the closed-phrase scan — HEAD
// responses never have a body to scan.
async function checkLinkStatus(fetch, url, { timeoutMs = 6000, checkClosedLanguage = true } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    let headRes = await fetchWithRetry(fetch, url, { method: "HEAD", redirect: "follow", signal: controller.signal }, { ...LINK_RETRY, label: url });

    // Some servers reject HEAD outright (405/501) even though the page itself is
    // fine — that response becomes our GET for the rest of this check.
    if (headRes.status === 405 || headRes.status === 501) {
      headRes = await fetchWithRetry(fetch, url, { method: "GET", redirect: "follow", signal: controller.signal }, { ...LINK_RETRY, label: url });
    }

    if (DEAD_STATUSES.has(headRes.status)) {
      return { alive: false, reason: "broken" };
    }

    if (!checkClosedLanguage) {
      return { alive: true, reason: null };
    }

    const getRes = await fetchWithRetry(fetch, url, { method: "GET", redirect: "follow", signal: controller.signal }, { ...LINK_RETRY, label: url });
    if (DEAD_STATUSES.has(getRes.status)) {
      return { alive: false, reason: "broken" };
    }

    const bodyText = await readBodyCapped(getRes, MAX_BODY_BYTES);
    if (containsClosedLanguage(bodyText)) {
      return { alive: false, reason: "closed" };
    }

    return { alive: true, reason: null };
  } catch (err) {
    // Covers both the AbortController timeout firing and genuine network errors
    // (DNS failure, connection refused, etc.) — both count as "unreachable" per spec.
    return { alive: false, reason: "timeout" };
  } finally {
    clearTimeout(timer);
  }
}

// Boolean-only convenience wrapper around checkLinkStatus, kept for any caller that
// just wants a yes/no (filterDeadLinks below uses the richer form directly, for
// its per-reason logging).
async function checkLinkAlive(fetch, url, opts) {
  const { alive } = await checkLinkStatus(fetch, url, opts);
  return alive;
}

// Filters a list of opportunities down to those whose `link` is both reachable AND
// doesn't read as a closed call, checking with bounded concurrency so a large batch
// doesn't fire off hundreds of simultaneous requests. Logs a distinct message per
// rejection reason, since "the link 404s" and "the link works fine but the call is
// over" are different problems worth telling apart in the run log.
async function filterDeadLinks(fetch, opps, opts = {}) {
  const alive = new Array(opps.length).fill(false);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < opps.length) {
      const i = nextIndex++;
      const opp = opps[i];
      const status = await checkLinkStatus(fetch, opp.link, opts);
      if (!status.alive) {
        if (status.reason === "closed") {
          console.log(`[DISCARDED] Closed-call language detected: ${opp.link}`);
        } else {
          console.log(`[DISCARDED] Broken link: ${opp.link}`);
        }
      }
      alive[i] = status.alive;
    }
  }

  const workerCount = Math.max(1, Math.min(opts.concurrency || 8, opps.length));
  await Promise.all(Array.from({ length: workerCount }, worker));

  return opps.filter((_, i) => alive[i]);
}

module.exports = { checkLinkAlive, checkLinkStatus, filterDeadLinks, CLOSED_PHRASES };
