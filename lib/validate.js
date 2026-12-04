// lib/validate.js — shared validation rules for SUBM1T opportunities.
//
// EVERYTHING that ever gets inserted into the `opportunities` table must pass through
// isValid() (or, better, filterValid() — see below) first, regardless of which pipeline
// produced it (a structured-source scrape, a re-checked single program page, or an AI
// web-search discovery). Both index.js and lib/sources.js require this module so there
// is exactly one place that decides what counts as a valid, currently-open, fee-free call.

// ---------------------------------------------------------------------------
// Date handling
// ---------------------------------------------------------------------------
// Two bugs lived in the old date handling, both from the same root cause: mixing
// local-time parsing with UTC formatting (or vice versa) instead of being consistent.
//
// 1) `new Date("September 15, 2026")` — a non-ISO string — is parsed in an
//    IMPLEMENTATION-DEFINED timezone (local time, in Node/V8). Immediately calling
//    `.toISOString()` on that then converts it back to UTC, which can silently roll
//    the calendar date backward or forward by one day depending on the machine's
//    timezone. parseDeadline() below hand-parses the two formats our regexes
//    actually match (and ISO strings), so we never depend on that ambiguity.
// 2) Comparing parsed Date OBJECTS (`d >= new Date()`) is sensitive to the current
//    time-of-day: a deadline of literally today can get marked "expired" a few hours
//    before midnight depending on timezone math. Comparing DATE-ONLY STRINGS
//    (YYYY-MM-DD, lexicographically) avoids this entirely — todayISO() and
//    parseDeadline() both return plain date strings, and isFutureDate() just
//    compares those.

// Defaults to UTC (backward compatible with every existing caller — isFutureDate(),
// filterValid(), scrapeSinglePage()'s fallback-deadline decision, etc. all keep
// working exactly as before, unchanged). Pass an IANA zone name (e.g.
// "America/Chicago") to get "today" as that zone would see it instead — used by
// index.js's stricter, zone-specific pre-insert check and DB cleanup.
function todayISO(timeZone = "UTC") {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const get = (type) => parts.find((p) => p.type === type).value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

const MONTHS = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

// Tokens that show up in the wild meaning "there is no fixed date" — these should
// resolve to a rolling/unknown deadline (null), not be handed to a Date parser (which
// would already fail safely on them and return null too — this just makes the intent
// explicit rather than relying on that fallback behavior).
const NO_FIXED_DATE = /^(rolling|tbd|n\/a|ongoing|varies|open|continuous|none|see website)$/i;

// Parses a deadline string into a plain "YYYY-MM-DD" string, or null if it can't be
// confidently parsed. Handles: already-ISO strings, "MM/DD/YYYY", and "Month DD, YYYY"
// (the two non-ISO shapes our scraping regexes actually extract) explicitly, with a
// last-resort native Date parse (read back via UTC getters, never toISOString()'s
// local->UTC round trip) for anything else.
function parseDeadline(raw) {
  if (!raw) return null;
  const trimmed = String(raw).trim();

  if (NO_FIXED_DATE.test(trimmed)) return null;

  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;

  let m = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) {
    const [, mm, dd, yyyy] = m;
    return `${yyyy}-${mm.padStart(2, "0")}-${dd.padStart(2, "0")}`;
  }

  m = trimmed.match(/([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})/);
  if (m) {
    const mon = MONTHS[m[1].slice(0, 3).toLowerCase()];
    if (mon) return `${m[3]}-${String(mon).padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  }

  const d = new Date(trimmed);
  if (isNaN(d.getTime())) return null;
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

function isFutureDate(dateStr) {
  const iso = parseDeadline(dateStr);
  if (!iso) return false;
  return iso >= todayISO();
}

// Keywords that mean "the date coming up is a real deadline" — as opposed to, say,
// "Posted on" or "Published" (which are NEVER in this list, intentionally: since
// every match below is anchored to one of these keywords, a date near one of those
// other words is simply never considered, regardless of window size).
const DEADLINE_KEYWORD_RE =
  /(?:deadline|due date|apply by|closes|closing date|submissions? due|submission window|submissions? close|applications? due)/gi;

// How far past a deadline keyword we'll look for an actual date. Wide enough for
// real phrasing like "Deadline: please note applications must be submitted no later
// than October 15, 2026" (far more than the old 15-char window allowed), narrow
// enough that it still won't casually wander into an unrelated date elsewhere on
// the page.
const DATE_SEARCH_WINDOW = 100;

// Scans one window of text (already known to follow a deadline keyword) for a date,
// trying ISO, MM/DD/YYYY, "Month DD, YYYY", and finally a YEARLESS "Month DD" as a
// last resort. `fullText` is passed through only so the yearless case can check
// whether next year is explicitly mentioned anywhere on the page — see below.
function findDateInWindow(window, fullText) {
  let m = window.match(/\d{4}-\d{2}-\d{2}/);
  if (m) return m[0];

  m = window.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) return `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;

  m = window.match(/([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})/);
  if (m) {
    const mon = MONTHS[m[1].slice(0, 3).toLowerCase()];
    if (mon) return `${m[3]}-${String(mon).padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  }

  // Yearless, e.g. "Deadline: October 15". The negative lookahead keeps this from
  // ever firing on a date that DOES have a year right after it (that's the branch
  // above's job) — this is strictly a fallback for when no year is written at all.
  m = window.match(/([A-Za-z]{3,9})\.?\s+(\d{1,2})(?!\s*,?\s*\d{4})\b/);
  if (m) {
    const mon = MONTHS[m[1].slice(0, 3).toLowerCase()];
    if (mon) return resolveYearlessDate(mon, m[2], fullText);
  }

  return null;
}

// A yearless date is genuinely ambiguous — "October 15" could mean this year or
// next. Per spec: never GUESS it means next year just because the month has
// already passed this year. Only use next year if the page itself explicitly
// mentions it (a bare "2027" appearing anywhere in the surrounding text) —
// otherwise assume the current year, even if that date then reads as already past
// (isFutureDate()/filterValid() downstream will correctly drop it as expired in
// that case, which is the right outcome for a date we can't actually confirm).
function resolveYearlessDate(month, day, fullText) {
  const currentYear = new Date().getUTCFullYear();
  const nextYear = currentYear + 1;
  const nextYearMentioned = new RegExp(`\\b${nextYear}\\b`).test(fullText || "");
  const year = nextYearMentioned ? nextYear : currentYear;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

// Scans an arbitrary block of text (a scraped page body, an RSS item description, etc.)
// for a deadline mention and returns it as "YYYY-MM-DD", or null if nothing confident
// is found. Shared by lib/sources.js's single-program-page re-checker AND its RSS feed
// parser so the two don't maintain separate copies of the same regex logic.
//
// Works by finding every occurrence of a deadline-type keyword and looking only in a
// bounded window right after it — never by just finding "the first date anywhere in
// the text", which is what would risk grabbing an unrelated "Posted on"/"Published"
// date instead of the real deadline.
function extractDeadlineFromText(text) {
  if (!text) return null;
  const trimmed = String(text).trim();
  if (NO_FIXED_DATE.test(trimmed)) return null;

  DEADLINE_KEYWORD_RE.lastIndex = 0;
  let match;
  while ((match = DEADLINE_KEYWORD_RE.exec(trimmed))) {
    const windowStart = match.index + match[0].length;
    const window = trimmed.slice(windowStart, windowStart + DATE_SEARCH_WINDOW);
    const found = findDateInWindow(window, trimmed);
    if (found) return found;
    // No date found right after THIS keyword occurrence — keep scanning for another
    // occurrence of a deadline keyword later in the text rather than giving up.
  }

  return null;
}

// Extracts a deadline from raw HTML, preferring structured/machine-readable sources
// over plain-text scanning, in order of how much we should trust each one:
//   1. <time datetime="..."> — HTML5's own explicit way to mark up a date
//   2. JSON-LD structured data (schema.org validThrough / endDate)
//   3. Plain-text scanning via extractDeadlineFromText() (the fallback above)
// Callers that only have plain text (not full HTML, e.g. an RSS <description>) should
// keep using extractDeadlineFromText() directly — this one's for when a full page's
// HTML is available, which single-program-page re-checks and RSS item <content>
// fields sometimes are.
function extractDeadlineFromHtml(html) {
  if (!html) return null;
  const source = String(html);

  const timeMatches = source.matchAll(/<time\b[^>]*\bdatetime\s*=\s*["']([^"']+)["'][^>]*>/gi);
  for (const m of timeMatches) {
    const iso = parseDeadline(m[1]);
    if (iso) return iso;
  }

  const ldMatches = source.matchAll(/<script[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi);
  for (const m of ldMatches) {
    const iso = findDeadlineInJsonLd(m[1]);
    if (iso) return iso;
  }

  const plainText = source.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return extractDeadlineFromText(plainText);
}

// Walks a parsed JSON-LD blob (which can be a single object, an array of objects, or
// an object with an "@graph" array) looking for a validThrough or endDate field —
// the two schema.org properties that actually mean "this closes on X".
function findDeadlineInJsonLd(rawJson) {
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch (e) {
    return null; // malformed JSON-LD on the page — not our problem, just move on
  }

  const candidates = [];
  const collect = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach(collect);
      return;
    }
    candidates.push(node);
    if (Array.isArray(node["@graph"])) node["@graph"].forEach(collect);
  };
  collect(parsed);

  for (const obj of candidates) {
    const raw = obj.validThrough || obj.endDate;
    if (raw) {
      const iso = parseDeadline(raw);
      if (iso) return iso;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Fee / link checks
// ---------------------------------------------------------------------------

function looksFeeFree(opp) {
  if (opp.has_fee) return false;
  if (opp.has_selection_fee) return false;

  const text = `${opp.requirements || ""} ${opp.title || ""}`.toLowerCase();
  const mentionsAnyFee = /\$\s?\d|fee\b|entry cost/.test(text);
  const explicitlyNoFee = /no\s+(application\s+|entry\s+|submission\s+|jury\s+|selection\s+|processing\s+)?fee/.test(
    text
  );

  // A fee is mentioned (e.g. "$25 selection fee") without it being explicitly waived — reject.
  if (mentionsAnyFee && !explicitlyNoFee) return false;

  return true;
}

// Reject bare-domain links (e.g. "https://example.org" or "https://example.org/") —
// those send the artist to a homepage or search page instead of the specific call.
function isDeepLink(link) {
  try {
    const u = new URL(link);
    const path = u.pathname.replace(/\/+$/, ""); // strip trailing slash
    return path.length > 1; // must have more than just "/"
  } catch (e) {
    return false;
  }
}

// Normalizes a title for cross-source duplicate detection — e.g. "MacDowell Artist Residency"
// found by the daily program-page re-check and "MacDowell Artist Residency " (trailing space,
// different capitalization) found by AI discovery a week later should be treated as the SAME
// opportunity, even though they come from different `source` values.
function normalizeTitle(title) {
  return (title || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\w\s]/g, "") // strip punctuation
    .replace(/\s+/g, " ")
    .trim();
}

// ---------------------------------------------------------------------------
// Fuzzy duplicate detection (title similarity + normalized URL)
// ---------------------------------------------------------------------------
// normalizeTitle()'s exact-string matching (used for the DB's dedup_key) catches a lot,
// but not everything — "MacDowell Residency 2026" and "MacDowell Artist Residency"
// normalize to two different strings despite almost certainly being the same real
// opportunity, especially once more sources (Task 3) widen how many places the same
// program can get picked up from. These two checks give index.js a second, looser
// pass to catch that kind of near-duplicate, on top of (not instead of) the exact
// title/dedup_key matching that already exists.

const STOPWORDS = new Set(["the", "and", "for", "call", "open", "artist", "artists", "art"]);

// Tokenizes a title into the set of "meaningful" words used for similarity scoring —
// normalized the same way normalizeTitle() does, minus common words so generic terms
// every listing shares ("open call", "artist") don't inflate the similarity score.
function titleTokens(title) {
  return new Set(
    normalizeTitle(title)
      .split(" ")
      .filter((w) => w.length > 2 && !STOPWORDS.has(w) && !/^\d{4}$/.test(w)) // drop bare years (cycle noise, not identity)
  );
}

function jaccardSimilarity(aTokens, bTokens) {
  if (aTokens.size === 0 || bTokens.size === 0) return 0;
  let intersection = 0;
  for (const t of aTokens) {
    if (bTokens.has(t)) intersection++;
  }
  const union = aTokens.size + bTokens.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

// Conservative on purpose — this threshold only catches titles that share the clear
// majority of their meaningful words, not just a couple of common terms, since a
// false-positive merge here silently throws away a real, distinct opportunity.
function isFuzzyDuplicateTitle(titleA, titleB, threshold = 0.8) {
  return jaccardSimilarity(titleTokens(titleA), titleTokens(titleB)) >= threshold;
}

// Normalizes a URL for duplicate detection: lowercased host + path, with protocol,
// trailing slash, and query string/fragment stripped — so
// "https://example.org/apply/foo?utm_source=x" and "http://example.org/apply/foo/"
// are recognized as the same underlying application page. Falls back to a lowercased
// raw string for anything that doesn't parse as a URL at all, rather than throwing.
function normalizeUrlForDedup(link) {
  try {
    const u = new URL(link);
    return `${u.hostname.toLowerCase()}${u.pathname.replace(/\/+$/, "").toLowerCase()}`;
  } catch (e) {
    return String(link || "").toLowerCase();
  }
}

function isValid(opp) {
  if (!opp || !opp.title || opp.title.length < 10) return false;
  if (!opp.link || !opp.link.startsWith("http")) return false;
  if (!isDeepLink(opp.link)) return false;
  if (!looksFeeFree(opp)) return false;
  if (opp.deadline && !isFutureDate(opp.deadline)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// filterValid — the thing you actually want to call from scraping code.
// ---------------------------------------------------------------------------
// Runs isValid() over a list, but with per-item logging specifically for the expired-
// deadline case ("Skipping expired call: TITLE - Deadline: DATE"), which is the one
// rejection reason worth calling out by name — it's the difference between "never a
// real call" and "was a real call, now needs its seed/listing refreshed". Every source
// scraper AND index.js's final cross-tier gate should call this instead of a bare
// `.filter(isValid)`, so the log is identical and complete no matter where an item
// gets dropped.
function filterValid(opps, { verbose = true } = {}) {
  const kept = [];
  let expiredCount = 0;
  const today = todayISO();

  for (const opp of opps) {
    if (!opp) continue;

    if (opp.deadline) {
      const iso = parseDeadline(opp.deadline);
      if (iso && iso < today) {
        expiredCount++;
        if (verbose) {
          console.log(`[SUBM1T] Skipping expired call: ${opp.title || "(untitled)"} - Deadline: ${iso}`);
        }
        continue;
      }
    }

    if (isValid(opp)) kept.push(opp);
  }

  if (verbose && expiredCount > 0) {
    console.log(`[SUBM1T] Dropped ${expiredCount} expired call(s) out of ${opps.length} checked.`);
  }

  return kept;
}

module.exports = {
  isValid,
  looksFeeFree,
  isDeepLink,
  isFutureDate,
  normalizeTitle,
  parseDeadline,
  extractDeadlineFromText,
  extractDeadlineFromHtml,
  todayISO,
  filterValid,
  isFuzzyDuplicateTitle,
  normalizeUrlForDedup,
};
