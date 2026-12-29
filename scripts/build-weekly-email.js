#!/usr/bin/env node
/**
 * Comedy Houston: the Thursday email, as a draft.
 *
 * The homepage popup has promised "every Thursday we email you the 5 worth
 * leaving the house for" since May 2026. This builds that email from
 * events.json (no model call, no Puppeteer) and writes it to
 * blog/weekly-email/. It sends NOTHING: the owner mails the list by hand
 * for now (decided 2026-12-28) and will move to an email service later.
 *
 *   npm run email:preview
 *   node scripts/build-weekly-email.js --issue=2027-01-07
 *
 * Open blog/weekly-email/preview.html in a browser, select all, copy, and
 * paste into a Gmail draft (formatting and links carry over). The subject
 * line is the first line of preview.txt. The address list is in WP admin
 * under Leads, Email subscribers. Use BCC.
 *
 * Steer an issue without touching code: config/weekly-email.json
 *   { "issue": "2026-12-31", "note": "one or two sentences in your voice",
 *     "pin": ["ali siddiq"], "skip": ["some show title"] }
 * "note", "pin" and "skip" apply only when "issue" matches the issue date,
 * so last week's note can never go out twice.
 */

"use strict";

const fs = require("fs");
const path = require("path");
const { normalizeName, containsTerm } = require("./lib/comedian-registry");

const ROOT = path.join(__dirname, "..");
const EVENTS_PATH = path.join(ROOT, "events.json");
const INDEX_PATH = path.join(ROOT, "blog", "comedians", "comedians-index.json");
const STEER_PATH = path.join(ROOT, "config", "weekly-email.json");
const PREVIEW_DIR = path.join(ROOT, "blog", "weekly-email");
const SITE = "https://comedyhouston.com";
const PICKS = 5;
const CHEAP_MAX = 15;

function readJson(p, fallback) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch (e) {
    return fallback;
  }
}

/** YYYY-MM-DD in Houston, whatever the runner's clock says. */
function todayInHouston(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(now);
}

function addDays(dateStr, n) {
  const d = new Date(dateStr + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function weekday(dateStr) {
  return new Date(dateStr + "T12:00:00Z").getUTCDay(); // 0 = Sunday
}

/** The issue covers its own day through Sunday (Thursday to Sunday on schedule). */
function weekendWindow(issueDate) {
  const dow = weekday(issueDate);
  const daysToSunday = dow === 0 ? 0 : 7 - dow;
  return { start: issueDate, end: addDays(issueDate, daysToSunday) };
}

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function shortDate(dateStr) {
  const d = new Date(dateStr + "T12:00:00Z");
  return `${DAY_NAMES[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

/** Reader-facing copy never carries an em or en dash (owner rule). */
function noDashes(s) {
  return String(s || "")
    .replace(/\s*[\u2014\u2013]\s*/g, ", ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function decodeEntities(s) {
  return String(s || "")
    .replace(/&#39;|&apos;|&#x27;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&nbsp;/gi, " ");
}

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * "Comedian Caleb Synan (Conan, Comedy Central) Headlines The Riot Houston"
 *   -> { name: "Caleb Synan", credits: "Conan, Comedy Central" }
 */
function cleanTitle(rawName) {
  let s = decodeEntities(rawName).replace(/\s+/g, " ").trim();
  let credits = "";
  const paren = s.match(/\(([^)]{3,80})\)/);
  if (paren) {
    credits = paren[1].trim();
    s = s.replace(paren[0], " ");
  }
  s = s
    .replace(/^(the riot presents:?|comedian|comic)\s+/i, "")
    .replace(/\s+(headlines?|headlining|live (at|in)|at the|in conroe)\b.*$/i, "")
    .replace(/\s*[:|]\s*live!?$/i, "")
    .replace(/\s+live!?$/i, "")
    .replace(/[\s,:|-]+$/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  return { name: noDashes(s) || noDashes(decodeEntities(rawName)), credits: noDashes(credits) };
}

function priceLabel(ev) {
  const p = ev.price_min;
  if (p === null || p === undefined) return "";
  if (Number(p) === 0) return "Free";
  return `From $${Number(p) % 1 === 0 ? Number(p) : Number(p).toFixed(2)}`;
}

function timeMinutes(t) {
  const m = String(t || "").match(/(\d{1,2}):(\d{2})\s*(AM|PM)/i);
  if (!m) return 24 * 60 + 1;
  let h = parseInt(m[1], 10) % 12;
  if (/pm/i.test(m[3])) h += 12;
  return h * 60 + parseInt(m[2], 10);
}

/** Same redirect the site's Get Tickets buttons use, so email clicks are counted. */
function trackedTicketUrl(ticketUrl) {
  const b64 = Buffer.from(String(ticketUrl), "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return `${SITE}/?ch_go=${b64}`;
}

function utm(url, issue, content) {
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}utm_source=newsletter&utm_medium=email&utm_campaign=thursday-${issue}&utm_content=${content}`;
}

function matchComedian(indexComedians, eventName) {
  const hay = normalizeName(eventName);
  for (const c of indexComedians) {
    for (const term of c.match || []) {
      if (term && containsTerm(hay, normalizeName(term))) return c;
    }
  }
  return null;
}

/**
 * Group this weekend's listings into acts (a comedian doing Fri and Sat, two
 * shows a night, is one act) and score them.
 */
function buildActs(events, indexComedians, window) {
  const acts = new Map();
  for (const ev of events) {
    if (!ev.date || ev.date < window.start || ev.date > window.end) continue;
    if (ev.status && ev.status !== "on_sale") continue;
    if (ev.is_open_mic) continue;
    if (ev.venue_tier === "excluded") continue;
    if (!/^https?:\/\//i.test(String(ev.ticket_url || ""))) continue;

    const comedian = matchComedian(indexComedians, ev.name);
    const title = cleanTitle(ev.name);
    const name = comedian ? comedian.name : title.name;
    const key = `${normalizeName(name)}|${normalizeName(ev.venue)}`;
    if (!acts.has(key)) {
      acts.set(key, {
        key,
        name,
        credits: title.credits,
        venue: noDashes(String(ev.venue || "").replace(/\s*-\s*TX$/i, "")),
        pageUrl: comedian && comedian.wpLink ? comedian.wpLink : "",
        shows: [],
        headliner: false,
        tier: ev.venue_tier || null,
        rawNames: new Set(),
      });
    }
    const act = acts.get(key);
    act.shows.push(ev);
    act.rawNames.add(String(ev.name || "").toLowerCase());
    if (ev.headliner) act.headliner = true;
    if (!act.credits && title.credits) act.credits = title.credits;
  }

  for (const act of acts.values()) {
    act.shows.sort((a, b) => a.date.localeCompare(b.date) || timeMinutes(a.time) - timeMinutes(b.time));
    const known = act.shows.map((s) => s.price_min).filter((p) => p !== null && p !== undefined);
    act.priceMin = known.length ? Math.min(...known.map(Number)) : null;
    let score = 0;
    if (act.tier === "big_room") score += 30;
    else if (act.tier === "headliner_room") score += 20;
    if (act.headliner) score += 25;
    if (act.pageUrl) score += 10;
    if (act.shows.some((s) => s.image_url)) score += 3;
    if (act.priceMin !== null) score += 2;
    act.score = score;
  }
  return Array.from(acts.values());
}

function pickActs(acts, steer = {}) {
  const norm = (s) => normalizeName(s);
  const skips = (steer.skip || []).map(norm).filter(Boolean);
  const pins = (steer.pin || []).map(norm).filter(Boolean);
  const matches = (act, terms) =>
    terms.some((t) => norm(act.name).includes(t) || Array.from(act.rawNames).some((r) => norm(r).includes(t)));

  const pool = acts
    .filter((a) => !matches(a, skips))
    .sort((a, b) => b.score - a.score || a.shows[0].date.localeCompare(b.shows[0].date) || a.name.localeCompare(b.name));

  const picks = [];
  const perVenue = new Map();
  const perDay = new Map();
  const take = (act, label) => {
    if (picks.includes(act)) return false;
    picks.push(act);
    if (label) act.label = label;
    perVenue.set(act.venue, (perVenue.get(act.venue) || 0) + 1);
    perDay.set(act.shows[0].date, (perDay.get(act.shows[0].date) || 0) + 1);
    return true;
  };

  for (const act of pool) {
    if (picks.length >= PICKS) break;
    if (matches(act, pins)) take(act, "Our pick");
  }
  // Keep one slot for a confirmed cheap night out when there is one. A price
  // we do not know is never called cheap.
  const cheap = pool.find((a) => !a.headliner && a.priceMin !== null && a.priceMin <= CHEAP_MAX);
  const mainSlots = cheap ? PICKS - 1 : PICKS;
  for (const act of pool) {
    if (picks.length >= mainSlots) break;
    if (act === cheap) continue;
    if ((perVenue.get(act.venue) || 0) >= 2) continue; // no single club owns the list
    if ((perDay.get(act.shows[0].date) || 0) >= 2) continue; // and no single night
    take(act);
  }
  if (cheap && picks.length < PICKS) take(cheap, cheap.priceMin === 0 ? "Free night out" : `$${CHEAP_MAX} or less`);
  for (const act of pool) {
    if (picks.length >= PICKS) break;
    take(act);
  }
  // Read in date order, like a plan for the weekend.
  return picks.sort((a, b) => a.shows[0].date.localeCompare(b.shows[0].date) || b.score - a.score);
}

function whenLabel(act) {
  const byDate = new Map();
  for (const s of act.shows) {
    if (!byDate.has(s.date)) byDate.set(s.date, []);
    if (s.time) byDate.get(s.date).push(s.time.replace(":00", "").replace(/\s/g, "").toLowerCase());
  }
  return Array.from(byDate.entries())
    .map(([date, times]) => `${shortDate(date)}${times.length ? " " + times.join(" & ") : ""}`)
    .join(" · ");
}

function timeLabel(t) {
  return String(t || "").replace(":00", "").replace(/\s/g, "").toLowerCase();
}

/**
 * One tracked ticket link per performance. An act with a Friday and a
 * Saturday show used to get a single button that went to the first show
 * only, so a reader who wanted Saturday landed on Friday's checkout.
 */
function showLinks(act) {
  const multiDay = new Set(act.shows.map((s) => s.date)).size > 1;
  return act.shows.map((s) => {
    const day = multiDay ? shortDate(s.date) : DAY_NAMES[weekday(s.date)];
    return { label: [day, timeLabel(s.time)].filter(Boolean).join(" "), url: trackedTicketUrl(s.ticket_url) };
  });
}

const LONG_DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/**
 * Where "all shows" points, and what the issue calls its dates. The site's
 * /this-weekend/ page is Friday to Sunday. An issue that starts earlier (the
 * usual Thursday send) covers a day that page leaves out, so it links to the
 * full listings, which start today, and says "Thursday through Sunday".
 */
function allShows(window, issue) {
  const startDow = weekday(window.start);
  const isWeekend = startDow === 5 || startDow === 6 || startDow === 0;
  return isWeekend
    ? { url: utm(`${SITE}/this-weekend/`, issue, "all-shows"), span: "this weekend" }
    : { url: utm(`${SITE}/`, issue, "all-shows"), span: `${LONG_DAYS[startDow]} through Sunday` };
}

function buildEmail({ issue, window, picks, totalShows, note }) {
  const names = picks.slice(0, 3).map((p) => p.name);
  const subject = noDashes(
    picks.length
      ? `${names.slice(0, 2).join(", ")}${picks.length > 2 ? " + " + (picks.length - 2) + " more" : ""}: Houston comedy this weekend`
      : "Houston comedy this weekend"
  );
  const { url: allUrl, span } = allShows(window, issue);
  const range = `${shortDate(window.start)} to ${shortDate(window.end)}`;

  const rows = picks
    .map((p, i) => {
      const links = showLinks(p);
      const BTN = "display:inline-block;background:#b01a3a;color:#ffffff;font-weight:800;text-decoration:none;border-radius:8px";
      const tickets =
        links.length === 1
          ? `<a href="${esc(links[0].url)}" style="${BTN};padding:10px 16px">Get tickets</a>`
          : `<span style="display:block;margin:0 0 6px;font-size:13px;font-weight:700;color:#3a3a4a">Tickets by showtime</span>` +
            links
              .map((l) => `<a href="${esc(l.url)}" style="${BTN};padding:12px 13px;margin:0 8px 8px 0;font-size:14px">${esc(l.label)}</a>`)
              .join("");
      const price = priceLabel({ price_min: p.priceMin });
      const meta = [whenLabel(p), p.venue, price].filter(Boolean).join(" | ");
      const sub = p.credits ? `Seen on ${p.credits}.` : "";
      const more = p.pageUrl
        ? ` <a href="${esc(utm(p.pageUrl, issue, "comedian-page"))}" style="color:#5c5c6b">About ${esc(p.name)}</a>`
        : "";
      return `
<tr><td style="padding:18px 0;border-top:1px solid #e6e6ec">
  <p style="margin:0 0 4px;font-size:12px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:#b01a3a">${i + 1} of ${picks.length}${p.label ? " · " + esc(p.label) : ""}</p>
  <p style="margin:0 0 4px;font-size:20px;line-height:1.25;font-weight:800;color:#1a1a2e">${esc(p.name)}</p>
  <p style="margin:0 0 8px;font-size:15px;line-height:1.45;color:#3a3a4a">${esc(meta)}</p>
  ${sub ? `<p style="margin:0 0 10px;font-size:15px;line-height:1.45;color:#3a3a4a">${esc(sub)}</p>` : ""}
  <p style="margin:0;font-size:15px">${tickets}${more ? (links.length === 1 ? " &nbsp; " : `<span style="display:block;margin-top:2px">`) + more + (links.length === 1 ? "" : "</span>") : ""}</p>
</td></tr>`;
    })
    .join("");

  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:0;background:#f3f3f6">
<div style="display:none;max-height:0;overflow:hidden">The ${picks.length} Houston comedy shows worth leaving the house for, ${esc(range)}.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f3f6"><tr><td align="center" style="padding:20px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:12px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif">
<tr><td style="padding:24px 24px 6px">
  <p style="margin:0 0 6px;font-size:12px;font-weight:800;letter-spacing:.08em;text-transform:uppercase;color:#b01a3a">Comedy Houston · ${esc(range)}</p>
  <p style="margin:0 0 10px;font-size:25px;line-height:1.2;font-weight:800;color:#1a1a2e">The ${picks.length} worth leaving the house for</p>
  <p style="margin:0 0 6px;font-size:15px;line-height:1.5;color:#3a3a4a">${totalShows} comedy shows are on sale in Houston ${span}. These are the ones we would pick.</p>
  ${note ? `<p style="margin:10px 0 6px;font-size:15px;line-height:1.5;color:#1a1a2e;border-left:3px solid #b01a3a;padding-left:12px">${esc(noDashes(note))}</p>` : ""}
</td></tr>
<tr><td style="padding:0 24px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows}</table></td></tr>
<tr><td style="padding:18px 24px 24px;border-top:1px solid #e6e6ec">
  <p style="margin:0 0 4px;font-size:15px;line-height:1.5;color:#3a3a4a"><a href="${esc(allUrl)}" style="color:#b01a3a;font-weight:700">See all ${totalShows} shows ${span}</a></p>
  <p style="margin:0;font-size:13px;line-height:1.5;color:#5c5c6b">Know someone who needs a night out? Forward this.</p>
  <p style="font-size:12px;line-height:1.5;color:#777;margin:22px 0 0">You are getting this because you signed up at comedyhouston.com. To stop, reply with the word stop.</p>
</td></tr>
</table></td></tr></table></body></html>`;

  const text =
    `COMEDY HOUSTON, ${range}\nThe ${picks.length} worth leaving the house for\n\n` +
    (note ? noDashes(note) + "\n\n" : "") +
    picks
      .map((p, i) => {
        const price = priceLabel({ price_min: p.priceMin });
        return (
          `${i + 1}. ${p.name}${p.label ? " (" + p.label + ")" : ""}\n` +
          `   ${[whenLabel(p), p.venue, price].filter(Boolean).join(" | ")}\n` +
          (p.credits ? `   Seen on ${p.credits}.\n` : "") +
          (showLinks(p).length === 1
            ? `   Tickets: ${showLinks(p)[0].url}`
            : `   Tickets by showtime:\n` + showLinks(p).map((l) => `     ${l.label}: ${l.url}`).join("\n"))
        );
      })
      .join("\n\n") +
    `\n\nAll ${totalShows} shows ${span}: ${allUrl}\n\nYou are getting this because you signed up at comedyhouston.com. To stop, reply with the word stop.`;

  return { subject, html, text };
}

function compose(now = new Date(), overrides = {}) {
  const issue = overrides.issue || todayInHouston(now);
  const events = overrides.events || (readJson(EVENTS_PATH, { events: [] }).events || []);
  const indexComedians = overrides.indexComedians || (readJson(INDEX_PATH, { comedians: [] }).comedians || []);
  const steerRaw = overrides.steer || readJson(STEER_PATH, {});
  const steer = steerRaw && steerRaw.issue === issue ? steerRaw : {};
  const window = weekendWindow(issue);
  const acts = buildActs(events, indexComedians, window);
  const picks = pickActs(acts, steer);
  const totalShows = acts.reduce((n, a) => n + a.shows.length, 0);
  const email = buildEmail({ issue, window, picks, totalShows, note: steer.note || "" });
  return { issue, window, picks, totalShows, ...email };
}

function main() {
  const issueArg = (process.argv.find((a) => a.startsWith("--issue=")) || "").slice(8);
  const out = compose(new Date(), issueArg ? { issue: issueArg } : {});

  console.log(`Issue ${out.issue} (${out.window.start} to ${out.window.end}): ${out.totalShows} shows, ${out.picks.length} picks.`);
  for (const p of out.picks) console.log(`  - ${p.name} @ ${p.venue} (${whenLabel(p)})${p.label ? " [" + p.label + "]" : ""}`);
  console.log(`Subject: ${out.subject}`);
  if (out.picks.length < 3) {
    console.log(`Only ${out.picks.length} pick(s) this weekend. A thin list is worse than no email; check events.json before sending.`);
  }

  fs.mkdirSync(PREVIEW_DIR, { recursive: true });
  fs.writeFileSync(path.join(PREVIEW_DIR, "preview.html"), out.html);
  fs.writeFileSync(path.join(PREVIEW_DIR, "preview.txt"), `Subject: ${out.subject}\n\n${out.text}\n`);
  console.log(`Wrote ${path.join(PREVIEW_DIR, "preview.html")} and preview.txt. Nothing was sent.`);
}

if (require.main === module) main();

module.exports = { compose, buildActs, pickActs, buildEmail, cleanTitle, weekendWindow, trackedTicketUrl, showLinks, allShows, noDashes, todayInHouston };
