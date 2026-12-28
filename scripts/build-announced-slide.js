#!/usr/bin/env node

/**
 * Comedy Houston: build the "Just announced" slide for the weekly roundup.
 *
 * Runs in generate-blog-post.yml after the weekly hero is built and before
 * the commit step. Writes:
 *   blog/weekly-announced.html   the slide markup
 *   blog/weekly-announced.png    1080x1080, slide 2 of the roundup carousel
 *   blog/weekly-announced.json   handoff to post-weekly-roundup.js, plus the
 *                                ids already featured and the screen's
 *                                decisions so nothing is shown or paid for twice
 *
 * "Just announced" = notable listings (lib/announce-rules.js) first seen
 * since the previous roundup went out, dated after the week slide 1 covers.
 * With OPENAI_API_KEY set, names the daily job never screened go through
 * lib/announce-gate.js (a few hundred tokens each); without it the
 * rule-cleaned title is used.
 *
 * Never fatal for the roundup: on any failure the handoff file says there is
 * no slide and the roundup posts the single hero image as it always has.
 *
 * Flags: --dry-run  select and print only, write nothing
 * Env:   ANNOUNCED_OUT_DIR  write the three files somewhere else (previews)
 */

"use strict";

const fs = require("fs");
const path = require("path");
const { selectAnnounced, captionLine, slideHTML } = require("./lib/announced-slide");

const ROOT = path.resolve(__dirname, "..");
const BLOG_DIR = path.join(ROOT, "blog");
const OUT_DIR = process.env.ANNOUNCED_OUT_DIR ? path.resolve(process.env.ANNOUNCED_OUT_DIR) : BLOG_DIR;
const FEED_PATH = path.join(ROOT, "config", "just-announced.json");
const POSTED_PATH = path.join(ROOT, "config", "announced-posted.json");
const EVENTS_PATH = path.join(ROOT, "events.json");
const STATE_PATH = path.join(BLOG_DIR, "weekly-post-state.json");
const HANDOFF_PATH = path.join(BLOG_DIR, "weekly-announced.json");
const OUT_JSON = path.join(OUT_DIR, "weekly-announced.json");
const OUT_HTML = path.join(OUT_DIR, "weekly-announced.html");
const OUT_PNG = path.join(OUT_DIR, "weekly-announced.png");

const DRY_RUN = process.argv.includes("--dry-run");
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_WINDOW_DAYS = 7;
const MAX_WINDOW_DAYS = 10;
const MAX_SCREEN_CALLS = 12;
const KEEP_IDS = 300;

function loadJson(p, fallback) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch (_) {
    return fallback;
  }
}

/** Monday of the current week in Houston. Must match post-weekly-roundup.js. */
function currentWeekMonday(now = new Date()) {
  const todayStr = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  const d = new Date(todayStr + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

function addDays(iso, n) {
  const d = new Date(iso + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** When the previous roundup went out, bounded so a missed week cannot flood the slide. */
function sinceInstant(state, weekMonday, now) {
  const earliest = now - MAX_WINDOW_DAYS * DAY_MS;
  const fallback = now - DEFAULT_WINDOW_DAYS * DAY_MS;
  const posts = [state.last_results && { week: state.last_posted_week, ...state.last_results }]
    .concat(Array.isArray(state.cleanup_queue) ? state.cleanup_queue : [])
    .filter((p) => p && p.postedAt && p.week !== weekMonday)
    .map((p) => Date.parse(p.postedAt))
    .filter((t) => Number.isFinite(t));
  const last = posts.length ? Math.max(...posts) : fallback;
  return new Date(Math.max(earliest, Math.min(last, now))).toISOString();
}

/**
 * Ids featured on EARLIER roundups. A re-run in the same week must rebuild
 * the same slide, so this week's own ids are not counted.
 */
function rollFeatured(previous, weekMonday) {
  const before = previous.featured_before || [];
  return previous.week_monday === weekMonday ? before : before.concat(previous.featured_ids || []);
}

/** What the daily job already decided, keyed by listing id. */
function decisionsFromHistory(posted) {
  const out = {};
  for (const s of posted.skipped || []) {
    // "recent repost" means it qualified and was only held back for spacing.
    if (s && s.id && s.reason !== "recent repost") out[s.id] = { qualifies: false, performer_name: null };
  }
  for (const p of posted.posted || []) {
    if (p && p.id) out[p.id] = { qualifies: true, performer_name: p.performer_name || null };
  }
  return out;
}

async function screenUnknown(selection, byId, decisions) {
  if (!process.env.OPENAI_API_KEY) {
    console.log("No OPENAI_API_KEY: using rule-cleaned names for anything not yet screened.");
    return 0;
  }
  const { llmGate } = require("./lib/announce-gate");
  let calls = 0;
  for (const g of selection.tiles.concat(selection.extras)) {
    if (g.ids.some((id) => decisions[id])) continue;
    if (calls >= MAX_SCREEN_CALLS) break;
    const a = byId.get(g.ids[0]);
    if (!a) continue;
    calls++;
    try {
      const verdict = await llmGate(a);
      const qualifies = !!(verdict && verdict.qualifies && (verdict.confidence == null || verdict.confidence >= 0.6));
      const decision = { qualifies, performer_name: (qualifies && verdict.performer_name) || null };
      for (const id of g.ids) decisions[id] = decision;
      console.log(`  screen: ${a.name} -> ${qualifies ? "yes (" + (decision.performer_name || g.name) + ")" : "no"}`);
    } catch (err) {
      console.log(`  screen failed for ${a.name}: ${String(err && err.message || err).split("\n")[0]} (kept under its listing name)`);
    }
  }
  return calls;
}

async function render(html) {
  let puppeteer;
  try {
    puppeteer = require("puppeteer");
  } catch (_) {
    throw new Error("puppeteer is not installed (npm install puppeteer --no-save)");
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(OUT_HTML, html);
  const browser = await puppeteer.launch({ headless: "new", args: ["--no-sandbox", "--disable-setuid-sandbox"] });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1080, height: 1080 });
    // A slow or dead venue image must not cost the slide: wait for the
    // network to settle but screenshot whatever is there after the cap.
    await page.goto(`file://${OUT_HTML}`, { waitUntil: "networkidle0", timeout: 25_000 }).catch((err) => {
      console.log(`  page load did not settle (${String(err.message).split("\n")[0]}); screenshotting anyway`);
    });
    await page.screenshot({ path: OUT_PNG, type: "png" });
  } finally {
    await browser.close();
  }
}

async function main() {
  const now = Date.now();
  const weekMonday = currentWeekMonday(new Date(now));
  const weekSunday = addDays(weekMonday, 6);
  const feed = loadJson(FEED_PATH, { announcements: [] });
  const announcements = Array.isArray(feed.announcements) ? feed.announcements : [];
  const eventsRaw = loadJson(EVENTS_PATH, []);
  const events = Array.isArray(eventsRaw) ? eventsRaw : eventsRaw.events || [];
  const state = loadJson(STATE_PATH, {});
  const previous = loadJson(HANDOFF_PATH, {});
  const featuredBefore = rollFeatured(previous, weekMonday);
  const decisions = { ...decisionsFromHistory(loadJson(POSTED_PATH, {})), ...(previous.decisions || {}) };
  const sinceIso = sinceInstant(state, weekMonday, now);
  const byId = new Map(announcements.map((a) => [a.id, a]));
  const pick = () =>
    selectAnnounced({ announcements, events, sinceIso, afterDate: weekSunday, excludeIds: featuredBefore, decisions });

  console.log("=== Comedy Houston: Just-announced slide ===");
  console.log(`Week of ${weekMonday}; listings first seen since ${sinceIso}; shows after ${weekSunday}`);

  let selection = pick();
  if (!DRY_RUN) {
    const calls = await screenUnknown(selection, byId, decisions);
    if (calls > 0) selection = pick();
  }
  const { tiles, extras } = selection;
  console.log(`Selected ${tiles.length} tile(s)${extras.length ? ` + ${extras.length} more name(s)` : ""}:`);
  for (const t of tiles) console.log(`  ${t.name} | ${t.label} | ${t.venue}`);

  if (DRY_RUN) return;

  const handoff = {
    week_monday: weekMonday,
    generated_at: new Date(now).toISOString(),
    image: null,
    items: [],
    caption_line: "",
    featured_ids: [],
    featured_before: featuredBefore.slice(-KEEP_IDS),
    // Keep decisions only for listings still in the feed.
    decisions: Object.fromEntries(Object.entries(decisions).filter(([id]) => byId.has(id))),
  };
  if (tiles.length > 0) {
    // Embed the photos so a venue that blocks hotlinking, or is slow at the
    // moment of the screenshot, cannot blank a tile.
    const { photoDataUri } = require("./lib/announce-card");
    for (const t of tiles) {
      for (const url of t.images || []) {
        const data = await photoDataUri(url);
        if (data) { t.image = data; break; }
      }
    }
    await render(slideHTML(tiles, extras));
    handoff.image = "weekly-announced.png";
    handoff.items = tiles.map((t) => ({ name: t.name, venue: t.venue, dates: t.dates, label: t.label }));
    handoff.caption_line = captionLine(tiles);
    handoff.featured_ids = tiles.concat(extras).flatMap((t) => t.ids);
    console.log(`Rendered ${OUT_PNG}`);
  } else {
    console.log("Nothing new to announce this week: the roundup posts the single hero image.");
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(OUT_JSON, JSON.stringify(handoff, null, 2) + "\n");
  console.log(`Wrote ${OUT_JSON}`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`Just-announced slide failed: ${err && err.message}`);
    // Leave a handoff that says "no slide" so the roundup cannot pair this
    // week's hero with a stale slide from an earlier week.
    try {
      if (!DRY_RUN) {
        const previous = loadJson(HANDOFF_PATH, {});
        const week = currentWeekMonday();
        fs.writeFileSync(
          OUT_JSON,
          JSON.stringify({ ...previous, week_monday: week, image: null, items: [], caption_line: "", featured_ids: [], featured_before: rollFeatured(previous, week), error: String(err && err.message) }, null, 2) + "\n"
        );
      }
    } catch (_) {}
    process.exit(0);
  });
}

module.exports = { currentWeekMonday, sinceInstant, decisionsFromHistory, rollFeatured };
