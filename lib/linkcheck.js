// lib/linkcheck.js — drop opportunities whose application link is actually dead.
//
// isValid() in lib/validate.js already checks that a link is *shaped* like a real,
// deep (non-homepage) URL. It never checks whether the URL is actually reachable,
// though — a program can close a cycle, restructure its site, or just typo a link, and
// the old page keeps passing shape validation forever while 404ing for every artist who
// clicks "Apply Now". This module adds that live check, as a HEAD request (falling back
// to GET if the server doesn't support HEAD) with a short timeout, run as a late,
// narrowly-scoped pass — only over the handful of items about to actually be written —
// so a slow or flaky host can't meaningfully slow down the whole scrape.
//
// Per spec: only a 404, a 410, or a timeout counts as "broken" and causes a drop. Any
// other status (200s, redirects already followed, even a 403/500/503) is left alone —
// those can be transient outages or bot-blocking rather than genuine dead links, and
// treating them as broken would risk dropping perfectly good opportunities.

const DEAD_STATUSES = new Set([404, 410]);

async function checkLinkAlive(fetch, url, { timeoutMs = 6000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    let res = await fetch(url, { method: "HEAD", redirect: "follow", signal: controller.signal });

    // Some servers reject HEAD outright (405/501) even though the page itself is fine —
    // retry once with GET before concluding anything.
    if (res.status === 405 || res.status === 501) {
      res = await fetch(url, { method: "GET", redirect: "follow", signal: controller.signal });
    }

    return !DEAD_STATUSES.has(res.status);
  } catch (err) {
    // Covers both the AbortController timeout firing and genuine network errors
    // (DNS failure, connection refused, etc.) — both count as "unreachable" per spec.
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// Filters a list of opportunities down to those whose `link` is actually reachable,
// checking with bounded concurrency so a large batch doesn't fire off hundreds of
// simultaneous requests. Logs `[DISCARDED] Broken link: <url>` for each drop, which is
// the only thing this module needs to report — the caller already logs overall counts.
async function filterDeadLinks(fetch, opps, { concurrency = 8, timeoutMs = 6000 } = {}) {
  const alive = new Array(opps.length).fill(false);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < opps.length) {
      const i = nextIndex++;
      const opp = opps[i];
      const ok = await checkLinkAlive(fetch, opp.link, { timeoutMs });
      if (!ok) {
        console.log(`[DISCARDED] Broken link: ${opp.link}`);
      }
      alive[i] = ok;
    }
  }

  const workerCount = Math.max(1, Math.min(concurrency, opps.length));
  await Promise.all(Array.from({ length: workerCount }, worker));

  return opps.filter((_, i) => alive[i]);
}

module.exports = { checkLinkAlive, filterDeadLinks };
