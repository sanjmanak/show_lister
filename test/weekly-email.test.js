const test = require("node:test");
const assert = require("node:assert");
const { compose, cleanTitle, weekendWindow, trackedTicketUrl } = require("../scripts/build-weekly-email.js");

function show(over) {
  return {
    name: "Somebody", venue: "Houston Improv", date: "2027-01-07", time: "7:00 PM",
    price_min: null, status: "on_sale", is_open_mic: false, headliner: true,
    venue_tier: "headliner_room", ticket_url: "https://www.ticketweb.com/event/x", image_url: "x", ...over,
  };
}
const index = [{ slug: "ali-siddiq", name: "Ali Siddiq", match: ["ali siddiq"], wpLink: "https://comedyhouston.com/comedians/ali-siddiq/" }];
const events = [
  show({ name: "Ali Siddiq", venue: "Smart Financial Centre", venue_tier: "big_room", ticket_url: "https://www.ticketmaster.com/a" }),
  show({ name: "Comedian Caleb Synan (Conan, Comedy Central) Headlines The Riot Houston", venue: "The Riot Comedy Club", date: "2027-01-08", ticket_url: "https://www.theriothtx.com/events/caleb" }),
  show({ name: "Comedian Caleb Synan (Conan, Comedy Central) Headlines The Riot Houston", venue: "The Riot Comedy Club", date: "2027-01-08", time: "9:00 PM", ticket_url: "https://www.theriothtx.com/events/caleb-1" }),
  show({ name: "Tony Roberts", date: "2027-01-09" }),
  show({ name: "Brooks Wheelan \u2014 Live", venue: "Punch Line Houston", date: "2027-01-10" }),
  show({ name: "Thursday Showcase", venue: "The Riot Comedy Club", headliner: false, venue_tier: null, price_min: 10, ticket_url: "https://www.theriothtx.com/events/showcase" }),
  show({ name: "Open Mic Night", is_open_mic: true, headliner: false }),
  show({ name: "Cancelled Guy", status: "cancelled" }),
  show({ name: "Next Week Person", date: "2027-01-14" }),
  show({ name: "Unknown Price Bar Show", headliner: false, venue_tier: null, venue: "Some Bar", date: "2027-01-09" }),
];
const run = (steer = {}) => compose(new Date(), { issue: "2027-01-07", events, indexComedians: index, steer });

test("window runs from the issue day through Sunday", () => {
  assert.deepStrictEqual(weekendWindow("2027-01-07"), { start: "2027-01-07", end: "2027-01-10" });
  assert.deepStrictEqual(weekendWindow("2027-01-10"), { start: "2027-01-10", end: "2027-01-10" });
});

test("picks five acts, never an open mic, a cancelled show or next week", () => {
  const out = run();
  assert.strictEqual(out.picks.length, 5);
  const names = out.picks.map((p) => p.name).join("|");
  assert.ok(!/Open Mic|Cancelled|Next Week/.test(names), names);
  assert.ok(/Ali Siddiq/.test(names));
});

test("two shows on one night are one act with both times", () => {
  const caleb = run().picks.find((p) => /Caleb Synan/.test(p.name));
  assert.strictEqual(caleb.shows.length, 2);
  assert.strictEqual(caleb.name, "Caleb Synan");
  assert.strictEqual(caleb.credits, "Conan, Comedy Central");
});

test("only a confirmed price is ever called cheap", () => {
  const out = run();
  const labelled = out.picks.filter((p) => p.label);
  assert.strictEqual(labelled.length, 1);
  assert.strictEqual(labelled[0].name, "Thursday Showcase");
  assert.ok(!out.picks.some((p) => p.name === "Unknown Price Bar Show" && p.label));
});

test("copy has no em or en dashes and no unfilled placeholders", () => {
  const out = run({ issue: "2027-01-07", note: "Go see Tony \u2014 trust me." });
  assert.ok(!/[\u2014\u2013]/.test(out.html + out.text + out.subject));
  assert.ok(!(out.html + out.text).includes("{{"));
  assert.ok(out.html.includes("reply with the word stop") && out.text.includes("reply with the word stop"));
  assert.ok(out.html.includes("Go see Tony, trust me."));
});

test("a note from another week is ignored; skip and pin steer the list", () => {
  assert.ok(!run({ issue: "2026-12-31", note: "old note" }).html.includes("old note"));
  const out = run({ issue: "2027-01-07", skip: ["tony roberts"], pin: ["brooks wheelan"] });
  assert.ok(!out.picks.some((p) => p.name === "Tony Roberts"));
  assert.strictEqual(out.picks.find((p) => /Brooks/.test(p.name)).label, "Our pick");
});

test("ticket links go through the site's click counter and decode back", () => {
  const url = "https://www.theriothtx.com/events/a?b=c+d";
  const tracked = trackedTicketUrl(url);
  const payload = new URL(tracked).searchParams.get("ch_go").replace(/-/g, "+").replace(/_/g, "/");
  assert.strictEqual(Buffer.from(payload, "base64").toString("utf8"), url);
});

test("cleanTitle strips listing noise", () => {
  assert.strictEqual(cleanTitle("ISMO: Live!").name, "ISMO");
  assert.strictEqual(cleanTitle("Comedian Steve Byrne (The Late Show &amp; Jimmy Kimmel) Live in Conroe").name, "Steve Byrne");
});
