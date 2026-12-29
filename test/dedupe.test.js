// Run with: npm test
// Guards the bug found 2026-12-28: two performances of the same show on the
// same night (7 PM and 9 PM) hashed to one id, so only one was published.
const test = require("node:test");
const assert = require("node:assert");
const {
  makeId,
  addNewTmListings,
  deduplicateEvents,
  fuzzyDeduplicateEvents,
} = require("../scripts/fetch-events.js");

function ev(over) {
  const base = {
    name: "Ray Lau",
    venue: "The Riot Comedy Club",
    date: "2027-02-26",
    time: "7:00 PM",
    price_min: null,
    price_max: null,
    image_url: "https://example.com/a.jpg",
    ticket_url: "https://www.theriothtx.com/events/ray-lau-early",
    source: "standuptix",
    description: "",
  };
  const e = { ...base, ...over };
  e.id = makeId(e.name, e.date, e.venue);
  return e;
}
const run = (list) => fuzzyDeduplicateEvents(deduplicateEvents(list));

test("early and late show of the same act both survive", () => {
  const early = ev({});
  const late = ev({ time: "9:00 PM", ticket_url: "https://www.theriothtx.com/events/ray-lau-late" });
  const out = run([late, early]);
  assert.strictEqual(out.length, 2);
  const urls = out.map((e) => e.ticket_url).sort();
  assert.deepStrictEqual(urls, [
    "https://www.theriothtx.com/events/ray-lau-early",
    "https://www.theriothtx.com/events/ray-lau-late",
  ]);
});

test("the earliest performance keeps the original id; later ones get a new stable id", () => {
  const legacy = makeId("Ray Lau", "2027-02-26", "The Riot Comedy Club");
  const a = run([ev({ time: "9:00 PM" }), ev({})]);
  const b = run([ev({}), ev({ time: "9:00 PM" })]);
  const byTime = (list) => Object.fromEntries(list.map((e) => [e.time, e]));
  assert.strictEqual(byTime(a)["7:00 PM"].id, legacy);
  assert.notStrictEqual(byTime(a)["9:00 PM"].id, legacy);
  // Input order must not change which id a performance gets.
  assert.strictEqual(byTime(a)["9:00 PM"].id, byTime(b)["9:00 PM"].id);
  // Later performances point back at the first so "new show" detectors can skip them.
  assert.strictEqual(byTime(a)["9:00 PM"].series_id, legacy);
  assert.strictEqual(byTime(a)["7:00 PM"].series_id, undefined);
});

test("three shows in one night all survive with distinct ids", () => {
  const out = run([ev({ time: "5:00 PM" }), ev({ time: "7:30 PM" }), ev({ time: "10:00 PM" })]);
  assert.strictEqual(out.length, 3);
  assert.strictEqual(new Set(out.map((e) => e.id)).size, 3);
});

test("same performance from two vendors still merges (showtime vs doors)", () => {
  const tm = ev({ source: "ticketmaster", time: "7:30 PM", ticket_url: "https://www.ticketmaster.com/x", price_min: 25, price_max: 25 });
  const eb = ev({ source: "eventbrite", time: "7:00 PM", ticket_url: "https://www.eventbrite.com/e/x" });
  const out = run([tm, eb]);
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].price_min, 25);
});

test("a listing with no time merges instead of creating a phantom show", () => {
  const out = run([ev({}), ev({ time: null, source: "eventbrite", ticket_url: "https://www.eventbrite.com/e/y" })]);
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].time, "7:00 PM");
});

test("two vendors each listing both shows gives two events, not four or one", () => {
  const out = run([
    ev({ source: "ticketmaster", time: "7:00 PM", ticket_url: "https://www.ticketmaster.com/e1" }),
    ev({ source: "ticketmaster", time: "9:30 PM", ticket_url: "https://www.ticketmaster.com/e2" }),
    ev({ source: "eventbrite", time: "6:30 PM", ticket_url: "https://www.eventbrite.com/e/1" }),
    ev({ source: "eventbrite", time: "9:00 PM", ticket_url: "https://www.eventbrite.com/e/2" }),
  ]);
  assert.strictEqual(out.length, 2);
});

test("venue lookup keeps a late show the geo search missed", () => {
  const tm = (over) => ev({ name: "Tony Roberts", venue: "Houston Improv", date: "2027-01-01", source: "ticketmaster", ...over });
  const early = tm({ time: "7:30 PM", _tmId: "A1", ticket_url: "https://www.ticketmaster.com/e/A1" });
  const late = tm({ time: "9:45 PM", _tmId: "B2", ticket_url: "https://www.ticketmaster.com/e/B2" });
  assert.strictEqual(early.id, late.id, "the two shows share a name+date+venue id");

  // Geo search returned only the early show; the venue lookup returns both.
  const events = [early];
  const added = addNewTmListings(events, [{ ...early }, late]);
  assert.strictEqual(added, 1);
  assert.deepStrictEqual(events.map((e) => e.time), ["7:30 PM", "9:45 PM"]);

  // Both survive the later dedup as separate performances.
  const out = run(events);
  assert.deepStrictEqual(out.map((e) => e.time).sort(), ["7:30 PM", "9:45 PM"]);
  assert.strictEqual(new Set(out.map((e) => e.id)).size, 2);
});

test("venue lookup does not double a listing both searches returned", () => {
  const a = ev({ source: "ticketmaster", _tmId: "A1" });
  const events = [a];
  assert.strictEqual(addNewTmListings(events, [{ ...a }]), 0);
  assert.strictEqual(events.length, 1);
  // Without a Ticketmaster id, fall back to the ticket link, then id + time.
  const b = ev({ source: "ticketmaster", time: "9:00 PM", ticket_url: null });
  assert.strictEqual(addNewTmListings(events, [b, { ...b }]), 1);
});
