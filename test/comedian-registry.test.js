"use strict";
const test = require("node:test");
const assert = require("node:assert");
const registry = require("../scripts/lib/comedian-registry");

const events = [
  { name: "Mo Amer: Live in Houston", date: "2027-11-02" },
  { name: "Promo America Showcase", date: "2027-11-03" },
  { name: "Kill Tony", date: "2027-11-04" },
  { name: "Mo Amer early show", date: "2027-01-01" },
];

test("listedShows finds a comedian's upcoming listing by name", () => {
  const found = registry.listedShows({ name: "Mo Amer", match: ["mo amer"] }, events, "2027-10-01");
  assert.deepStrictEqual(found.map((e) => e.date), ["2027-11-02"]);
});

test("listedShows ignores past dates and partial-word matches", () => {
  assert.strictEqual(registry.listedShows({ name: "Mo Amer", match: ["mo amer"] }, events, "2027-11-03").length, 0);
});

test("listedShows uses extra match terms and falls back to the name", () => {
  const tony = { name: "Tony Hinchcliffe", match: ["tony hinchcliffe", "kill tony"] };
  assert.strictEqual(registry.listedShows(tony, events, "2027-10-01").length, 1);
  assert.strictEqual(registry.listedShows({ name: "Mo Amer" }, events, "2027-10-01").length, 1);
  assert.strictEqual(registry.listedShows({ name: "Mo Amer" }, null, "2027-10-01").length, 0);
});
