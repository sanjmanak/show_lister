"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { buildSchemaGraph, canonicalSiteUrl, seoFields } = require("../scripts/lib/comedian-page");
const { canonicalSiteUrl: blogCanonical } = require("../scripts/generate-blog-post");

const ROOT = path.join(__dirname, "..");

test("canonicalSiteUrl strips www on comedyhouston.com", () => {
  assert.strictEqual(canonicalSiteUrl("https://www.comedyhouston.com/"), "https://comedyhouston.com/");
  assert.strictEqual(canonicalSiteUrl("https://comedyhouston.com"), "https://comedyhouston.com");
  assert.strictEqual(blogCanonical("https://www.comedyhouston.com/this-weekend/"), "https://comedyhouston.com/this-weekend/");
});

test("comedian schema uses the bare domain and typed breadcrumbs", () => {
  const prev = process.env.WP_SITE_URL;
  process.env.WP_SITE_URL = "https://www.comedyhouston.com";
  // SITE_URL is captured at require time, so build with an explicit page URL.
  const graph = buildSchemaGraph(
    { name: "Nikki Glaser", slug: "nikki-glaser", match: ["nikki glaser"] },
    { pageUrl: "https://www.comedyhouston.com/comedians/nikki-glaser/" }
  );
  if (prev === undefined) delete process.env.WP_SITE_URL;
  else process.env.WP_SITE_URL = prev;

  const page = graph["@graph"].find((n) => n["@type"] === "ProfilePage");
  const crumbs = graph["@graph"].find((n) => n["@type"] === "BreadcrumbList");
  assert.ok(page);
  assert.strictEqual(page.url, "https://comedyhouston.com/comedians/nikki-glaser/");
  assert.strictEqual(page["@id"], "https://comedyhouston.com/comedians/nikki-glaser/#profilepage");
  assert.strictEqual(page.isPartOf.url, "https://comedyhouston.com/");
  assert.ok(crumbs);
  for (const item of crumbs.itemListElement) {
    assert.strictEqual(item.item["@type"], "WebPage");
    assert.match(item.item["@id"], /^https:\/\/comedyhouston\.com\//);
    assert.doesNotMatch(item.item["@id"], /www\.comedyhouston\.com/);
  }
});

test("landing-pages.json has the approved /free/ and homepage copy", () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, "config", "landing-pages.json"), "utf8"));
  const free = cfg.pages.find((p) => p.slug === "free");
  assert.ok(free);
  assert.strictEqual(
    free.meta_description,
    "Free comedy shows in Houston tonight and this week: free showcases, bar shows and open mics with no cover, with times, venues and sign-up details. Updated twice daily."
  );
  assert.strictEqual(cfg.homepage.page_id, 7);
  assert.strictEqual(
    cfg.homepage.meta_title,
    "Comedy Shows in Houston: Every Show, Every Venue | Comedy Houston"
  );
  assert.strictEqual(
    cfg.homepage.meta_description,
    "Every comedy show in Houston tonight, this weekend and this month: headliners, free shows and open mics at the Improv, Punch Line, The Riot and Secret Group. Updated daily."
  );
});

test("Den venue title is the approved Search Console string", () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, "config", "venues.json"), "utf8"));
  const den = cfg.venues.find((v) => v.slug === "the-den-comedy-club");
  assert.ok(den);
  assert.strictEqual(den.page.meta_title, "The Den Comedy Club Houston: Show Schedule, Tickets & Parking");
});

test("comedian SEO fields still exist", () => {
  const seo = seoFields({ name: "Godfrey", slug: "godfrey", match: ["godfrey"] });
  assert.match(seo.ch_meta_title, /Godfrey in Houston/);
});
