// A fake credential must never appear in anything we print or save.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const FAKE = "FAKEKEY1234567890abcdef";

test("redactUrl strips keys and tokens from query strings", () => {
  const { redactUrl } = require("../scripts/fetch-events.js");
  const out = redactUrl(
    `https://app.ticketmaster.com/discovery/v2/events/abc.json?apikey=${FAKE}&size=200&token=${FAKE}`
  );
  assert.ok(!out.includes(FAKE));
  assert.ok(out.includes("size=200"));
  assert.ok(out.includes("events/abc.json"));
});

test("Meta request params are fully redacted, including input_token", () => {
  const { redactParams, redactBody } = require("../scripts/lib/meta-api.js");
  const printed = JSON.stringify(
    redactParams({ input_token: FAKE, access_token: FAKE, fields: "id,username" })
  );
  assert.ok(!printed.includes(FAKE));
  assert.ok(!printed.includes(FAKE.slice(0, 10)));
  assert.ok(printed.includes("id,username"));
  const body = redactBody(JSON.stringify({ data: [{ access_token: FAKE, name: "Page" }] }));
  assert.ok(!body.includes(FAKE));
  assert.ok(body.includes("Page"));
});

test("committed data files carry no credential-bearing URLs", () => {
  const root = path.join(__dirname, "..");
  const files = ["events.json", "config/price-cache.json", "config/standuptix-cache.json"];
  for (const f of files) {
    const p = path.join(root, f);
    if (!fs.existsSync(p)) continue;
    const text = fs.readFileSync(p, "utf8");
    assert.ok(!/[?&](apikey|access_token|input_token)=(?!REDACTED)/i.test(text), `${f} contains a credential parameter`);
  }
});

test("no script prints part of a token, key or password", () => {
  const dir = path.join(__dirname, "..", "scripts");
  const files = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".js")) files.push(p);
    }
  })(dir);
  const partial = /(TOKEN|API_KEY|PASSWORD|SECRET)\w*\s*\.\s*(slice|substring|substr)\s*\(/;
  for (const f of files) {
    const hits = fs.readFileSync(f, "utf8").split("\n").filter((l) => partial.test(l));
    assert.deepEqual(hits, [], `${path.relative(dir, f)} prints part of a credential`);
  }
});
