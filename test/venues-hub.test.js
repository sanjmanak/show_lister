"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { buildVenuesHub } = require("../scripts/manage-wp-pages");

const venues = require("../config/venues.json").venues.filter((v) => v.page && v.page.enabled !== false);
const hub = buildVenuesHub(venues);
const hubConfig = require("../config/venues-hub.json");

test("the clubs guide builds as one Custom HTML block with both slots filled", () => {
  assert.ok(hub, "config/venues-hub.json should exist");
  assert.match(hub.content, /^<!-- wp:html -->\n/);
  assert.match(hub.content, /\n<!-- \/wp:html -->$/);
  assert.ok(!hub.content.includes("<!--MAP-->") && !hub.content.includes("<!--FAQ-->"), "slots are filled");
  assert.ok(hub.content.includes("<svg") && hub.content.includes('class="ch-venue-faq"'));
  assert.ok(!/\n\s*\n/.test(hub.content), "no blank lines inside the block");
});

test("the guide links to every venue page (the hub is the only parent link they get)", () => {
  for (const v of venues) {
    assert.ok(hub.content.includes(`href="/venues/${v.slug}/"`), `missing link to /venues/${v.slug}/`);
  }
});

test("every map pin and key entry points at a section that exists", () => {
  const anchors = [...hub.content.matchAll(/href="#([a-z0-9-]+)"/g)].map((m) => m[1]);
  assert.ok(anchors.length >= 14, "pins plus key entries");
  for (const id of new Set(anchors)) {
    assert.ok(hub.content.includes(`id="${id}"`), `no section with id="${id}"`);
  }
});

test("the map, the key, the table and the sections agree on the number of clubs", () => {
  const pins = (hub.content.match(/class="chm-pin"/g) || []).length;
  const key = (hub.content.match(/<ol class="chg-key">([\s\S]*?)<\/ol>/)[1].match(/<li>/g) || []).length;
  const rows = (hub.content.match(/<tbody>([\s\S]*?)<\/tbody>/)[1].match(/<tr>/g) || []).length;
  const sections = (hub.content.match(/<h2 class="chg-club" id=/g) || []).length;
  const schemaItems = hub.schemaGraph["@graph"].find((n) => n["@type"] === "ItemList").itemListElement.length;
  assert.deepStrictEqual([key, rows, sections, schemaItems], [pins, pins, pins, pins]);
});

test("reader-facing copy has no em dashes and the meta fields fit", () => {
  const body = fs.readFileSync(path.join(__dirname, "..", "config", hubConfig.body_file), "utf8");
  assert.ok(!/[\u2014\u2013]/.test(body), "body copy");
  assert.ok(!/[\u2014\u2013]/.test(JSON.stringify(hubConfig.faq) + hubConfig.title + hubConfig.h1 + hubConfig.meta_title + hubConfig.meta_description), "config copy");
  assert.ok(hubConfig.meta_title.length <= 60, `meta title is ${hubConfig.meta_title.length} chars`);
  assert.ok(hubConfig.meta_description.length <= 155, `meta description is ${hubConfig.meta_description.length} chars`);
});

test("FAQ markup carries the same questions as the page", () => {
  const faq = hub.schemaGraph["@graph"].find((n) => n["@type"] === "FAQPage");
  assert.strictEqual(faq.mainEntity.length, hubConfig.faq.items.length);
  for (const item of hubConfig.faq.items) {
    assert.ok(hub.content.includes(`<h3>${item.q}</h3>`), item.q);
    assert.ok(faq.mainEntity.some((q) => q.name === item.q && !/<[^>]+>/.test(q.acceptedAnswer.text)));
  }
});
