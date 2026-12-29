"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { listMonthPages } = require("../scripts/sync-month-pages");

const page = (i, slug) => ({ id: i, slug: slug || `page-${i}`, link: "", status: "publish" });

function fakeSite(total, monthSlugs = {}) {
  const all = Array.from({ length: total }, (_, i) => page(i + 1, monthSlugs[i + 1]));
  const calls = [];
  const request = async (method, urlPath) => {
    const n = Number(/[?&]page=(\d+)/.exec(urlPath)[1]);
    calls.push(n);
    const slice = all.slice((n - 1) * 100, n * 100);
    if (n > 1 && slice.length === 0) {
      // What WordPress really does when you ask for a page past the last one.
      const err = new Error("WordPress API 400 GET " + urlPath);
      err.statusCode = 400;
      err.body = JSON.stringify({ code: "rest_post_invalid_page_number", data: { status: 400 } });
      throw err;
    }
    return slice;
  };
  return { request, calls };
}

test("listMonthPages: a site with exactly 100 pages does not fail on the empty page 2", async () => {
  const site = fakeSite(100, { 7: "comedy-shows-houston-january-2027", 100: "comedy-shows-houston-february-2027" });
  const found = await listMonthPages(site.request);
  assert.deepStrictEqual(found.map((p) => p.slug), [
    "comedy-shows-houston-january-2027",
    "comedy-shows-houston-february-2027",
  ]);
});

test("listMonthPages: reads a second page when there are more than 100", async () => {
  const site = fakeSite(130, { 3: "comedy-shows-houston-january-2027", 120: "comedy-shows-houston-march-2027" });
  const found = await listMonthPages(site.request);
  assert.deepStrictEqual(found.map((p) => p.id), [3, 120]);
  assert.deepStrictEqual(site.calls, [1, 2]);
});

test("listMonthPages: any other WordPress error still fails the run", async () => {
  const request = async () => {
    const err = new Error("WordPress API 400 GET /wp-json/wp/v2/pages");
    err.statusCode = 400;
    err.body = JSON.stringify({ code: "rest_invalid_param" });
    throw err;
  };
  await assert.rejects(() => listMonthPages(request), /WordPress API 400/);
});
