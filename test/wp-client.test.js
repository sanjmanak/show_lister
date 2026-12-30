"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { describeRequestError, isRetryableWpError, CONNECT_ATTEMPT_TIMEOUT_MS } = require("../scripts/lib/wp");

// What Node hands back when every address for the host fails to connect:
// an AggregateError whose own message is blank.
function allAddressesFailed(code, inner) {
  const err = new AggregateError(inner.map((m) => new Error(m)), "");
  err.code = code;
  return err;
}

test("a connection that fails on every address gets a readable message", () => {
  const raw = allAddressesFailed("ETIMEDOUT", [
    "connect ETIMEDOUT 145.79.221.77:443",
    "connect ENETUNREACH 2a02:4780::1:443",
  ]);
  assert.strictEqual(raw.message, "");
  const err = describeRequestError(raw, "WP GET /wp-json/wp/v2/users/me");
  assert.match(err.message, /WP GET \/wp-json\/wp\/v2\/users\/me could not connect/);
  assert.match(err.message, /ETIMEDOUT/);
  assert.match(err.message, /145\.79\.221\.77:443/);
  assert.match(err.message, /ENETUNREACH/);
  assert.strictEqual(err.code, "ETIMEDOUT");
});

test("an error that already has a message is passed through untouched", () => {
  const raw = new Error("WP GET /x timed out after 30000ms");
  assert.strictEqual(describeRequestError(raw, "WP GET /x"), raw);
});

test("a failed connection counts as worth retrying", () => {
  for (const code of ["ETIMEDOUT", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH"]) {
    const err = describeRequestError(allAddressesFailed(code, [`connect ${code} 1.2.3.4:443`]), "WP GET /x");
    assert.strictEqual(isRetryableWpError(err), true, code);
  }
});

test("each address gets seconds, not Node's quarter second, to connect", () => {
  assert.ok(CONNECT_ATTEMPT_TIMEOUT_MS >= 2000);
});
