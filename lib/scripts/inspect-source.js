#!/usr/bin/env node
// scripts/inspect-source.js — find working CSS selectors for a listing page.
//
//   node scripts/inspect-source.js https://example.org/opportunities
//
// Fetches the page the same way the scraper does, then looks for REPEATING elements that
// each contain a link and a heading (i.e. listing cards), and prints the best candidates as
// ready-to-paste `scrapeListingSource` config values, with sample titles so you can eyeball
// whether the selector is catching real listings instead of nav links or footers.
//
// Needs normal internet access, so run it on your own machine (or in a GitHub Action) — it
// can't run from a locked-down sandbox. A page that renders its listings with JavaScript
// (like e-flux and NYFA Source did) will show ZERO candidates: that means plain fetch+cheerio
// can't see the listings and the source needs a headless browser or an API instead.

const fetch = require("node-fetch");
const cheerio = require("cheerio");

const url = process.argv[2];
if (!url) {
  console.error("usage: node scripts/inspect-source.js <listing-page-url>");
  process.exit(1);
}

const sig = ($, el) => {
  const tag = el.tagName;
  const cls = ($(el).attr("class") || "").split(/\s+/).filter(Boolean).slice(0, 2).join(".");
  return cls ? `${tag}.${cls}` : tag;
};

(async () => {
  const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (SUBM1T selector inspector)" } });
  console.log(`HTTP ${res.status} ${url}`);
  const html = await res.text();
  const $ = cheerio.load(html);

  const groups = new Map();
  $("article, li, tr, div, section").each((_, el) => {
    const $el = $(el);
    const heading = $el.find("h1, h2, h3, h4, .title, [class*=title]").first();
    const link = $el.find("a[href]").first();
    if (!heading.length || !link.length) return;
    const text = $el.text().replace(/\s+/g, " ").trim();
    if (text.length < 30 || text.length > 1500) return; // skip tiny widgets and whole-page wrappers
    const key = sig($, el);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ el, heading, link });
  });

  const ranked = [...groups.entries()].filter(([, v]) => v.length >= 3).sort((a, b) => b[1].length - a[1].length).slice(0, 4);
  if (ranked.length === 0) {
    console.log("\nNo repeating card structure found. If the page visibly lists opportunities in a browser, they are");
    console.log("probably rendered by JavaScript, and this source needs a headless browser or an API.");
    return;
  }
  for (const [key, items] of ranked) {
    const first = items[0];
    const hSig = sig($, first.heading[0]);
    console.log(`\n--- ${items.length} matches for  itemSelector: "${key}"`);
    console.log(`    titleSelector: "${hSig}"   linkSelector: "a"`);
    items.slice(0, 3).forEach((it, i) => {
      const href = it.link.attr("href");
      console.log(`    sample ${i + 1}: ${it.heading.text().replace(/\s+/g, " ").trim().slice(0, 70)}  ->  ${href}`);
    });
  }
})().catch((e) => { console.error("failed:", e.message); process.exit(1); });
