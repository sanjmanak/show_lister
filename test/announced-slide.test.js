"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { cleanName, datesLabel, selectAnnounced, captionLine, addCaptionLine, slideHTML } = require("../scripts/lib/announced-slide");
const { sinceInstant, decisionsFromHistory, rollFeatured } = require("../scripts/build-announced-slide");

const ann = (id, name, date, extra = {}) => ({
  id, name, date, venue: "Houston Improv", notable: true, tier: "headliner_room",
  first_seen: "2026-12-26T12:00:00.000Z", image_url: `https://img.example/${id}.jpg`, ...extra,
});

test("cleanName strips venue framing and tour subtitles", () => {
  assert.equal(cleanName("Comedian Luis Lopez (Don't Tell Comedy, Amazon TV) Headlines The Riot Houston"), "Luis Lopez");
  assert.equal(cleanName("Ben Bankas: On Thin Ice"), "Ben Bankas");
  assert.equal(cleanName("The Riot Comedy Club presents Headliner Will Abeles"), "Will Abeles");
  assert.equal(cleanName("Giggly Squad: The Gehls Gehl Tour"), "Giggly Squad");
  assert.equal(cleanName("Nate Jackson"), "Nate Jackson");
});

test("datesLabel covers one night, a run, and a run across months", () => {
  assert.equal(datesLabel(["2027-03-26"]), "Mar 26");
  assert.equal(datesLabel(["2027-03-27", "2027-03-25", "2027-03-26", "2027-03-26"]), "Mar 25 to 27");
  assert.equal(datesLabel(["2027-03-31", "2027-04-01"]), "Mar 31 to Apr 1");
});

test("a multi-night run becomes one tile, whatever the listing titles say", () => {
  const { tiles } = selectAnnounced({
    announcements: [
      ann("a1", "Ben Bankas: On Thin Ice", "2027-03-25"),
      ann("a2", "Ben Bankas", "2027-03-26"),
      ann("a3", "Ben Bankas", "2027-03-27"),
    ],
    sinceIso: "2026-12-21T00:00:00.000Z",
    afterDate: "2027-01-03",
  });
  assert.equal(tiles.length, 1);
  assert.equal(tiles[0].name, "Ben Bankas");
  assert.equal(tiles[0].label, "Mar 25 to 27");
  assert.deepEqual(tiles[0].ids, ["a1", "a2", "a3"]);
});

test("selection drops old, this-week, already featured, pulled, non-notable and screened-out listings", () => {
  const events = [
    { id: "keep", date: "2027-02-10", status: "onsale" },
    { id: "cancelled", date: "2027-02-11", status: "cancelled" },
    { id: "edge", date: "2027-03-20", status: "onsale" },
  ];
  const { tiles } = selectAnnounced({
    announcements: [
      ann("keep", "Keeper One", "2027-02-10"),
      ann("old", "Seen Long Ago", "2027-02-12", { first_seen: "2026-12-01T00:00:00.000Z" }),
      ann("thisweek", "This Week Act", "2027-01-02"),
      ann("featured", "Already Shown", "2027-02-13"),
      ann("cancelled", "Cancelled Act", "2027-02-11"),
      ann("gone", "Pulled Act", "2027-02-14"),
      ann("quiet", "Not Notable", "2027-02-15", { notable: false }),
      ann("showcase", "Caliente Comedy", "2027-02-16"),
      ann("beyond", "Beyond The Horizon", "2027-04-30"),
    ],
    events,
    sinceIso: "2026-12-21T00:00:00.000Z",
    afterDate: "2027-01-03",
    excludeIds: ["featured"],
    decisions: { showcase: { qualifies: false, performer_name: null } },
  });
  // "beyond" is dated after everything events.json knows about, so its
  // absence from events.json says nothing and it stays.
  assert.deepEqual(tiles.map((t) => t.name).sort(), ["Beyond The Horizon", "Keeper One"]);
});

test("screened names lead, then big rooms; the screen's spelling wins; at most six tiles", () => {
  const announcements = [];
  for (let i = 1; i <= 8; i++) announcements.push(ann(`h${i}`, `Headliner ${i}`, `2027-03-${10 + i}`));
  announcements.push(ann("big", "ARENA ACT LIVE", "2027-03-30", { tier: "big_room", venue: "Toyota Center - TX" }));
  const { tiles, extras } = selectAnnounced({
    announcements,
    sinceIso: "2026-12-21T00:00:00.000Z",
    afterDate: "2027-01-03",
    decisions: { h8: { qualifies: true, performer_name: "Headliner Eight" } },
  });
  assert.equal(tiles.length, 6);
  assert.equal(tiles[0].name, "Headliner Eight");
  assert.equal(tiles[1].name, "ARENA ACT LIVE");
  assert.equal(tiles[1].venue, "Toyota Center");
  assert.equal(extras.length, 3);
});

test("a generic box-office image is skipped for a real one later in the run", () => {
  const { tiles } = selectAnnounced({
    announcements: [
      ann("g1", "Some Comic", "2027-03-25", { image_url: "https://x.example/logo.svg" }),
      ann("g2", "Some Comic", "2027-03-26", { image_url: "https://x.example/photo.jpg" }),
    ],
    sinceIso: "2026-12-21T00:00:00.000Z",
    afterDate: "2027-01-03",
  });
  assert.equal(tiles[0].image, "https://x.example/photo.jpg");
});

test("the swipe line goes above the hashtags, and the copy has no em dash", () => {
  const tiles = [{ name: "Giggly Squad", label: "Mar 26" }, { name: "Ben Bankas", label: "Mar 25 to 27" }];
  const line = captionLine(tiles);
  assert.equal(line, "Swipe for who was just announced: Giggly Squad (Mar 26), Ben Bankas (Mar 25 to 27).");
  const out = addCaptionLine("Intro paragraph.\n\nSecond paragraph.\n\n#HoustonComedy #StandUp\n\n@someone", line);
  assert.deepEqual(out.split("\n\n"), ["Intro paragraph.", "Second paragraph.", line, "#HoustonComedy #StandUp", "@someone"]);
  assert.equal(addCaptionLine("No tags here.", line), "No tags here.\n\n" + line);
  assert.equal(addCaptionLine("Unchanged.", ""), "Unchanged.");
  assert.equal(captionLine([]), "");
  const html = slideHTML(
    [{ name: "A & B <script>", label: "Mar 26", venue: "Hobby Center", image: "" }],
    [{ name: "Extra One" }]
  );
  assert.ok(html.includes("A &amp; B &lt;script&gt;"));
  assert.ok(html.includes("Also announced: Extra One"));
  assert.ok(!html.includes("\u2014") && !line.includes("\u2014"));
});

test("the window starts at the previous roundup and never reaches back more than ten days", () => {
  const now = Date.parse("2026-12-28T22:00:00.000Z");
  const state = {
    last_posted_week: "2026-12-21",
    last_results: { postedAt: "2026-12-21T22:35:58.917Z" },
    cleanup_queue: [{ week: "2026-12-14", postedAt: "2026-12-15T12:02:50.032Z" }],
  };
  assert.equal(sinceInstant(state, "2026-12-28", now), "2026-12-21T22:35:58.917Z");
  // Re-run after this week's roundup already posted: still the PREVIOUS one.
  const rerun = { last_posted_week: "2026-12-28", last_results: { postedAt: "2026-12-28T16:00:00.000Z" }, cleanup_queue: [{ week: "2026-12-21", postedAt: "2026-12-21T22:35:58.917Z" }, { week: "2026-12-28", postedAt: "2026-12-28T16:00:00.000Z" }] };
  assert.equal(sinceInstant(rerun, "2026-12-28", now), "2026-12-21T22:35:58.917Z");
  assert.equal(sinceInstant({ last_posted_week: "2026-11-30", last_results: { postedAt: "2026-11-30T16:00:00.000Z" } }, "2026-12-28", now), "2026-12-18T22:00:00.000Z");
  assert.equal(sinceInstant({}, "2026-12-28", now), "2026-12-21T22:00:00.000Z");
});

test("history from the daily job seeds the screen, and a same-week re-run rebuilds the same slide", () => {
  const d = decisionsFromHistory({
    posted: [{ id: "p1", performer_name: "Nate Jackson" }],
    skipped: [{ id: "s1", reason: "a branded showcase" }, { id: "s2", reason: "recent repost" }],
  });
  assert.deepEqual(d.p1, { qualifies: true, performer_name: "Nate Jackson" });
  assert.equal(d.s1.qualifies, false);
  assert.equal(d.s2, undefined);
  const prev = { week_monday: "2026-12-21", featured_before: ["a"], featured_ids: ["b"] };
  assert.deepEqual(rollFeatured(prev, "2026-12-28"), ["a", "b"]);
  assert.deepEqual(rollFeatured(prev, "2026-12-21"), ["a"]);
  assert.deepEqual(rollFeatured({}, "2026-12-28"), []);
});
