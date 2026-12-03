// index.js — SUBM1T. scraper entry point.
//
// Pipeline:
//   Tier 1: structured listing sources + re-checked single program pages
//   Tier 2: RSS/Atom feed ingestion (arts councils, university art depts — see
//           lib/sources.js's RSS_FEEDS, which ships empty until you add feed URLs)
//   Tier 3: AI web-search discovery (only if ANTHROPIC_API_KEY is set)
//   -> shared filterValid() gate (fee-free, deep link, future deadline) on EVERYTHING,
//      with per-item "Skipping expired call" logging
//   -> dedup by title (within this run)
//   -> dead-link check (HEAD request, drops 404/410/timeout) on the survivors only
//   -> normalized dedup_key attached to every row
//   -> junk cleanup + expired prune
//   -> batched upsert keyed on dedup_key (NOT ignoreDuplicates — see note below)

const fetch = require("node-fetch");
const { createClient } = require("@supabase/supabase-js");
const { filterValid, normalizeTitle, todayISO } = require("./lib/validate");
const { filterDeadLinks } = require("./lib/linkcheck");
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
  SINGLE_PROGRAM_PAGES,
} = require("./lib/sources");
const { discoverViaAI, pickWeeklyQueries } = require("./lib/discover");

const supabase = createClient(process.env.SB_URL, process.env.SB_SERVICE_KEY);

async function run() {
  console.log(`[SUBM1T] Starting scrape — ${new Date().toISOString()}`);

  const allResults = [];

  // --- Tier 1a: structured/listing sources ---
  console.log("[SUBM1T] Tier 1: scraping structured sources...");
  const structured = await Promise.allSettled([
    scrapeSubmittable(fetch),
    scrapeGrantsArt(fetch),
    scrapeNYFASource(fetch),
    scrapeResArtis(fetch),
    scrapeAAC(fetch),
    scrapeCaFE(fetch),
    scrapeEFlux(fetch),
    scrapeArtconnect(fetch),
    scrapeTransArtists(fetch),
  ]);

  structured.forEach((result, i) => {
    if (result.status === "fulfilled") {
      console.log(`  [source ${i + 1}] ${result.value.length} opportunities`);
      allResults.push(...result.value);
    } else {
      console.warn(`  [source ${i + 1}] failed:`, result.reason?.message);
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
  console.log(`[SUBM1T] ${allResults.length} raw results before validation`);
  const valid = filterValid(allResults);
  console.log(`[SUBM1T] ${valid.length} pass validation (fee-free, deep link, future deadline)`);

  // --- Dedup across all sources by title (within THIS run only) ---
  const seen = new Set();
  const clean = valid.filter((o) => {
    const key = o.title.toLowerCase().slice(0, 80);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  console.log(`[SUBM1T] ${clean.length} unique opportunities after within-run dedup`);

  if (clean.length === 0) {
    console.log("[SUBM1T] Nothing to write. Done.");
    return;
  }

  // --- Dead-link check ---
  // Runs here, on the already-deduped survivors only, so we never pay for checking a
  // link twice just because two sources happened to find the same opportunity.
  console.log(`[SUBM1T] Checking ${clean.length} links for reachability (HEAD, 404/410/timeout = drop)...`);
  const alive = await filterDeadLinks(fetch, clean);
  console.log(`[SUBM1T] ${alive.length} links confirmed reachable (${clean.length - alive.length} discarded as broken)`);

  if (alive.length === 0) {
    console.log("[SUBM1T] Nothing to write after link check. Done.");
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

  // --- Prune expired deadlines (always runs, independent of what this scrape found) ---
  const today = todayISO();
  const { data: prunedRows, error: pruneError } = await supabase
    .from("opportunities")
    .delete()
    .lt("deadline", today)
    .not("deadline", "is", null)
    .select("id");
  if (pruneError) console.warn("[SUBM1T] Prune error:", pruneError.message);
  else console.log(`[SUBM1T] Pruned ${(prunedRows || []).length} expired rows`);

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
  for (let i = 0; i < withKeys.length; i += 50) {
    const batch = withKeys.slice(i, i + 50);
    const { error } = await supabase.from("opportunities").upsert(batch, { onConflict: "dedup_key" });
    if (error) {
      console.warn(`[SUBM1T] Upsert error (batch ${Math.floor(i / 50) + 1}):`, error.message);
    } else {
      written += batch.length;
    }
  }

  console.log(`[SUBM1T] Done. ${written} rows written (inserted or refreshed).`);
}

run().catch((err) => {
  console.error("[SUBM1T] Fatal error:", err);
  process.exit(1);
});
