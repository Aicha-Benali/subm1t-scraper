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

function todayISO() {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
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

// Loose date patterns commonly seen on org apply pages or in RSS/feed descriptions, e.g.
// "Deadline: September 15, 2026", "Apply by 09/15/2026", "Applications due Sep 15 2026"
//
// NOTE on a bug that lived here before: the original version of this pattern used a
// trailing /i (case-insensitive) flag together with `[A-Z]` and a GREEDY `\D{0,15}`.
// Because /i makes [A-Z] match lowercase too, the greedy quantifier only backtracked
// the bare minimum needed to find *some* match — which, for longer month names, meant
// it ate into the month name itself and left a garbled capture (e.g. "ber 15, 2026"
// instead of "September 15, 2026", which then fails to parse and silently returns no
// deadline). Shorter months like "Jan"/"Dec" happened to work by luck; "September" and
// "October" did not. Fixed by case-marking the keyword alternation explicitly instead
// of relying on a blanket /i flag, and making the filler-text quantifier LAZY (`?`) so
// it stops as soon as it can, rather than needing to backtrack into real content.
const DEADLINE_PATTERNS = [
  /(?:[Dd]eadline|[Aa]pply by|[Aa]pplications? due|[Dd]ue date|[Ss]ubmissions? close)\D{0,15}?([A-Z][a-z]{2,8}\.?\s+\d{1,2},?\s+\d{4})/,
  /(?:[Dd]eadline|[Aa]pply by|[Aa]pplications? due|[Dd]ue date|[Ss]ubmissions? close)\D{0,15}?(\d{1,2}\/\d{1,2}\/\d{4})/,
];

// Scans an arbitrary block of text (a scraped page body, an RSS item description, etc.)
// for a deadline mention and returns it as "YYYY-MM-DD", or null if nothing confident
// is found. Shared by lib/sources.js's single-program-page re-checker AND its RSS feed
// parser so the two don't maintain separate copies of the same regex logic.
function extractDeadlineFromText(text) {
  if (!text) return null;
  const trimmed = String(text).trim();
  if (NO_FIXED_DATE.test(trimmed)) return null;
  for (const re of DEADLINE_PATTERNS) {
    const m = text.match(re);
    if (m) {
      const iso = parseDeadline(m[1]);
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
  const mentionsAnyFee = /\$\s?\d|fee\b/.test(text);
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
  todayISO,
  filterValid,
};
