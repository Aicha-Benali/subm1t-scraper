// lib/sources.js — Tier 1: real scraping.
//
// Two kinds of sources here:
//
// 1) SINGLE_PROGRAM_PAGES + scrapeSinglePage(): re-fetches each known org's own apply
//    page (the ones that used to just be a hardcoded, slowly-going-stale array) and
//    scans the live text for a current deadline and fee mentions. This is generic —
//    it doesn't need per-site CSS selectors, just regex over visible text — so it
//    should work reasonably well without site-specific tuning.
//
// 2) scrapeCaFE / scrapeSubmittable / scrapeNYFASource / etc.: listing-page scrapers
//    for aggregator sites that list many calls at once. These DO need CSS selectors,
//    which I could not verify against live HTML (my sandbox can't reach these
//    domains). Each is marked "// VERIFY" at the selector — open the page's devtools,
//    confirm/adjust the selector, and you're good. Until verified they're written to
//    fail soft (log a warning, return []) rather than crash the whole run.

const cheerio = require("cheerio");
const { fetchWithRetry } = require("./retry");
const {
  looksFeeFree,
  isFutureDate,
  parseDeadline,
  extractDeadlineFromHtml,
  extractDeadlineFromHtmlDetailed,
  filterValid,
} = require("./validate");

const UA =
  "Mozilla/5.0 (compatible; SUBM1Tbot/1.0; +https://subm1t.example/about)";

async function fetchHtml(fetch, url) {
  // 3 retries with 2s/4s/8s backoff on network errors and 429/5xx (see lib/retry.js)
  const res = await fetchWithRetry(fetch, url, { headers: { "User-Agent": UA } }, { label: url });
  if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`);
  return res.text();
}

// ---------------------------------------------------------------------------
// 1) Known single-org pages — generic deadline/fee re-check, no selectors needed
// ---------------------------------------------------------------------------

// Seeded from the original static list. `deadline` here is a FALLBACK used only if
// the live page scan below can't find a clearer date on the page — the live scan
// always takes priority when it finds something.
//
// Seed deadlines were removed: every date previously hardcoded here had already passed, and
// hardcoded dates go stale. The live page scan is now the only source of a deadline; a page
// with no readable date is stored as rolling/unknown (null) rather than with an old date.
// (Historical note below.)
// IMPORTANT: these seed dates are a point-in-time snapshot and WILL go stale as each
// program's annual cycle passes. scrapeSinglePage() below only ever uses a seed date
// as a fallback if it's still in the future (via isFutureDate()) — once a seed date
// has passed, it's treated as unknown/rolling (null) instead of being inserted as a
// stale deadline that the validator would reject anyway. That fix means an out-of-date
// seed here no longer silently prevents a program from showing up — but these dates
// are still worth refreshing by hand periodically (watch the console warnings this
// file logs when a seed has expired with no live replacement found).
const SINGLE_PROGRAM_PAGES = [
  { source: "macdowell", title: "MacDowell Artist Residency", type: "residency", deadline: null, location: "New Hampshire, USA", is_remote: false, link: "https://www.macdowell.org/apply", tags: ["painting", "drawing", "sculpture", "photography"] },
  { source: "yaddo", title: "Yaddo Artist Residency", type: "residency", deadline: null, location: "Saratoga Springs, New York", is_remote: false, link: "https://yaddo.org/apply/", tags: ["painting", "sculpture", "photography", "established"] },
  { source: "houston_arts_alliance", title: "Houston Arts Alliance Individual Artist Grant", type: "grant", deadline: null, location: "Houston, Texas", is_remote: false, link: "https://www.houstonartsalliance.com/grants/", tags: ["painting", "drawing", "sculpture", "photography", "digital", "houston"] },
  { source: "nars_foundation", title: "NARS Foundation International Artist Residency", type: "residency", deadline: null, location: "Brooklyn, New York", is_remote: false, link: "https://www.narsfoundation.org/residency-program", tags: ["painting", "sculpture", "installation", "drawing", "emerging"] },
  { source: "skowhegan", title: "Skowhegan School of Painting and Sculpture", type: "residency", deadline: null, location: "Skowhegan, Maine", is_remote: false, link: "https://www.skowheganart.org/apply/", tags: ["painting", "sculpture", "drawing", "emerging", "student"] },
  { source: "creative_capital", title: "Creative Capital Visual Arts Grant", type: "grant", deadline: null, location: "USA (national)", is_remote: true, link: "https://creative-capital.org/apply/", tags: ["digital", "video", "performance", "installation", "mid-career"] },
  { source: "pollock_krasner", title: "Pollock-Krasner Foundation Grant", type: "grant", deadline: null, location: "International", is_remote: true, link: "https://www.pkf.org/apply/", tags: ["painting", "drawing", "printmaking", "sculpture", "established"] },
  { source: "headlands", title: "Headlands Center for the Arts Residency", type: "residency", deadline: null, location: "Marin Headlands, California", is_remote: false, link: "https://headlands.org/program/artist-in-residence/", tags: ["painting", "drawing", "photography", "sculpture", "installation", "video"] },
  { source: "eyebeam", title: "Eyebeam Digital Arts Fellowship", type: "residency", deadline: null, location: "New York City", is_remote: false, link: "https://www.eyebeam.org/fellowships/", tags: ["digital", "video", "installation", "technology", "emerging"] },
  { source: "nyfa_fellowship", title: "New York Foundation for the Arts Fellowship", type: "grant", deadline: null, location: "New York State", is_remote: false, link: "https://www.nyfa.org/awards-grants/nyfa-artists-fellowships/", tags: ["painting", "drawing", "printmaking", "sculpture", "ceramics", "established"] },
  { source: "rauschenberg", title: "Rauschenberg Foundation Artist as Activist Fellowship", type: "grant", deadline: null, location: "International", is_remote: true, link: "https://rauschenbergfoundation.org/grants", tags: ["photography", "video", "installation", "performance", "political"] },
  { source: "smack_mellon", title: "Smack Mellon Open Studio Program", type: "residency", deadline: null, location: "Brooklyn, New York", is_remote: false, link: "https://www.smackmellon.org/studio-program/", tags: ["painting", "sculpture", "installation", "video", "performance", "emerging"] },
  { source: "frieze", title: "Frieze Artist Award", type: "open-call", deadline: null, location: "International", is_remote: true, link: "https://www.frieze.com/artist-award", tags: ["installation", "sculpture", "digital", "video", "performance", "emerging"] },
  { source: "bemis", title: "Bemis Center for Contemporary Arts Residency", type: "residency", deadline: null, location: "Omaha, Nebraska", is_remote: false, link: "https://www.bemiscenter.org/residencies/apply", tags: ["painting", "sculpture", "installation", "video", "photography"] },
  { source: "djerassi", title: "Djerassi Resident Artists Program", type: "residency", deadline: null, location: "Woodside, California", is_remote: false, link: "https://www.djerassi.org/apply/", tags: ["painting", "drawing", "sculpture", "photography"] },
  { source: "vermont_studio_center", title: "Vermont Studio Center Artist Fellowship", type: "residency", deadline: null, location: "Johnson, Vermont", is_remote: false, link: "https://www.vermontstudiocenter.org/fellowships", tags: ["painting", "drawing", "sculpture", "photography", "printmaking"] },
  { source: "efa_studio", title: "Elizabeth Foundation for the Arts Studio Program", type: "residency", deadline: null, location: "New York City", is_remote: false, link: "https://efanyc.org/studio-program/", tags: ["painting", "sculpture", "drawing", "installation", "emerging"] },
  { source: "pioneer_works", title: "Pioneer Works Residency", type: "residency", deadline: null, location: "Brooklyn, New York", is_remote: false, link: "https://pioneerworks.org/residency", tags: ["digital", "installation", "performance", "technology", "conceptual"] },
  { source: "hambidge", title: "Hambidge Center Artist Residency", type: "residency", deadline: null, location: "Rabun Gap, Georgia", is_remote: false, link: "https://www.hambidge.org/residency", tags: ["painting", "drawing", "sculpture", "photography", "ceramics"] },
  { source: "nevada_county_arts", title: "Nevada County Arts & Culture: Art in Public Spaces Open Call", type: "exhibition", deadline: null, location: "Nevada City, California", is_remote: false, link: "https://www.nevadacountyarts.org/call-to-artists/open-call-art-in-public-spaces", tags: ["painting", "drawing", "photography", "sculpture", "mixed media"] },
];

// Re-fetches one org's own apply page. Falls back to the seed deadline/requirements
// if the live scan can't confidently find something better — this means a closed
// or fee-changed cycle still gets caught by isValid() downstream, even if we can't
// find the *new* deadline yet.
async function scrapeSinglePage(fetch, config) {
  try {
    const html = await fetchHtml(fetch, config.link);
    const $ = cheerio.load(html);
    const bodyText = $("body").text().replace(/\s+/g, " ").trim();

    // extractDeadlineFromHtml checks <time datetime="..."> and JSON-LD structured
    // data FIRST (far more trustworthy than scanning visible text when a page
    // actually provides either), falling back to the same keyword-anchored
    // plain-text scan as everywhere else if neither is present.
    const detail = extractDeadlineFromHtmlDetailed(html);
    const liveDeadline = detail.deadline;
    if (liveDeadline && detail.estimated) {
      console.log(`  [${config.source}] deadline ${liveDeadline} is ESTIMATED (month-only or yearless text)`);
    }
    const extraTags = detail.recurring && !liveDeadline ? ["recurring"] : [];

    // Only fall back to the hand-seeded deadline if it hasn't passed yet. A seed that
    // HAS passed with no live replacement found means we genuinely don't know the
    // current deadline — treat it as rolling/unknown (null) rather than inserting an
    // already-expired date that filterValid() would just drop anyway, silently.
    let fallbackDeadline = null;
    if (!liveDeadline && config.deadline) {
      if (isFutureDate(config.deadline)) {
        fallbackDeadline = config.deadline;
      } else {
        console.warn(
          `  [${config.source}] seed deadline ${config.deadline} has passed and no live deadline was found on the page — treating as rolling/unknown. Consider refreshing the seed in SINGLE_PROGRAM_PAGES.`
        );
      }
    }

    const excerptStart = bodyText.toLowerCase().indexOf("fee");
    const feeExcerpt =
      excerptStart > -1
        ? bodyText.slice(Math.max(0, excerptStart - 60), excerptStart + 60)
        : "";

    const opp = {
      source: config.source,
      title: config.title,
      type: config.type,
      deadline: liveDeadline || fallbackDeadline,
      location: config.location,
      is_remote: config.is_remote,
      link: config.link,
      tags: [...(config.tags || []), ...extraTags],
      requirements: feeExcerpt
        ? `Re-checked ${new Date().toISOString().slice(0, 10)}. Page mentions: "...${feeExcerpt.trim()}..."`
        : `Re-checked ${new Date().toISOString().slice(0, 10)}. No fee language detected on page.`,
      has_fee: false,
    };

    return looksFeeFree(opp) ? filterValid([opp]) : [];
  } catch (err) {
    console.warn(`  [${config.source}] page check failed:`, err.message);
    return [];
  }
}

// ---------------------------------------------------------------------------
// 2) Listing/aggregator sources — generic config-driven scraper.
//    Selectors below are best-effort placeholders based on typical listing-page
//    structure and are marked "VERIFY" — confirm against live devtools before
//    relying on them. Any scraper here fails soft (returns []) on selector
//    mismatch so one broken source can't take down the whole run.
// ---------------------------------------------------------------------------

async function scrapeListingSource(fetch, cfg) {
  try {
    const html = await fetchHtml(fetch, cfg.url);
    const $ = cheerio.load(html);
    const out = [];

    $(cfg.itemSelector).each((_, el) => {
      const $el = $(el);
      const title = $el.find(cfg.titleSelector).first().text().trim();
      let link = $el.find(cfg.linkSelector).first().attr("href") || "";
      if (link && !link.startsWith("http")) {
        link = new URL(link, cfg.url).toString();
      }
      const rawText = $el.text().replace(/\s+/g, " ").trim();
      const rawHtml = $.html(el); // kept so a <time datetime="..."> inside the card can be used

      if (!title || !link) return;

      out.push({
        source: cfg.source,
        title,
        type: cfg.type || "open-call",
        deadline: extractDeadlineFromHtml(rawHtml),
        location: cfg.location || "Various",
        is_remote: cfg.is_remote !== undefined ? cfg.is_remote : true,
        link,
        tags: cfg.tags || [],
        requirements: rawText.slice(0, 220),
        has_fee: false,
      });
    });

    return filterValid(out);
  } catch (err) {
    console.warn(`  [${cfg.source}] listing scrape failed:`, err.message);
    return [];
  }
}

// --- CaFE (artist.callforentry.org / opportunities.wearecreativewest.org) ---
// VERIFIED: fetched live 2026-07-29. Every listing is an <a> whose href contains
// "/opportunity/" and whose visible text includes "Application fee: $N" — this is
// far more stable than a specific CSS class, since CaFE's own React app is what
// actually shows that fee text. We read the fee straight off the page instead of
// guessing from surrounding words, which is strictly better than looksFeeFree()'s
// text-regex approach for this one source (though isValid() still re-checks it).
async function scrapeCaFE(fetch) {
  try {
    const html = await fetchHtml(
      fetch,
      "https://opportunities.wearecreativewest.org/search?sort=deadline_asc&status=OPEN"
    );
    const $ = cheerio.load(html);
    const out = [];

    $('a[href*="/opportunity/"]').each((_, el) => {
      const $el = $(el);
      const href = $el.attr("href") || "";
      const link = href.startsWith("http")
        ? href
        : new URL(href, "https://opportunities.wearecreativewest.org").toString();
      const text = $el.text().replace(/\s+/g, " ").trim();
      if (!text) return;

      const feeMatch = text.match(/Application fee:\s*\$?\s*(\d+)/i);
      const fee = feeMatch ? parseInt(feeMatch[1], 10) : null;
      if (fee === null || fee > 0) return; // no fee info found, or a paid call — skip

      // Text looks like: "Grants James Balog Earth Vision Awards Denver, Colorado Application fee: $0 CaFÉ logo"
      // Category is the first word/short phrase; strip it and the fee/logo suffix to get title+location.
      const withoutFee = text.replace(/Application fee:.*$/i, "").trim();
      const categoryMatch = withoutFee.match(
        /^(Fairs\/Festivals|Grants|Competitions|Commissions|Community|Exhibition|Residencies|Rosters|Resources)\s+/i
      );
      const category = categoryMatch ? categoryMatch[1] : "open-call";
      const rest = categoryMatch ? withoutFee.slice(categoryMatch[0].length) : withoutFee;

      out.push({
        source: "cafe",
        title: rest.trim().slice(0, 160) || rest,
        type: /grant/i.test(category)
          ? "grant"
          : /residenc/i.test(category)
          ? "residency"
          : /exhibition/i.test(category)
          ? "exhibition"
          : "open-call",
        deadline: null, // not shown in this list view; downstream isValid() allows a null deadline
        location: "See listing",
        is_remote: false,
        link,
        tags: [category.toLowerCase().replace(/[^a-z]/g, "")],
        requirements: `Fee-free listing on CaFE. ${text}`.slice(0, 220),
        has_fee: false,
      });
    });

    return filterValid(out);
  } catch (err) {
    console.warn("  [cafe] scrape failed:", err.message);
    return [];
  }
}

// --- Artist Communities Alliance (artistcommunities.org) ---
// VERIFIED: fetched live 2026-07-29. This is a server-rendered Drupal Views table —
// each row is [Org name | linked open-call title], [view link], [deadline], [location].
//
// FIXED a real bug here: the directory table itself shows no per-row fee status, and
// the generic boilerplate this used to insert as `requirements` ("...not all are
// fee-free...") contained the bare word "fee" in a way that tripped our OWN
// looksFeeFree() check on every single row — meaning this source has silently
// contributed ZERO opportunities since it was written, while looking like it worked
// (no error, just an empty result every run). Papering over that by rewording the
// boilerplate to dodge the regex would be worse: it would let through opportunities
// with genuinely unverified fee status into a fee-free-only database. So instead,
// each candidate row's own listing page gets re-fetched (bounded + rate-limited) and
// scanned for real fee language, the same way scrapeSinglePage() already does.
async function scrapeAAC(fetch) {
  const MAX_ROWS_TO_VERIFY = 20; // bound the extra per-row fetches this adds

  try {
    const html = await fetchHtml(fetch, "https://artistcommunities.org/directory/open-calls");
    const $ = cheerio.load(html);
    const rows = [];

    $("table tbody tr").each((_, row) => {
      const cells = $(row).find("td");
      if (cells.length < 3) return;

      const titleCell = $(cells[0]);
      const anchor = titleCell.find("a").first();
      let link = anchor.attr("href") || "";
      if (link && !link.startsWith("http")) {
        link = new URL(link, "https://artistcommunities.org").toString();
      }
      const titleText = anchor.text().trim();
      const orgText = titleCell
        .clone()
        .children()
        .remove()
        .end()
        .text()
        .replace(/\|/g, "")
        .trim();

      const deadlineText = $(cells[cells.length - 2]).text().trim();
      const locationText = $(cells[cells.length - 1]).text().trim();

      if (!titleText || !link) return;

      rows.push({
        link,
        title: `${orgText ? orgText + " — " : ""}${titleText}`.slice(0, 160),
        deadline: deadlineText ? parseDeadline(deadlineText) : null,
        location: locationText || "See listing",
      });
    });

    const out = [];
    for (const row of rows.slice(0, MAX_ROWS_TO_VERIFY)) {
      try {
        const pageHtml = await fetchHtml(fetch, row.link);
        const bodyText = cheerio.load(pageHtml)("body").text().replace(/\s+/g, " ").trim();
        const excerptStart = bodyText.toLowerCase().indexOf("fee");
        const feeExcerpt =
          excerptStart > -1 ? bodyText.slice(Math.max(0, excerptStart - 60), excerptStart + 60) : "";

        out.push({
          source: "aca",
          title: row.title,
          type: "residency",
          deadline: row.deadline,
          location: row.location,
          is_remote: false,
          link: row.link,
          tags: ["residency"],
          requirements: feeExcerpt
            ? `Listed on the Artist Communities Alliance directory. Page mentions: "...${feeExcerpt.trim()}..."`
            : "Listed on the Artist Communities Alliance directory. No fee language detected on the listing's own page.",
          has_fee: false, // looksFeeFree() below re-checks against the REAL excerpt just fetched, not a canned claim
        });
      } catch (err) {
        console.warn(`  [aca] could not re-check ${row.link}:`, err.message);
      }
      await new Promise((r) => setTimeout(r, 300)); // polite delay between per-row re-checks
    }

    return filterValid(out);
  } catch (err) {
    console.warn("  [aca] scrape failed:", err.message);
    return [];
  }
}

// ---------------------------------------------------------------------------
// RSS / Atom feed ingestion — for arts councils, university art departments, etc.
// ---------------------------------------------------------------------------
// A generic parser for both RSS 2.0 (<item>) and Atom (<entry>) feeds, since those are
// the two standard, stable shapes virtually every feed uses — no site-specific
// selectors needed, unlike scrapeListingSource(). cheerio's xmlMode handles either.
//
// IMPORTANT — this list ships EMPTY on purpose. I don't have live web access from this
// sandbox to confirm which specific arts councils or university art departments
// actually publish a working RSS/Atom feed at a guessable URL, and I'd rather leave
// this empty than hand you URLs I can't verify actually work. To use it:
//   1. Find a feed (often linked from the site's footer, or by trying /feed,
//      /feed/, /rss, or /opportunities/feed — WordPress sites usually expose one of
//      these automatically).
//   2. Open the feed URL directly in a browser or `curl` it to confirm it returns XML
//      (not an HTML 404 page).
//   3. Add an entry below pointing at it.
// Each entry needs: source, feedUrl, and whatever constant metadata you want stamped
// on every item from that feed (type, tags, location, is_remote) — per-item deadline
// and fee-language are still re-derived from each item's own title/description text.
const RSS_FEEDS = [
  // Example shape — replace with a feed URL you've confirmed actually works:
  // {
  //   source: "example_arts_council",
  //   feedUrl: "https://example-arts-council.org/opportunities/feed/",
  //   type: "open-call",
  //   location: "See listing",
  //   is_remote: false,
  //   tags: ["open-call"],
  // },
];

async function scrapeRssFeed(fetch, config) {
  try {
    const xml = await fetchHtml(fetch, config.feedUrl);
    const $ = cheerio.load(xml, { xmlMode: true });

    // RSS 2.0 uses <item>, Atom uses <entry> — support either without needing to know
    // which one a given feed uses ahead of time.
    const entries = $("item").length > 0 ? $("item") : $("entry");
    const out = [];

    entries.each((_, el) => {
      const node = $(el);

      const title = node.find("title").first().text().trim();

      // RSS: <link>https://...</link> (text content). Atom: <link href="https://..."/>
      // (an attribute, no text content) — try both.
      let link = node.find("link").first().text().trim();
      if (!link) link = node.find("link").first().attr("href") || "";

      const descriptionRaw =
        node.find("description").first().text() ||
        node.find("summary").first().text() ||
        node.find("content").first().text() ||
        "";
      const description = descriptionRaw.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

      if (!title || !link) return;

      out.push({
        source: config.source,
        title: title.slice(0, 160),
        type: config.type || "open-call",
        // descriptionRaw (not the tag-stripped `description`) is passed here — RSS/Atom
        // feeds often put HTML, including a <time datetime="..."> or JSON-LD, inside a
        // CDATA block, and cheerio's XML-mode parser treats that as literal text rather
        // than nested markup, so the tags survive as plain characters in descriptionRaw
        // and extractDeadlineFromHtml's regex scan can still find them.
        deadline: extractDeadlineFromHtml(`${title} ${descriptionRaw}`),
        location: config.location || "See listing",
        is_remote: config.is_remote ?? false,
        link,
        tags: config.tags || [],
        requirements: description ? description.slice(0, 220) : `Found via ${config.source} RSS feed.`,
        has_fee: false, // best-effort; looksFeeFree() re-checks the title/description text below
      });
    });

    return filterValid(out);
  } catch (err) {
    console.warn(`  [${config.source}] RSS feed scrape failed:`, err.message);
    return [];
  }
}

// Runs scrapeRssFeed() across every configured feed and flattens the results. Safe to
// call even with an empty RSS_FEEDS (returns []) rather than needing a separate
// "are there any feeds configured" check at the call site in index.js.
async function scrapeAllRssFeeds(fetch) {
  if (RSS_FEEDS.length === 0) return [];
  const settled = await Promise.allSettled(RSS_FEEDS.map((cfg) => scrapeRssFeed(fetch, cfg)));
  const out = [];
  settled.forEach((result, i) => {
    if (result.status === "fulfilled") {
      out.push(...result.value);
    } else {
      console.warn(`  [${RSS_FEEDS[i].source}] RSS feed failed:`, result.reason?.message);
    }
  });
  return out;
}

// --- e-flux: DISABLED. Confirmed live (2026-07-29) that e-flux actively blocks
// automated requests (bot detection), so there's no reliable way to fetch its
// listing pages server-side. Leaving this as a documented no-op rather than a
// scraper that silently returns nothing for an unclear reason.
async function scrapeEFlux() {
  console.warn("  [eflux] skipped — e-flux blocks automated requests, no reliable fetch path");
  return [];
}

// --- NYFA Opportunities Board: DISABLED. Confirmed live (2026-07-29) that
// nyfa.org/opportunities/ renders its listings client-side via JavaScript — a
// plain fetch only returns the filter UI, not the actual opportunity rows. It DOES
// have a built-in "No Fee Application: Yes" filter, so if you (or a future me)
// find the underlying JSON endpoint it calls (check the Network tab for an XHR/fetch
// request while the page loads), this is a great source to wire up properly.
async function scrapeNYFASource() {
  console.warn("  [nyfa_source] skipped — listings are loaded client-side via JS, no static HTML to parse");
  return [];
}

function scrapeResArtis(fetch) {
  return scrapeListingSource(fetch, {
    source: "res_artis",
    url: "https://resartis.org/open-calls/", // corrected from /opencalls/, confirmed via search to be the real path
    itemSelector: ".opencall-item, article, .post", // VERIFY — could not fetch this one live (see note below)
    titleSelector: "h2, h3, .title",
    linkSelector: "a",
    tags: ["residency"],
  });
}

function scrapeArtconnect(fetch) {
  return scrapeListingSource(fetch, {
    source: "artconnect",
    url: "https://www.artconnect.com/opportunities",
    itemSelector: ".opportunity-card, article", // VERIFY
    titleSelector: ".opportunity-title, h3",
    linkSelector: "a",
    tags: ["open-call"],
  });
}

function scrapeTransArtists(fetch) {
  return scrapeListingSource(fetch, {
    source: "trans_artists",
    url: "https://www.transartists.org/en/opportunities",
    itemSelector: ".opportunity-teaser, article", // VERIFY
    titleSelector: ".teaser-title, h3",
    linkSelector: "a",
    tags: ["residency"],
  });
}

function scrapeSubmittable(fetch) {
  return scrapeListingSource(fetch, {
    source: "submittable",
    url: "https://www.submittable.com/discover/?category=visual-art",
    itemSelector: "[data-testid='discover-card'], article", // VERIFY
    titleSelector: "h3",
    linkSelector: "a",
    tags: ["open-call"],
  });
}

// Repurposed from the original "GrantsArt" placeholder — this now points at
// onlyforartists.com, a directory specifically curated for fee-free open calls,
// which matches your mission far better than a generic grants aggregator.
// I could not fetch this one live to verify selectors (see note below).
function scrapeGrantsArt(fetch) {
  return scrapeListingSource(fetch, {
    source: "only_for_artists",
    url: "https://www.onlyforartists.com/",
    itemSelector: ".listing, .call-item, article", // VERIFY
    titleSelector: "h2, h3, .title",
    linkSelector: "a",
    tags: ["open-call"],
  });
}

// --- NYFA Classifieds (nyfa.org/classifieds/) ---
// UNVERIFIED — this is a DIFFERENT section of the site from the NYFA Opportunities
// board above (scrapeNYFASource), which is confirmed JS-rendered and disabled.
// Classifieds may or may not be server-rendered the same way; this has not been
// confirmed live from this environment (no outbound access to nyfa.org here) — check
// the real page's markup and adjust itemSelector/titleSelector before relying on this.
function scrapeNYFAClassifieds(fetch) {
  return scrapeListingSource(fetch, {
    source: "nyfa_classifieds",
    url: "https://www.nyfa.org/classifieds/",
    itemSelector: ".classified-item, article, .post", // VERIFY
    titleSelector: "h2, h3, .title",
    linkSelector: "a",
    tags: ["open-call"],
  });
}

// --- ArtRabbit open calls (artrabbit.com) ---
// UNVERIFIED — selectors are a best guess by convention (most listing sites use some
// combination of these class names), not confirmed against the live page.
function scrapeArtRabbit(fetch) {
  return scrapeListingSource(fetch, {
    source: "art_rabbit",
    url: "https://www.artrabbit.com/opportunities",
    itemSelector: ".opportunity-item, article, .card", // VERIFY
    titleSelector: "h2, h3, .title",
    linkSelector: "a",
    tags: ["open-call"],
  });
}

// --- CallForCurators.com ---
// UNVERIFIED — selectors are a best guess, not confirmed against the live page.
function scrapeCallForCurators(fetch) {
  return scrapeListingSource(fetch, {
    source: "call_for_curators",
    url: "https://www.callforcurators.com/",
    itemSelector: ".call-item, article, .post", // VERIFY
    titleSelector: "h2, h3, .entry-title",
    linkSelector: "a",
    tags: ["open-call", "curatorial"],
  });
}

// --- Texas Commission on the Arts (arts.texas.gov) ---
// UNVERIFIED — selectors are a best guess. State arts agency grant pages are often
// PDF-based or laid out as a non-standard table rather than a typical card list, so
// this one specifically may need a different scraping approach entirely once you've
// looked at the real page — treat this as a starting point, not a confirmed source.
function scrapeTexasCommissionOnTheArts(fetch) {
  return scrapeListingSource(fetch, {
    source: "texas_commission_arts",
    url: "https://www.arts.texas.gov/grants/",
    itemSelector: ".grant-item, article, .views-row", // VERIFY
    titleSelector: "h2, h3, .title",
    linkSelector: "a",
    tags: ["grant", "texas"],
  });
}

// --- Burnaway / Glasstire (Southern & Texas open calls) ---
// UNVERIFIED selectors, same as the other new listing sources. Confirm against the live page.
function scrapeBurnawayGlasstire(fetch) {
  return scrapeListingSource(fetch, {
    source: "burnaway_glasstire",
    url: "https://burnaway.org/opportunities/",
    itemSelector: ".opportunity, article, .post", // VERIFY
    titleSelector: "h2, h3, .entry-title",
    linkSelector: "a",
    tags: ["open-call", "southern"],
  });
}

// --- Recurring annual programs (recurring_bank.json) ---
// Each run re-checks every program's live apply page for its current cycle deadline.
// If the page says "annual/rolling" with no fixed date, the entry is stored as a
// recurring rolling call (deadline null, tag "recurring") so the frontend shows
// ROLLING // ANNUAL. Entries without a verified apply_url are skipped and logged.
function scrapeRecurringBank(fetch) {
  const bank = require("../recurring_bank.json");
  const entries = bank.programs || [];
  return (async () => {
    const out = [];
    for (const cfg of entries) {
      if (!cfg.apply_url) {
        console.log(`  [recurring] skipping ${cfg.name}: no apply_url set in recurring_bank.json`);
        continue;
      }
      // The page scan below only looks at a short excerpt around the word "fee", which can
      // miss an application fee that lives in the application portal rather than on this
      // page. Fee status therefore has to be established by a person, not inferred here.
      if (cfg.fee_verified !== true) {
        console.log(`  [recurring] skipping ${cfg.name}: fee_verified is not true in recurring_bank.json`);
        continue;
      }
      try {
        const html = await fetchHtml(fetch, cfg.apply_url);
        const detail = extractDeadlineFromHtmlDetailed(html);
        const bodyText = cheerio.load(html)("body").text().replace(/\s+/g, " ").trim();
        const excerptStart = bodyText.toLowerCase().indexOf("fee");
        const feeExcerpt =
          excerptStart > -1 ? bodyText.slice(Math.max(0, excerptStart - 60), excerptStart + 60) : "";
        const tags = [...(cfg.tags || [])];
        if (!detail.deadline && detail.recurring) tags.push("recurring");
        out.push({
          source: cfg.source,
          title: cfg.name,
          type: cfg.type || "grant",
          deadline: detail.deadline,
          location: cfg.location || "See listing",
          is_remote: !!cfg.is_remote,
          link: cfg.apply_url,
          tags: [...new Set(tags)],
          requirements: feeExcerpt
            ? `Recurring annual program. Page mentions: "...${feeExcerpt.trim()}..."`
            : "Recurring annual program. No fee language detected on the live page.",
          has_fee: false,
        });
      } catch (err) {
        console.warn(`  [recurring] ${cfg.name} re-check failed:`, err.message);
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    return filterValid(out);
  })();
}

// Every source name this file can stamp on an item. index.js uses it so the end-of-run
// table lists sources that produced NOTHING too, which is how a broken parser shows up.
function expectedSourceNames() {
  const listing = [
    "cafe", "aca", "res_artis", "artconnect", "trans_artists", "submittable", "only_for_artists",
    "nyfa_classifieds", "art_rabbit", "call_for_curators", "texas_commission_arts", "burnaway_glasstire",
  ];
  const single = SINGLE_PROGRAM_PAGES.map((p) => p.source);
  const bank = (require("../recurring_bank.json").programs || [])
    .filter((p) => p.apply_url && p.fee_verified === true)
    .map((p) => p.source);
  const rss = RSS_FEEDS.map((f) => f.source);
  return [...new Set([...listing, ...single, ...bank, ...rss])];
}

module.exports = {
  SINGLE_PROGRAM_PAGES,
  scrapeSinglePage,
  scrapeListingSource,
  scrapeCaFE,
  scrapeSubmittable,
  scrapeNYFASource,
  scrapeResArtis,
  scrapeAAC,
  scrapeEFlux,
  scrapeArtconnect,
  scrapeTransArtists,
  scrapeGrantsArt,
  scrapeNYFAClassifieds,
  scrapeArtRabbit,
  scrapeCallForCurators,
  scrapeTexasCommissionOnTheArts,
  scrapeBurnawayGlasstire,
  scrapeRecurringBank,
  expectedSourceNames,
  RSS_FEEDS,
  scrapeRssFeed,
  scrapeAllRssFeeds,
};
