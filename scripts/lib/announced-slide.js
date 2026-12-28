/**
 * Comedy Houston: "Just announced" slide for the weekly roundup (shared).
 *
 * The Monday roundup is a two-slide carousel since 2026-12-28:
 *   slide 1  who is in Houston this week (blog/weekly-hero.png)
 *   slide 2  who was announced since the last roundup, for later dates
 *            (blog/weekly-announced.png, built here)
 *
 * This replaces the daily one-card-per-show posts, which reached about two
 * dozen accounts each. Pure functions only (selection, labels, HTML) so the
 * tests can cover them; scripts/build-announced-slide.js does the I/O.
 */

"use strict";

const { pickDisplayImage, isUsableImageUrl } = require("./image-utils");
const { displayVenue } = require("./announce-card");

const MAX_TILES = 6;
const MAX_EXTRA_NAMES = 6;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function normalize(s) {
  return String(s || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Rule-based performer name from a listing title, used when the LLM screen
 * has not supplied one. "Comedian Luis Lopez (Don't Tell Comedy) Headlines
 * The Riot Houston" -> "Luis Lopez"; "Ben Bankas: On Thin Ice" -> "Ben Bankas".
 */
function cleanName(title) {
  let n = String(title || "").trim();
  const presents = /\bpresents\b\s*:?\s*(.+)$/i.exec(n);
  if (presents) n = presents[1].trim();
  n = n.replace(/^(?:comedian|headliner|comic)\s+/i, "").replace(/^(?:comedian|headliner|comic)\s+/i, "");
  n = n.split(/\s+\(|\s*:\s+|\s+[-\u2013\u2014]\s+|\s+headlines\b|\s+live\s+(?:at|in)\b/i)[0];
  return n.replace(/^["'\u201c\u201d]+|["'\u201c\u201d]+$/g, "").trim();
}

/** "Mar 26", "Mar 25 to 27", "Mar 30 to Apr 1". No weekday: it has to fit a tile. */
function datesLabel(dates) {
  const ds = [...new Set(dates)].sort();
  if (!ds.length) return "";
  const part = (iso) => {
    const [, m, d] = iso.split("-").map(Number);
    return { m, d, text: `${MONTHS[m - 1]} ${d}` };
  };
  const a = part(ds[0]);
  if (ds.length === 1) return a.text;
  const b = part(ds[ds.length - 1]);
  return a.m === b.m ? `${a.text} to ${b.d}` : `${a.text} to ${b.text}`;
}

/**
 * Pick what goes on the slide.
 *
 * opts:
 *   announcements  config/just-announced.json `announcements`
 *   events         events.json events (to drop shows that were pulled)
 *   sinceIso       only listings first seen at or after this instant
 *   afterDate      only shows dated after this day (YYYY-MM-DD): the Sunday
 *                  of the posted week, since slide 1 already covers the week
 *   excludeIds     ids featured on an earlier roundup
 *   decisions      { [id]: { qualifies: bool, performer_name: string|null } }
 *                  from the LLM screen. A listing with a decision of
 *                  qualifies=false is dropped; one with no decision is kept
 *                  under its rule-cleaned name.
 *
 * Returns { tiles, extras } where each entry is
 *   { name, venue, dates, label, image, images, tier, ids }.
 */
function selectAnnounced(opts) {
  const {
    announcements = [],
    events = [],
    sinceIso = "",
    afterDate = "",
    excludeIds = [],
    decisions = {},
  } = opts || {};
  const excluded = new Set(excludeIds);
  const liveIds = new Set();
  let horizon = "";
  for (const ev of events) {
    if (!ev || !ev.date) continue;
    if (ev.date > horizon) horizon = ev.date;
    if (ev.status !== "cancelled" && ev.status !== "postponed") liveIds.add(ev.id);
  }

  const groups = new Map();
  for (const a of announcements) {
    if (!a || !a.notable || !a.date || !a.id) continue;
    if (sinceIso && String(a.first_seen || "") < sinceIso) continue;
    if (afterDate && a.date <= afterDate) continue;
    if (excluded.has(a.id)) continue;
    // Inside the window events.json covers, a listing that is no longer
    // there (or is cancelled) was pulled by the venue.
    if (horizon && a.date <= horizon && !liveIds.has(a.id)) continue;
    const decision = decisions[a.id];
    if (decision && decision.qualifies === false) continue;
    const name = (decision && decision.performer_name) || cleanName(a.name);
    if (!name) continue;
    const key = normalize(name);
    if (!key) continue;
    if (!groups.has(key)) {
      groups.set(key, { name, venue: displayVenue(a.venue), dates: [], images: [], tier: a.tier || "", ids: [], screened: false });
    }
    const g = groups.get(key);
    g.dates.push(a.date);
    g.ids.push(a.id);
    if (decision && decision.qualifies) g.screened = true;
    // Every usable image is kept: the first listing of a run often carries
    // the box office's generic category art and a later one the real photo.
    if (a.image_url && isUsableImageUrl(a.image_url) && !g.images.includes(a.image_url)) g.images.push(a.image_url);
    if (a.tier === "big_room") g.tier = "big_room";
  }

  const list = [...groups.values()].map((g) => {
    const dates = [...new Set(g.dates)].sort();
    return { ...g, dates, label: datesLabel(dates), image: g.images[0] || "" };
  });
  // Names the screen confirmed first, then arenas and theaters, then the
  // longest runs, then the soonest date.
  list.sort(
    (a, b) =>
      Number(b.screened) - Number(a.screened) ||
      Number(b.tier === "big_room") - Number(a.tier === "big_room") ||
      b.dates.length - a.dates.length ||
      a.dates[0].localeCompare(b.dates[0]) ||
      a.name.localeCompare(b.name)
  );
  return { tiles: list.slice(0, MAX_TILES), extras: list.slice(MAX_TILES, MAX_TILES + MAX_EXTRA_NAMES) };
}

/** One line for the caption. Empty when there is nothing to swipe to. */
function captionLine(tiles) {
  if (!tiles || !tiles.length) return "";
  const parts = tiles.map((t) => `${t.name} (${t.label})`);
  return `Swipe for who was just announced: ${parts.join(", ")}.`;
}

/**
 * Put the swipe line above the hashtag block when there is one, so the
 * hashtags and the handles stay last.
 */
function addCaptionLine(caption, line) {
  if (!line) return caption;
  const paragraphs = String(caption || "").trim().split(/\n{2,}/);
  const idx = paragraphs.findIndex((p) => /^\s*#\w/.test(p));
  if (idx > 0) paragraphs.splice(idx, 0, line);
  else paragraphs.push(line);
  return paragraphs.join("\n\n");
}

/** 1080x1080 slide in the same visual system as the weekly hero. */
function slideHTML(tiles, extras = []) {
  const count = tiles.length;
  let gridClass = "cols-3";
  if (count === 4) gridClass = "cols-2";
  else if (count <= 3) gridClass = `cols-${Math.max(count, 1)}`;

  const items = tiles
    .map((t) => {
      const { displayImage } = pickDisplayImage({ eventImageUrl: t.image, comedianName: t.name });
      const fallback = pickDisplayImage({ eventImageUrl: "", comedianName: t.name }).displayImage;
      return `      <div class="grid-item">
        <img src="${esc(displayImage)}" alt="${esc(t.name)}" onerror="this.onerror=null;this.src='${esc(fallback)}'">
        <div class="grid-name">${esc(t.name)}</div>
        <div class="grid-meta">${esc(t.label)} &middot; ${esc(t.venue)}</div>
      </div>`;
    })
    .join("\n");
  // One quiet line, not a row of chips: with one or two names the chips read
  // as a stray label.
  const extraSection = extras.length
    ? `  <div class="extra-lineup">Also announced: ${extras.map((t) => esc(t.name)).join(", ")}</div>`
    : "";

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600;700;800;900&display=swap" rel="stylesheet">
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      width: 1080px;
      height: 1080px;
      font-family: 'Inter', sans-serif;
      background: linear-gradient(135deg, #0a0a0f 0%, #1a1a2e 50%, #16213e 100%);
      color: #f0f0f5;
      display: flex;
      flex-direction: column;
      justify-content: center;
      align-items: center;
      overflow: hidden;
      position: relative;
    }
    .bg-accent { position: absolute; width: 500px; height: 500px; border-radius: 50%; filter: blur(140px); opacity: 0.15; }
    .bg-accent-1 { background: #7c5cff; top: -150px; right: -100px; }
    .bg-accent-2 { background: #ff4d6a; bottom: -150px; left: -100px; }
    .header-label { font-size: 18px; font-weight: 600; letter-spacing: 6px; text-transform: uppercase; color: #ff4d6a; margin-bottom: 10px; z-index: 1; }
    .title { font-size: 62px; font-weight: 900; letter-spacing: -1px; margin-bottom: 40px; z-index: 1; text-align: center; }
    .headshot-grid { display: grid; gap: 26px 54px; z-index: 1; margin-bottom: 30px; justify-items: center; }
    .headshot-grid.cols-1 { grid-template-columns: 1fr; max-width: 420px; }
    .headshot-grid.cols-2 { grid-template-columns: repeat(2, 1fr); max-width: 720px; }
    .headshot-grid.cols-3 { grid-template-columns: repeat(3, 1fr); max-width: 940px; }
    .grid-item { display: flex; flex-direction: column; align-items: center; gap: 8px; }
    .grid-item img { width: 250px; height: 250px; border-radius: 50%; object-fit: cover; border: 4px solid rgba(124, 92, 255, 0.55); margin-bottom: 4px; }
    .headshot-grid.cols-2 .grid-item img,
    .headshot-grid.cols-1 .grid-item img { width: 310px; height: 310px; border-width: 5px; }
    .grid-name { font-size: 22px; font-weight: 700; color: #ffffff; text-align: center; max-width: 280px; line-height: 1.2; }
    .grid-meta { font-size: 17px; font-weight: 600; color: #c9c9d6; text-align: center; max-width: 280px; line-height: 1.25; }
    .headshot-grid.cols-2 .grid-name,
    .headshot-grid.cols-1 .grid-name { font-size: 27px; max-width: 330px; }
    .headshot-grid.cols-2 .grid-meta,
    .headshot-grid.cols-1 .grid-meta { font-size: 20px; max-width: 330px; }
    .extra-lineup { z-index: 1; margin-bottom: 18px; max-width: 860px; text-align: center; font-size: 19px; font-weight: 600; color: #c9c9d6; line-height: 1.3; }
    .foot { font-size: 23px; font-weight: 500; color: #9999aa; z-index: 1; }
    .brand { position: absolute; bottom: 34px; font-size: 16px; font-weight: 600; letter-spacing: 2px; color: #666677; z-index: 1; }
  </style>
</head>
<body>
  <div class="bg-accent bg-accent-1"></div>
  <div class="bg-accent bg-accent-2"></div>
  <div class="header-label">Just Announced</div>
  <div class="title">Coming to Houston</div>
  <div class="headshot-grid ${gridClass}">
${items}
  </div>
${extraSection}
  <div class="foot">Dates and tickets on the site</div>
  <div class="brand">COMEDYHOUSTON.COM</div>
</body>
</html>`;
}

module.exports = { MAX_TILES, cleanName, datesLabel, selectAnnounced, captionLine, addCaptionLine, slideHTML };
