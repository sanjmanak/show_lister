#!/usr/bin/env node
/**
 * Comedy Houston: what we send each venue.
 *
 * One page per venue to bring to a producer or venue conversation: how many
 * of their shows we list, and how many ticket clicks we sent them. Clicks
 * come from the plugin's click log (GET /comedy-houston/v1/click-report,
 * plugin 2.19.0+), which from 2.19.0 on also counts The Riot and Don't Tell
 * links (41% of all ticket links were invisible to it before).
 *
 *   node scripts/venue-report.js                    print to the terminal
 *   node scripts/venue-report.js --days=28 --out=../sales-bd/venue-report.md
 *
 * Needs WP_SITE_URL / WP_APP_USER / WP_APP_PASSWORD for click counts; without
 * them it still prints the inventory half. Read only. The output holds
 * commercial numbers: keep it out of this public repo.
 */

"use strict";

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const arg = (name, dflt) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : dflt;
};

const HOST_VENUES = {
  "theriothtx.com": "The Riot Comedy Club",
  "riotconroe.com": "The Riot Comedy Club — Conroe",
  "donttellcomedy.com": "Don't Tell Comedy",
};

function host(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  } catch (e) {
    return "";
  }
}

function summarize(events, clickRows, today) {
  const upcoming = events.filter((e) => e.date >= today && (!e.status || e.status === "on_sale"));
  const urlVenue = new Map(events.map((e) => [e.ticket_url, e]));
  const venues = new Map();
  const get = (name) => {
    if (!venues.has(name)) venues.set(name, { venue: name, listings: 0, next30: 0, clicks: 0, visitors: 0, shows: [] });
    return venues.get(name);
  };
  const in30 = new Date(new Date(today + "T12:00:00Z").getTime() + 30 * 864e5).toISOString().slice(0, 10);
  for (const e of upcoming) {
    const v = get(e.venue || "Unknown venue");
    v.listings++;
    if (e.date <= in30) v.next30++;
  }
  let unmatched = 0;
  for (const row of clickRows) {
    const ev = urlVenue.get(row.url);
    const name = ev ? ev.venue : HOST_VENUES[host(row.url)];
    if (!name) {
      unmatched += row.clicks;
      continue;
    }
    const v = get(name);
    v.clicks += row.clicks;
    v.visitors += row.visitors;
    v.shows.push({ name: ev ? ev.name : row.url, date: ev ? ev.date : "", clicks: row.clicks });
  }
  const list = Array.from(venues.values()).sort((a, b) => b.clicks - a.clicks || b.listings - a.listings);
  return { list, totalListings: upcoming.length, unmatched };
}

function render({ list, totalListings, unmatched }, days, haveClicks, today) {
  const totalClicks = list.reduce((n, v) => n + v.clicks, 0) + unmatched;
  const out = [`# Comedy Houston venue report, ${today}`, ""];
  out.push(
    haveClicks
      ? `Ticket clicks from comedyhouston.com in the last ${days} days: **${totalClicks}**. Upcoming shows listed: **${totalListings}**.`
      : `Upcoming shows listed: **${totalListings}**. Click counts not included (no WordPress credentials in this shell).`,
    "",
    "| Venue | Shows listed | Next 30 days | Share of calendar | Ticket clicks | People |",
    "|---|---:|---:|---:|---:|---:|"
  );
  for (const v of list.filter((v) => v.listings > 0 || v.clicks > 0)) {
    const share = totalListings ? Math.round((v.listings / totalListings) * 100) : 0;
    out.push(`| ${v.venue} | ${v.listings} | ${v.next30} | ${share}% | ${haveClicks ? v.clicks : "n/a"} | ${haveClicks ? v.visitors : "n/a"} |`);
  }
  if (haveClicks && unmatched) out.push("", `${unmatched} click(s) went to shows no longer in the feed and could not be matched to a venue.`);
  if (haveClicks) {
    for (const v of list.filter((v) => v.clicks > 0).slice(0, 6)) {
      out.push("", `## ${v.venue}`, "", `${v.clicks} ticket clicks from ${v.visitors} people in ${days} days, across ${v.listings} shows we list.`, "");
      for (const s of v.shows.sort((a, b) => b.clicks - a.clicks).slice(0, 8)) {
        out.push(`- ${s.clicks} click(s): ${s.name}${s.date ? " (" + s.date + ")" : ""}`);
      }
    }
    out.push("", "People counts are unique hashed visitors per show, added up, so someone who clicked two shows counts twice. A click is a visit to the ticket page, not a sale.");
  }
  return out.join("\n") + "\n";
}

async function main() {
  const days = Math.max(1, parseInt(arg("days", "28"), 10) || 28);
  const outPath = arg("out", "");
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date());
  const events = JSON.parse(fs.readFileSync(path.join(ROOT, "events.json"), "utf8")).events || [];

  let rows = [];
  let haveClicks = false;
  const { createWpClient } = require("./lib/wp");
  const wp = createWpClient({ userAgent: "ComedyHouston-VenueReport/1.0" });
  if (wp.hasCreds) {
    const res = await wp.request("GET", `/wp-json/comedy-houston/v1/click-report?days=${days}`);
    rows = (res && res.rows) || [];
    haveClicks = true;
  }
  const md = render(summarize(events, rows, today), days, haveClicks, today);
  if (outPath) {
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    fs.writeFileSync(outPath, md);
    console.log(`Wrote ${outPath}`);
  } else {
    process.stdout.write(md);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Venue report failed:", err.message);
    process.exit(1);
  });
}

module.exports = { summarize, render };
