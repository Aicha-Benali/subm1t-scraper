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

// ---------------------------------------------------------------------------
// Deadline extraction — structured data first, then keyword-anchored text.
// Returns detail objects so callers can tell a real date from an estimate or a
// recurring/rolling cycle. Never returns a date from a keyword-less context.
// ---------------------------------------------------------------------------

const DEADLINE_KEYWORD_RE =
  /(?:deadline|due\b|due date|apply by|closes?\b|close date|closing date|applications? due|submissions? due|submission period|submission window|submissions? close|open until)/gi;

// How far past a deadline keyword to look for a date. Wide enough for real phrasing,
// narrow enough not to wander off to an unrelated date elsewhere on the page.
const DATE_SEARCH_WINDOW = 120;

const MONTH_NAME = "(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)";
const RECURRING_RE = /\b(annual|annually|every year|yearly|ongoing|rolling|biannual|quarterly|open year[- ]round)\b/i;

// Last day of a month. monthIndex is 1-12.
function lastDayOfMonth(year, monthIndex) {
  const d = new Date(Date.UTC(year, monthIndex, 0));
  return `${year}-${String(monthIndex).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

// Tries each supported date shape inside one window. Returns { iso, estimated } or null.
// Shapes: YYYY-MM-DD, Month DD, YYYY, DD Month YYYY, MM/DD/YYYY, Month YYYY (month-only,
// estimated to the last day of that month), and yearless Month DD (year inferred — see
// resolveYearlessDate).
function findDateInWindow(window, fullText) {
  let m = window.match(/\d{4}-\d{2}-\d{2}/);
  if (m) return { iso: m[0], estimated: false };

  m = window.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) return { iso: `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`, estimated: false };

  m = window.match(new RegExp(`${MONTH_NAME}\\.?\\s+(\\d{1,2}),?\\s+(\\d{4})`, "i"));
  if (m) {
    const mon = MONTHS[m[1].slice(0, 3).toLowerCase()];
    if (mon) return { iso: `${m[3]}-${String(mon).padStart(2, "0")}-${m[2].padStart(2, "0")}`, estimated: false };
  }

  m = window.match(new RegExp(`(\\d{1,2})\\s+${MONTH_NAME}\\.?,?\\s+(\\d{4})`, "i"));
  if (m) {
    const mon = MONTHS[m[2].slice(0, 3).toLowerCase()];
    if (mon) return { iso: `${m[3]}-${String(mon).padStart(2, "0")}-${m[1].padStart(2, "0")}`, estimated: false };
  }

  // Month YYYY only ("Closes December 2026"): the deadline is somewhere in that month,
  // so use the last day and flag it as an estimate. Must run AFTER the full-date shapes.
  m = window.match(new RegExp(`${MONTH_NAME}\\.?,?\\s+(\\d{4})(?!\\s*\\d)`, "i"));
  if (m) {
    const mon = MONTHS[m[1].slice(0, 3).toLowerCase()];
    if (mon) return { iso: lastDayOfMonth(Number(m[2]), mon), estimated: true };
  }

  // Yearless Month DD ("Deadline: October 15"). Year inferred conservatively.
  m = window.match(new RegExp(`${MONTH_NAME}\\.?\\s+(\\d{1,2})(?!\\s*,?\\s*\\d{4})\\b`, "i"));
  if (m) {
    const mon = MONTHS[m[1].slice(0, 3).toLowerCase()];
    if (mon) return { iso: resolveYearlessDate(mon, m[2], fullText), estimated: true };
  }

  return null;
}

// A yearless date is ambiguous. Never guess next year just because the month already
// passed this year; use next year only if the page itself mentions it.
function resolveYearlessDate(month, day, fullText) {
  const currentYear = new Date().getUTCFullYear();
  const nextYear = currentYear + 1;
  const nextYearMentioned = new RegExp(`\\b${nextYear}\\b`).test(fullText || "");
  const year = nextYearMentioned ? nextYear : currentYear;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

// Scans free text. Returns { deadline, estimated, recurring }.
//   deadline  — "YYYY-MM-DD" or null
//   estimated — true when the date was inferred (month-only or yearless)
//   recurring — true when the text describes an annual/rolling cycle AND no fixed date
function extractDeadlineInfo(text) {
  const none = { deadline: null, estimated: false, recurring: false };
  if (!text) return none;
  const trimmed = String(text).trim();
  if (NO_FIXED_DATE.test(trimmed)) return { ...none, recurring: true };

  DEADLINE_KEYWORD_RE.lastIndex = 0;
  let match;
  while ((match = DEADLINE_KEYWORD_RE.exec(trimmed))) {
    const windowStart = match.index + match[0].length;
    const window = trimmed.slice(windowStart, windowStart + DATE_SEARCH_WINDOW);
    const found = findDateInWindow(window, trimmed);
    if (found) return { deadline: found.iso, estimated: found.estimated, recurring: false };
  }

  // No fixed date. A recurring/annual cycle means "rolling", not "unknown".
  return { ...none, recurring: RECURRING_RE.test(trimmed) };
}

// Backward-compatible: returns just the ISO date (or null).
function extractDeadlineFromText(text) {
  return extractDeadlineInfo(text).deadline;
}

// Structured data first (<time datetime>, JSON-LD validThrough / endDate /
// applicationDeadline), then keyword-anchored text. Returns the same shape as
// extractDeadlineInfo, plus source ("structured" | "text" | null).
function extractDeadlineFromHtmlDetailed(html) {
  if (!html) return { deadline: null, estimated: false, recurring: false, source: null };
  const source_ = String(html);

  for (const m of source_.matchAll(/<time\b[^>]*\bdatetime\s*=\s*["']([^"']+)["'][^>]*>/gi)) {
    const iso = parseDeadline(m[1]);
    if (iso) return { deadline: iso, estimated: false, recurring: false, source: "structured" };
  }

  for (const m of source_.matchAll(/<script[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    const iso = findDeadlineInJsonLd(m[1]);
    if (iso) return { deadline: iso, estimated: false, recurring: false, source: "structured" };
  }

  const plainText = source_.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const info = extractDeadlineInfo(plainText);
  return { ...info, source: info.deadline ? "text" : null };
}

// Backward-compatible: ISO date or null.
function extractDeadlineFromHtml(html) {
  return extractDeadlineFromHtmlDetailed(html).deadline;
}

// Walks JSON-LD (object, array, or @graph) for validThrough / endDate / applicationDeadline.
function findDeadlineInJsonLd(rawJson) {
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch (e) {
    return null;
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
    const raw = obj.validThrough || obj.endDate || obj.applicationDeadline;
    if (raw) {
      const iso = parseDeadline(typeof raw === "string" ? raw : String(raw));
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
// Run-wide counters. `bySource` attributes every candidate to the `source` it came from, so
// index.js can show WHICH parser produced what. filterValid() runs twice on some items (once
// inside each scraper, once at the final gate in index.js), so a WeakSet makes sure each
// object is only counted once as "scraped".
const stats = { expiredDropped: 0, bySource: {} };
const countedAsScraped = new WeakSet();
const countedAsPassed = new WeakSet();

function sourceRow(source) {
  const key = source || "unknown";
  if (!stats.bySource[key]) {
    stats.bySource[key] = { scraped: 0, expired: 0, invalid: 0, passed: 0 };
  }
  return stats.bySource[key];
}

function filterValid(opps, { verbose = true } = {}) {
  const kept = [];
  let expiredCount = 0;
  const today = todayISO();

  for (const opp of opps) {
    if (!opp) continue;
    const row = sourceRow(opp.source);
    if (!countedAsScraped.has(opp)) {
      countedAsScraped.add(opp);
      row.scraped++;
    }

    if (opp.deadline) {
      const iso = parseDeadline(opp.deadline);
      if (iso && iso < today) {
        expiredCount++;
        stats.expiredDropped++;
        row.expired++;
        if (verbose) {
          console.log(`[SUBM1T] Skipping expired call: ${opp.title || "(untitled)"} - Deadline: ${iso}`);
        }
        continue;
      }
    }

    if (isValid(opp)) {
      kept.push(opp);
      if (!countedAsPassed.has(opp)) {
        countedAsPassed.add(opp);
        row.passed++;
      }
    } else {
      row.invalid++;
    }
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
  extractDeadlineInfo,
  extractDeadlineFromHtmlDetailed,
  stats,
  todayISO,
  filterValid,
  isFuzzyDuplicateTitle,
  normalizeUrlForDedup,
};
