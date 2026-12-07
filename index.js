// index.js — SUBM1T. scraper entry point.
//
// Pipeline:
//   -> DB cleanup FIRST (prune anything already expired, America/Chicago date)
//   Tier 1: structured listing sources + re-checked single program pages
//   Tier 2: RSS/Atom feed ingestion (arts councils, university art depts — see
//           lib/sources.js's RSS_FEEDS, which ships empty until you add feed URLs)
//   Tier 3: AI web-search discovery (only if ANTHROPIC_API_KEY is set)
//   -> shared filterValid() gate (fee-free, deep link, future deadline, UTC-based) on
//      EVERYTHING, with per-item "Skipping expired call" logging
//   -> dedup by title (within this run)
//   -> dead-link + closed-call-language check on the survivors only
//   -> normalized dedup_key attached to every row
//   -> strict pre-insert deadline re-check (America/Chicago date — see note below)
//   -> junk cleanup
//   -> batched upsert keyed on dedup_key (NOT ignoreDuplicates — see note below)

const fetch = require("node-fetch");
const { createClient } = require("@supabase/supabase-js");
const {
  filterValid,
  normalizeTitle,
  todayISO,
  isFuzzyDuplicateTitle,
  normalizeUrlForDedup,
  stats,
} = require("./lib/validate");
const { filterDeadLinks } = require("./lib/linkcheck");
const { retryStats } = require("./lib/retry");

// This project's actual audience/operator is US Central time, so the two
// places below that need to pick a concrete "today" for a final, strict
// expiry comparison use America/Chicago specifically rather than UTC. This is
// intentionally a SEPARATE, redundant check from filterValid()'s UTC-based one
// earlier in the pipeline — it's the last gate before anything touches the
// database, using the timezone this product actually operates in. todayISO()
// in lib/validate.js defaults to UTC for every other caller (unchanged).
const OPERATING_TIMEZONE = "America/Chicago";
const {
  scrapeSubmittable,
  scrapeGrantsArt,
  scrapeNYFASource,
  scrapeResArtis,
  scrapeAAC,
  scrapeCaFE,
  scrapeEFlux,
  scrapeArtconnect,
  scrapeTransArtists,
  scrapeSinglePage,
  scrapeAllRssFeeds,
  scrapeNYFAClassifieds,
  scrapeArtRabbit,
  scrapeCallForCurators,
  scrapeTexasCommissionOnTheArts,
  scrapeBurnawayGlasstire,
  scrapeRecurringBank,
  expectedSourceNames,
  SINGLE_PROGRAM_PAGES,
} = require("./lib/sources");
const { discoverViaAI, pickWeeklyQueries } = require("./lib/discover");

const supabase = createClient(process.env.SB_URL, process.env.SB_SERVICE_KEY);

async function run() {
  console.log(`[SUBM1T] Starting scrape — ${new Date().toISOString()}`);

  // Shared run counters, printed by summary() on EVERY exit path (including early returns).
  const counts = { scraped: 0, strictDropped: 0, noDateRecurring: 0, upserted: 0 };

  // Per-source tallies for the stages that happen in this file. The earlier stages (scraped /
  // expired / invalid / passed) are tracked by filterValid() itself in lib/validate.js.
  const tally = {};
  const bump = (source, key, n = 1) => {
    const k = source || "unknown";
    tally[k] = tally[k] || { dupes: 0, dead: 0, late: 0, upserted: 0 };
    tally[k][key] += n;
  };
  const threw = new Set(); // sources whose scraper threw instead of returning

  const printSourceTable = () => {
    const names = new Set([
      ...expectedSourceNames(),
      ...Object.keys(stats.bySource),
      ...Object.keys(tally),
      ...threw,
    ]);
    if (process.env.ANTHROPIC_API_KEY) names.add("ai_discovery");

    const rows = [...names].sort().map((name) => {
      const v = stats.bySource[name] || { scraped: 0, expired: 0, invalid: 0, passed: 0 };
      const t = tally[name] || { dupes: 0, dead: 0, late: 0, upserted: 0 };
      let status = "ok";
      if (threw.has(name)) status = "FAILED (scraper threw)";
      else if (v.scraped === 0) status = "NO RESULTS <- check parser/selectors";
      else if (t.upserted === 0) status = "all dropped";
      return { name, ...v, ...t, status };
    });

    const pad = (x, n) => String(x).padEnd(n);
    const num = (x) => String(x).padStart(9);
    console.log("[SUBM1T] Per-source breakdown");
    console.log(
      `  ${pad("SOURCE", 24)}${num("SCRAPED")}${num("EXPIRED")}${num("INVALID")}${num("DUPES")}${num("DEADLNK")}${num("LATE")}${num("UPSERT")}  STATUS`
    );
    for (const r of rows) {
      console.log(
        `  ${pad(r.name, 24)}${num(r.scraped)}${num(r.expired)}${num(r.invalid)}${num(r.dupes)}${num(r.dead)}${num(r.late)}${num(r.upserted)}  ${r.status}`
      );
    }
    const bad = rows.filter((r) => r.status.startsWith("FAILED") || r.status.startsWith("NO RESULTS"));
    if (bad.length > 0) {
      console.log(`[ALERT] ${bad.length} source(s) returned nothing: ${bad.map((r) => r.name).join(", ")}`);
    }
    console.log(
      "  Columns: SCRAPED=candidates the parser produced | EXPIRED=past deadline | INVALID=failed fee/link checks | DUPES=merged as duplicates | DEADLNK=404/410/timeout/closed page | LATE=expired at pre-insert check | UPSERT=written"
    );
  };

  const summary = () => {
    printSourceTable();
    console.log(
      `[RETRIES: ${retryStats.retries} attempted | ${retryStats.recovered} recovered | ${retryStats.gaveUp} gave up]`
    );
    console.log(
      `[SUMMARY] [SCRAPED: ${Object.values(stats.bySource).reduce((n, v) => n + v.scraped, 0)} | EXPIRED_DROPPED: ${stats.expiredDropped + counts.strictDropped} | NO_DATE_RECURRING: ${counts.noDateRecurring} | UPSERTED: ${counts.upserted}]`
    );
  };

  // --- Database cleanup, FIRST thing every run (per spec) ---
  // Removes any row already in the table whose deadline is non-null and strictly
  // before today, using the America/Chicago date (see OPERATING_TIMEZONE above).
  // Running this before scraping even starts (rather than at the end, as a previous
  // version of this file did) means a stale row never has a chance to show up in the
  // live feed for however long today's scrape takes to run, and keeps "cleanup" as
  // one clearly-named, single-purpose step instead of being folded into the
  // post-scrape write logic.
  const startOfRunToday = todayISO(OPERATING_TIMEZONE);
  const { data: prunedRows, error: pruneError } = await supabase
    .from("opportunities")
    .delete()
    .not("deadline", "is", null)
    .lt("deadline", startOfRunToday)
    .select("id");
  if (pruneError) {
    console.warn("[SUBM1T] Start-of-run prune error:", pruneError.message);
  } else {
    console.log(
      `[SUBM1T] Start-of-run cleanup: pruned ${(prunedRows || []).length} already-expired row(s) (< ${startOfRunToday} America/Chicago)`
    );
  }

  const allResults = [];

  // --- Tier 1a: structured/listing sources ---
  console.log("[SUBM1T] Tier 1: scraping structured sources...");
  const structuredTasks = [
    ["submittable", scrapeSubmittable],
    ["only_for_artists", scrapeGrantsArt],
    ["nyfa_source (disabled)", scrapeNYFASource],
    ["res_artis", scrapeResArtis],
    ["aca", scrapeAAC],
    ["cafe", scrapeCaFE],
    ["eflux (disabled)", scrapeEFlux],
    ["artconnect", scrapeArtconnect],
    ["trans_artists", scrapeTransArtists],
    ["nyfa_classifieds", scrapeNYFAClassifieds],
    ["art_rabbit", scrapeArtRabbit],
    ["call_for_curators", scrapeCallForCurators],
    ["texas_commission_arts", scrapeTexasCommissionOnTheArts],
    ["burnaway_glasstire", scrapeBurnawayGlasstire],
    ["recurring_bank", scrapeRecurringBank],
  ];
  const structured = await Promise.allSettled(structuredTasks.map(([, fn]) => fn(fetch)));

  structured.forEach((result, i) => {
    const name = structuredTasks[i][0];
    if (result.status === "fulfilled") {
      console.log(`  [${name}] ${result.value.length} opportunities`);
      allResults.push(...result.value);
    } else {
      threw.add(name);
      console.warn(`  [${name}] FAILED:`, result.reason?.message);
    }
  });

  // --- Tier 1b: re-check known single program pages (live deadline/fee scan) ---
  console.log(`[SUBM1T] Tier 1: re-checking ${SINGLE_PROGRAM_PAGES.length} program pages...`);
  for (const config of SINGLE_PROGRAM_PAGES) {
    const results = await scrapeSinglePage(fetch, config);
    if (results.length > 0) {
      console.log(`  [${config.source}] still open, deadline ${results[0].deadline ?? "rolling/unknown"}`);
      allResults.push(...results);
    }
    await new Promise((r) => setTimeout(r, 400)); // polite delay
  }

  // --- Tier 2: RSS/Atom feed ingestion ---
  // RSS_FEEDS ships empty (see lib/sources.js) until feed URLs are added by hand, so
  // this is a safe no-op until then rather than something that needs its own gate here.
  console.log("[SUBM1T] Tier 2: RSS/Atom feed ingestion...");
  const rssResults = await scrapeAllRssFeeds(fetch);
  console.log(`  [rss] ${rssResults.length} opportunities from configured feeds`);
  allResults.push(...rssResults);

  // --- Tier 3: AI-assisted web search discovery ---
  if (process.env.ANTHROPIC_API_KEY) {
    console.log("[SUBM1T] Tier 3: AI-assisted discovery...");
    try {
      // 8 queries/week, rotating through the larger query pool over several weeks.
      // Bump the first argument if you want broader coverage per run (costs more API calls).
      const queries = pickWeeklyQueries(8);
      console.log(`  [discover] this week's queries: ${queries.join(" | ")}`);
      const discovered = await discoverViaAI(fetch, {
        anthropicApiKey: process.env.ANTHROPIC_API_KEY,
        queries,
      });
      console.log(`  [discover] ${discovered.length} candidates returned`);
      allResults.push(...discovered);
    } catch (err) {
      console.warn("[SUBM1T] Tier 3 failed:", err.message);
    }
  } else {
    console.log("[SUBM1T] Skipping Tier 3 — no ANTHROPIC_API_KEY secret set.");
  }

  // --- Shared validation gate — applies to every result regardless of source ---
  // Most individual source scrapers already ran filterValid() on their own output, so
  // this mainly catches Tier 3 (AI discovery), which doesn't pre-filter itself, but it's
  // safe/idempotent to run over everything: anything already valid just passes straight
  // through, logged once, here, if it happens to have slipped past expiry since being
  // scraped earlier in this same run.
  counts.scraped = allResults.length;
  console.log(`[SUBM1T] ${allResults.length} raw results before validation`);
  const valid = filterValid(allResults);
  console.log(`[SUBM1T] ${valid.length} pass validation (fee-free, deep link, future deadline)`);

  // --- Dedup across all sources (within THIS run only) ---
  // Three passes, cheapest/most-confident first:
  //   1. Exact (truncated, lowercased) title match — the original, strict check.
  //   2. Normalized URL match — catches the SAME application link found twice under
  //      two slightly different titles (increasingly likely now that Task 3 adds
  //      several overlapping directory sources).
  //   3. Fuzzy title match (token-overlap similarity) — catches the same real-world
  //      opportunity worded differently by two different sources (e.g. "MacDowell
  //      Residency 2026" vs. "MacDowell Artist Residency"), which neither of the
  //      above would catch. Conservative on purpose (see isFuzzyDuplicateTitle's own
  //      comment in validate.js) and logged explicitly since it's a judgment call,
  //      not an exact match.
  const seenTitles = new Set();
  const exactDeduped = valid.filter((o) => {
    const key = o.title.toLowerCase().slice(0, 80);
    if (seenTitles.has(key)) return false;
    seenTitles.add(key);
    return true;
  });

  const seenUrls = new Set();
  const urlDeduped = exactDeduped.filter((o) => {
    const urlKey = normalizeUrlForDedup(o.link);
    if (seenUrls.has(urlKey)) return false;
    seenUrls.add(urlKey);
    return true;
  });

  const clean = [];
  for (const candidate of urlDeduped) {
    const fuzzyMatch = clean.find((kept) => isFuzzyDuplicateTitle(candidate.title, kept.title));
    if (fuzzyMatch) {
      console.log(`[DEDUP] Fuzzy-matched duplicate dropped: "${candidate.title}" ~ "${fuzzyMatch.title}"`);
      continue;
    }
    clean.push(candidate);
  }
  const cleanSet = new Set(clean);
  valid.forEach((o) => { if (!cleanSet.has(o)) bump(o.source, "dupes"); });
  console.log(`[SUBM1T] ${clean.length} unique opportunities after within-run dedup (title + URL + fuzzy title)`);

  if (clean.length === 0) {
    console.log("[SUBM1T] Nothing to write. Done.");
    summary();
    return;
  }

  // --- Dead-link check ---
  // Runs here, on the already-deduped survivors only, so we never pay for checking a
  // link twice just because two sources happened to find the same opportunity.
  console.log(`[SUBM1T] Checking ${clean.length} links for reachability (HEAD, 404/410/timeout = drop)...`);
  const alive = await filterDeadLinks(fetch, clean);
  const aliveSet = new Set(alive);
  clean.forEach((o) => { if (!aliveSet.has(o)) bump(o.source, "dead"); });
  console.log(`[SUBM1T] ${alive.length} links confirmed reachable (${clean.length - alive.length} discarded as broken)`);

  if (alive.length === 0) {
    console.log("[SUBM1T] Nothing to write after link check. Done.");
    summary();
    return;
  }

  // --- Attach a normalized dedup key to every surviving row ---
  // Exact `title` text can vary slightly between sources/runs for the SAME real-world
  // opportunity (casing, trailing punctuation, whitespace), which is exactly why
  // normalizeTitle() exists. Supabase's upsert conflict resolution needs an actual
  // persisted, uniquely-constrained COLUMN to match on, though — it can't dedupe
  // against a value only computed in application code. So every row gets a
  // `dedup_key = normalizeTitle(title)` here, and the `opportunities` table needs a
  // UNIQUE constraint on that column (one-time migration below) for the upsert's
  // onConflict: "dedup_key" to actually catch cross-run/cross-source repeats.
  //
  // This also fixes a real bug in the old pipeline: it used to fetch all existing
  // titles and filter them OUT of the write batch entirely before ever upserting —
  // which meant Tier 1b's whole reason for existing (re-scanning a known program's
  // page for a freshly-updated deadline) was pointless after the FIRST successful
  // insert, since any already-known row got discarded pre-upsert and its new deadline
  // never reached the database. Now every valid row is upserted every run, with
  // `ignoreDuplicates` left at its default (false) so a conflicting dedup_key UPDATES
  // the existing row's deadline/requirements/link instead of being silently skipped.
  const withKeys = alive.map((o) => ({ ...o, dedup_key: normalizeTitle(o.title) }));

  // --- Informational only: roughly how many are brand new vs. likely refreshes ---
  // This does NOT filter anything — it's purely for the run log, since the actual
  // dedup/update logic now happens at the database level via onConflict below.
  const { data: existingRows, error: existingErr } = await supabase
    .from("opportunities")
    .select("dedup_key")
    .limit(5000);

  if (existingErr) {
    console.warn("[SUBM1T] Could not fetch existing dedup keys (informational count only):", existingErr.message);
  }
  const existingKeys = new Set((existingRows || []).map((r) => r.dedup_key).filter(Boolean));
  const newCount = withKeys.filter((o) => !existingKeys.has(o.dedup_key)).length;
  console.log(`[SUBM1T] ${newCount} look brand new, ${withKeys.length - newCount} look like refreshes of existing rows`);

  // --- Strict pre-insert deadline re-check (America/Chicago date) ---
  // Deliberately redundant with filterValid()'s earlier, UTC-based isFutureDate()
  // check — this is the very last checkpoint before anything reaches the database,
  // re-run against the America/Chicago date specifically per spec, so a date that
  // crossed the line between the start of this run and now (or via whatever
  // timezone-math edge case) still gets caught right before the write.
  const insertTimeToday = todayISO(OPERATING_TIMEZONE);
  const readyToWrite = withKeys.filter((o) => {
    if (!o.deadline) return true; // rolling/unknown deadlines always pass
    const stillValid = o.deadline >= insertTimeToday;
    if (!stillValid) {
      counts.strictDropped++;
      bump(o.source, "late");
      console.log(
        `[SUBM1T] Skipping expired call: ${o.title} - Deadline: ${o.deadline} (strict pre-insert check, America/Chicago date ${insertTimeToday})`
      );
    }
    return stillValid;
  });
  if (readyToWrite.length < withKeys.length) {
    console.log(`[SUBM1T] ${withKeys.length - readyToWrite.length} row(s) dropped at the strict pre-insert check`);
  }

  if (readyToWrite.length === 0) {
    console.log("[SUBM1T] Nothing left to write after the strict pre-insert check. Done.");
    summary();
    return;
  }

  // --- Wipe old junk rows that slipped in from previous runs ---
  const { error: delError } = await supabase
    .from("opportunities")
    .delete()
    .or(
      [
        "title.ilike.%instagram%",
        "title.ilike.%facebook%",
        "title.ilike.%subscribe%",
        "title.ilike.%newsletter%",
        "title.ilike.%follow us%",
        "title.ilike.%privacy policy%",
        "title.ilike.%cookie policy%",
        "title.ilike.%contact us%",
        "title.ilike.%birth certificate%",
        "title.ilike.%our campus%",
        "title.ilike.%back to top%",
        "title.ilike.%sportico%",
        "title.ilike.%robbreport%",
        "title.ilike.%indiewire%",
      ].join(",")
    );
  if (delError) console.warn("[SUBM1T] Cleanup delete error:", delError.message);

  // (Expired-row pruning now runs at the very START of run() instead of here — see
  // the top of this function — so stale rows don't linger for the duration of a scrape.)

  // --- Upsert in batches of 50 ---
  // Conflict target is `dedup_key` (see the comment above it). REQUIRES a one-time
  // migration in the Supabase SQL editor:
  //   ALTER TABLE opportunities ADD COLUMN IF NOT EXISTS dedup_key text;
  //   UPDATE opportunities SET dedup_key = btrim(regexp_replace(regexp_replace(
  //     lower(title), '[^\w\s]', '', 'g'), '\s+', ' ', 'g'));
  //   ALTER TABLE opportunities ALTER COLUMN dedup_key SET NOT NULL;
  //   ALTER TABLE opportunities ADD CONSTRAINT opportunities_dedup_key_key UNIQUE (dedup_key);
  //   -- drop the old title-only constraint if a previous pass already added one:
  //   ALTER TABLE opportunities DROP CONSTRAINT IF EXISTS opportunities_title_key;
  // ignoreDuplicates is intentionally left at its default (false/omitted) — we WANT a
  // conflicting row's other fields (deadline, requirements, link) overwritten with
  // whatever was just freshly scraped, not silently skipped.
  let written = 0;
  for (let i = 0; i < readyToWrite.length; i += 50) {
    const batch = readyToWrite.slice(i, i + 50);
    const { error } = await supabase.from("opportunities").upsert(batch, { onConflict: "dedup_key" });
    if (error) {
      console.warn(`[SUBM1T] Upsert error (batch ${Math.floor(i / 50) + 1}):`, error.message);
    } else {
      written += batch.length;
      batch.forEach((o) => bump(o.source, "upserted"));
    }
  }

  counts.noDateRecurring = readyToWrite.filter(
    (o) => !o.deadline && (o.tags || []).includes("recurring")
  ).length;
  counts.upserted = written;
  console.log(`[SUBM1T] Done. ${written} rows written (inserted or refreshed).`);
  summary();
}

run().catch((err) => {
  console.error("[SUBM1T] Fatal error:", err);
  process.exit(1);
});
