"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { venueFaqHTML, venueFaqSchema, insertFaqBlock, mergeFaqSchema } = require("../scripts/manage-wp-pages");

const faq = {
  heading: "Test Club: questions people actually ask",
  items: [
    { q: "Where is Test Club & Bar?", a_html: 'On Main St. See the <a href="/houston-comedy-club-parking-guide/">parking guide</a>.' },
    { q: "Is there a drink minimum?", a_html: "No." },
  ],
};
const block = venueFaqHTML(faq);

test("the section is one H2 and an H3 + paragraph per question", () => {
  assert.ok(block.startsWith('<h2 class="ch-venue-faq">Test Club: questions people actually ask</h2>'));
  assert.equal((block.match(/<h3>/g) || []).length, 2);
  assert.ok(block.includes("<h3>Where is Test Club &amp; Bar?</h3>"));
  assert.equal(venueFaqHTML({ items: [] }), "");
  assert.equal(venueFaqHTML(undefined), "");
});

test("schema answers are plain text", () => {
  const node = venueFaqSchema(faq);
  assert.equal(node["@type"], "FAQPage");
  assert.equal(node.mainEntity[0].acceptedAnswer.text, "On Main St. See the parking guide.");
});

test("classic page: inserted above the Upcoming shows heading, nothing else changed", () => {
  const raw = '<p>Intro.</p>\n<h2>Know before you go</h2>\n<ul><li>x</li></ul>\n\n<h2>Upcoming shows at Test Club</h2>\n\n[comedy_houston venue="Test Club"]\n\n<p>links</p>';
  const out = insertFaqBlock(raw, block);
  assert.equal(out.where, "above the Upcoming shows heading");
  assert.equal(out.content.replace(block + "\n\n", ""), raw);
  assert.ok(out.content.indexOf("ch-venue-faq") < out.content.indexOf("Upcoming shows at"));
  assert.ok(out.content.indexOf("ch-venue-faq") > out.content.indexOf("Know before you go"));
});

test("block-editor page: goes in as a Custom HTML block above the heading block", () => {
  const raw = '<!-- wp:paragraph -->\n<p>Intro.</p>\n<!-- /wp:paragraph -->\n\n<!-- wp:heading -->\n<h2 class="wp-block-heading">Upcoming shows at Test Club</h2>\n<!-- /wp:heading -->\n\n<!-- wp:shortcode -->\n[comedy_houston venue="Test Club"]\n<!-- /wp:shortcode -->';
  const out = insertFaqBlock(raw, block);
  const piece = `<!-- wp:html -->\n${block}\n<!-- /wp:html -->`;
  assert.equal(out.content.replace(piece + "\n\n", ""), raw);
  assert.ok(out.content.indexOf("<!-- /wp:html -->") < out.content.indexOf("<!-- wp:heading -->"));
});

test("no heading: goes above the shortcode; no shortcode: goes at the end", () => {
  assert.equal(insertFaqBlock('<p>Intro.</p>\n[comedy_houston venue="X"]', block).where, "above the show list");
  const end = insertFaqBlock("<p>Only copy.</p>", block);
  assert.equal(end.where, "at the end of the page");
  assert.ok(end.content.startsWith("<p>Only copy.</p>"));
});

test("a page that already has questions is never touched", () => {
  assert.equal(insertFaqBlock(`<p>a</p>${block}<h2>Upcoming shows at X</h2>`, block), null);
  assert.equal(insertFaqBlock("<h2>The Den Comedy Club: questions people actually ask</h2><h3>q</h3>", block), null);
  assert.equal(insertFaqBlock("<h2>Punch Line Houston FAQ</h2>", block), null);
  assert.equal(insertFaqBlock('<h2 class="wp-block-heading">Frequently asked questions</h2>', block), null);
});

test("schema merge keeps the venue node and never doubles a FAQPage", () => {
  const venue = JSON.stringify({ "@context": "https://schema.org", "@type": "ComedyClub", name: "Test Club" });
  const node = venueFaqSchema(faq);
  const merged = JSON.parse(mergeFaqSchema(venue, node));
  assert.deepEqual(merged["@graph"].map((n) => n["@type"]), ["ComedyClub", "FAQPage"]);
  assert.equal(merged["@graph"][0]["@context"], undefined);
  assert.equal(JSON.parse(mergeFaqSchema("", node))["@type"], "FAQPage");
  assert.equal(mergeFaqSchema(JSON.stringify(merged), node), null);
  assert.equal(mergeFaqSchema("{not json", node), null);
  const graph = JSON.stringify({ "@context": "https://schema.org", "@graph": [{ "@type": "ComedyClub" }, { "@type": "BreadcrumbList" }] });
  assert.equal(JSON.parse(mergeFaqSchema(graph, node))["@graph"].length, 3);
});

test("the stored venue questions are well formed and free of em dashes", () => {
  const venues = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "config", "venues.json"), "utf8")).venues;
  const withFaq = venues.filter((v) => v.page && v.page.faq);
  assert.ok(withFaq.length >= 4);
  for (const v of withFaq) {
    assert.ok(v.page.faq.heading && v.page.faq.items.length >= 5, v.slug);
    for (const i of v.page.faq.items) {
      assert.ok(i.q.endsWith("?"), `${v.slug}: ${i.q}`);
      assert.ok(!/\u2014/.test(i.q + i.a_html), `${v.slug}: em dash in "${i.q}"`);
      for (const href of i.a_html.match(/href="[^"]*"/g) || []) assert.ok(/^href="\/[a-z0-9\-\/]*\/"$/.test(href), `${v.slug}: ${href}`);
      assert.equal((i.a_html.match(/<a /g) || []).length, (i.a_html.match(/<\/a>/g) || []).length);
    }
  }
});

test("questions already on a page are read from either markup shape", () => {
  const { faqFromRendered } = require("../scripts/manage-wp-pages");
  const bold = '<h2>Punch Line Houston FAQ</h2>\n<p><strong>What nights are shows?</strong><br />\nTuesday through Sunday most weeks. Every date is below.</p>\n<p><strong>What is the drink minimum?</strong><br />\nTwo beverages per guest, and the club&#8217;s mocktails count.</p>\n<h2>Upcoming shows at Punch Line Houston</h2><p><strong>Not a question?</strong><br>Outside the section, must be ignored.</p>';
  const a = faqFromRendered(bold);
  assert.deepEqual(a.map((i) => i.q), ["What nights are shows?", "What is the drink minimum?"]);
  assert.equal(a[1].a, "Two beverages per guest, and the club\u2019s mocktails count.");
  const h3 = '<h2 class="x">The Den Comedy Club: questions people actually ask</h2><h3>Where is it?</h3><p>Upstairs at <a href="/x/">Wolfsmiths</a> on Main Street.</p><p>Second paragraph here.</p><h3>Bold only</h3><p>No question mark so it is dropped entirely.</p>';
  const b = faqFromRendered(h3);
  assert.equal(b.length, 1);
  assert.equal(b[0].a, "Upstairs at Wolfsmiths on Main Street. Second paragraph here.");
  assert.deepEqual(faqFromRendered("<h2>Know before you go</h2><p><strong>Where?</strong><br>Somewhere downtown, near the park.</p>"), []);
});
