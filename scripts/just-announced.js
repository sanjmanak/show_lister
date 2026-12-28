#!/usr/bin/env node

/**
 * Comedy Houston — "Just announced" detector
 *
 * Compares events.json against config/announced-seen.json (a set of event
 * ids already observed) and appends any newcomers to
 * config/just-announced.json — a rolling feed of {id, name, venue, date,
 * price, image_url, ticket_url, notable, first_seen}. Runs inside the
 * update-events workflow right after the fetch, so the feed is always
 * current and nobody ever has to diff events.json by hand.
 *
 * "Notable" is decided by scripts/lib/announce-rules.js against
 * config/announce-venues.json: big rooms (arenas, theaters, music halls),
 * headliner clubs, or an unlisted venue whose face-value floor is high,
 * minus showcases, recurring series and shows fewer than two weeks out.
 * Every feed entry is re-scored on every run, so a rule change applies to
 * the whole rolling window, not just to newcomers.
 *
 * What the window keeps (2026-12-03, after the Riot calendar flood):
 *   - Showcases, open mics, themed nights and recurring house shows
 *     (rules.perennialReason) are marked seen but never enter the feed.
 *     They can never become announcements, and 140 of them in one refresh
 *     once pushed every notable detection out of the window.
 *   - Entries whose show date has passed are dropped.
 *   - When the window is still over FEED_MAX, the oldest non-notable entries
 *     go first; notable entries are only trimmed as a last resort.
 *
 * Idempotent; state and feed are committed like the other config caches.
 * `--dry-run` prints what would change and writes nothing.
 */

"use strict";

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const EVENTS = path.join(ROOT, "events.json");
const SEEN = path.join(ROOT, "config", "announced-seen.json");
const FEED = path.join(ROOT, "config", "just-announced.json");
const FEED_MAX = 200; // rolling window; old entries fall off
const DRY_RUN = process.argv.includes("--dry-run");

const rules = require("./lib/announce-rules");

function loadJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return fallback; }
}

/**
 * Trim the rolling window. Past-dated shows leave first, then the oldest
 * non-notable entries, and only then the oldest notable ones. Returns the
 * kept list (original order preserved) plus counts for the log line.
 */
function trimFeed(list, today, max) {
  const past = list.filter((a) => a.date && a.date < today);
  let kept = list.filter((a) => !(a.date && a.date < today));
  let evictedPlain = 0;
  let evictedNotable = 0;
  if (kept.length > max) {
    let excess = kept.length - max;
    const drop = new Set();
    for (const a of kept) {
      if (excess <= 0) break;
      if (!a.notable) { drop.add(a.id); excess--; evictedPlain++; }
    }
    kept = kept.filter((a) => !drop.has(a.id));
    if (kept.length > max) {
      evictedNotable = kept.length - max;
      kept = kept.slice(-max);
    }
  }
  return { kept, past: past.length, evictedPlain, evictedNotable };
}

const events = loadJson(EVENTS, { events: [] }).events || [];
const seen = new Set(loadJson(SEEN, { ids: [] }).ids || []);
const feed = loadJson(FEED, { announcements: [] }).announcements || [];

const firstRun = seen.size === 0;
const now = new Date().toISOString();
const ctx = rules.buildContext(events);
const fresh = [];
const perennialSkips = new Map(); // reason -> count

for (const ev of events) {
  if (!ev.id || seen.has(ev.id)) continue;
  seen.add(ev.id);
  if (firstRun) continue; // seed silently — don't flag the whole backlog
  // A second or third performance of a show that is already listed (the
  // 9 PM after the 7 PM) is not a new announcement. fetch-events.js marks
  // those with series_id.
  if (ev.series_id) continue;
  const perennial = rules.perennialReason(ev, ctx);
  if (perennial) {
    const key = perennial.replace(/ \(\d+ weeks\)$/, "");
    perennialSkips.set(key, (perennialSkips.get(key) || 0) + 1);
    continue; // seen, but house shows never take a feed slot
  }
  const verdict = rules.classify(ev, ctx);
  fresh.push({
    id: ev.id,
    name: ev.name,
    venue: ev.venue,
    date: ev.date,
    time: ev.time,
    price_min: ev.price_min,
    price_max: ev.price_max,
    image_url: ev.image_url || "",
    ticket_url: ev.ticket_url || "",
    source: ev.source,
    notable: verdict.notable,
    tier: verdict.tier,
    notable_reason: verdict.reason,
    first_seen: now,
  });
}

// Re-score the existing window too: rules change, entries should follow.
// Entries already in the window that the perennial rule now catches are
// re-scored like everything else; they drop out through the trim since
// they are never notable.
const rescored = feed.concat(fresh).map((a) => {
  const v = rules.classify(a, ctx);
  return { ...a, notable: v.notable, tier: v.tier, notable_reason: v.reason };
});
const perennialInWindow = rescored.filter((a) => rules.perennialReason(a, ctx)).map((a) => a.id);
const perennialSet = new Set(perennialInWindow);
const { kept: merged, past, evictedPlain, evictedNotable } = trimFeed(
  rescored.filter((a) => !perennialSet.has(a.id)),
  ctx.today,
  FEED_MAX,
);

if (!DRY_RUN) {
  fs.writeFileSync(SEEN, JSON.stringify({ updated: now, ids: [...seen].sort() }, null, 0) + "\n");
  fs.writeFileSync(FEED, JSON.stringify({ updated: now, announcements: merged }, null, 1) + "\n");
}

if (firstRun) {
  console.log(`Just announced: seeded ${seen.size} existing event ids (no announcements flagged on first run).`);
} else {
  const freshIds = new Set(fresh.map((f) => f.id));
  const freshScored = merged.filter((a) => freshIds.has(a.id));
  const skipped = [...perennialSkips.entries()].map(([k, n]) => `${n} ${k}`).join(", ");
  console.log(`Just announced: ${fresh.length} new event(s), ${freshScored.filter((f) => f.notable).length} notable${skipped ? `; not kept: ${skipped}` : ""}.`);
  console.log(`  Window: ${merged.length} of ${FEED_MAX} (${merged.filter((a) => a.notable).length} notable); dropped ${perennialInWindow.length} house-show, ${past} past-dated, ${evictedPlain} oldest non-notable, ${evictedNotable} oldest notable.${DRY_RUN ? " [dry run, nothing written]" : ""}`);
  for (const f of freshScored.filter((f) => f.notable)) {
    console.log(`  NOTABLE (${f.notable_reason}): ${f.name} @ ${f.venue} on ${f.date} ($${f.price_min ?? "?"}-${f.price_max ?? "?"})`);
  }
}
