#!/usr/bin/env node

/**
 * Comedy Houston — Event Fetcher
 * Pulls comedy events from the Ticketmaster and Eventbrite APIs plus
 * StandupTix venue sites (sitemap + JSON-LD harvest — see config/
 * standuptix-venues.json), normalizes them into a single schema,
 * deduplicates, and writes events.json (the WordPress plugin reads it from
 * raw.githubusercontent.com). The static index.html mirror was retired in
 * Sept 2026: nothing read it and it added 866KB of churn to every commit.
 */

const https = require("https");
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const zlib = require("zlib");

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const TM_API_KEY = process.env.TICKETMASTER_API_KEY || "";
const EB_TOKEN = process.env.EVENTBRITE_TOKEN || "";

const HOUSTON_LAT = "29.7604";
const HOUSTON_LON = "-95.3698";
const SEARCH_RADIUS = "100";
const SEARCH_UNIT = "miles";
const MAX_DAYS_AHEAD = 90;
const TM_BASE = "https://app.ticketmaster.com/discovery/v2/events.json";

const EB_BASE = "https://www.eventbriteapi.com/v3";
const EB_ORGANIZERS = [
  { id: "29979960920", name: "The Riot Comedy Club" },
  { id: "20138725138", name: "The Secret Group" },
  { id: "120744254440", name: "Social Comedy Night" },
  { id: "120997218882", name: "The Den Comedy Club" },
  { id: "120461230041", name: "Cat Dad Comedy" },
  { id: "51211366653", name: "Comedy Houston" },
  // The Riot's second location, hosted at GuadalaHARRY's in Conroe. This
  // organizer account only produces Conroe shows, and Eventbrite's raw venue
  // string for them varies ("GuadalaHARRY's", etc.), so `forceVenue` pins
  // every event to the canonical Conroe venue name rather than relying on the
  // per-event venue string. Must match the venue `name` in config/venues.json.
  {
    id: "120648602531",
    name: "The Riot Comedy Club — Conroe",
    forceVenue: "The Riot Comedy Club — Conroe",
  },
  // "Live at the Barbershop" — stand-up in a working Heights barbershop,
  // BYOB, secret lineups. Greatest Show Ever is a national producer (the
  // show started in NYC), so the TX-only post-filter below is what keeps
  // any out-of-state listings from this account out of the feed.
  { id: "10025720196", name: "Greatest Show Ever (Live at the Barbershop)" },
  { id: "121191502413", name: "The Pink Flamingo Comedy Club" },
];

const OUTPUT_DIR = path.resolve(__dirname, "..");
const { fixMojibake } = require("./lib/fix-mojibake");
const { classifyShowTags, cacheKey: showTagCacheKey } = require("./lib/classify-show-tags");
const announceRules = require("./lib/announce-rules");

const EVENTS_JSON_PATH = path.join(OUTPUT_DIR, "events.json");
const FILTERS_JSON_PATH = path.join(OUTPUT_DIR, "config", "filters.json");
const EXCLUDED_JSON_PATH = path.join(OUTPUT_DIR, "excluded-events.json");
const OPEN_MICS_JSON_PATH = path.join(OUTPUT_DIR, "config", "open-mics.json");
const STANDUPTIX_VENUES_JSON_PATH = path.join(OUTPUT_DIR, "config", "standuptix-venues.json");
const DONTTELL_JSON_PATH = path.join(OUTPUT_DIR, "config", "donttellcomedy.json");
const PERFORMER_REQUESTS_JSON_PATH = path.join(OUTPUT_DIR, "config", "performer-requests.json");
const PRICE_CACHE_PATH = path.join(OUTPUT_DIR, "config", "price-cache.json");
const SHOW_TAGS_JSON_PATH = path.join(OUTPUT_DIR, "config", "show-tags.json");
const SHOW_TAGS_CACHE_PATH = path.join(OUTPUT_DIR, "config", "show-tags-cache.json");
const STANDUPTIX_CACHE_PATH = path.join(OUTPUT_DIR, "config", "standuptix-cache.json");

// StandupTix pages whose cached event starts within this many days are
// re-fetched even on a lastmod cache hit: near-term status/price changes
// (sell-outs) don't reliably bump the sitemap's lastmod, and these are the
// shows surfacing on /tonight/ and /this-weekend/.
const STANDUPTIX_REFRESH_DAYS = 7;

// Price-enrichment pacing. Ticketmaster's Discovery API allows 5 req/s, so
// detail calls are spaced 250ms apart. Ticket-page fetches hit the vendors'
// public web servers — space them out further and only ~111 pages max, 2x/day.
const API_DETAIL_DELAY_MS = 250;
const PAGE_FETCH_DELAY_MS = 350;
// Re-verify page-scraped prices this often; between refreshes the cached
// price is reused so resolved events cost zero fetches per run.
const PRICE_CACHE_TTL_DAYS = 7;
// A lookup that found no price is not retried for this many days on the
// scheduled runs. Every Ticketmaster lookup failed for all of December 2026
// (141 events x 2 runs a day), so retrying each one twice daily only burned
// API calls and about two minutes of waiting per run. `npm run prices` (the
// local run from a home connection, which is the one that works) ignores this.
const PRICE_MISS_RETRY_DAYS = 7;

// ---------------------------------------------------------------------------
// HTTP helper with retries
// ---------------------------------------------------------------------------

// 30s per-call cap. Ticketmaster / Eventbrite normally respond in <2s; anything
// past 30s is a stalled socket and will burn the 15-min job timeout if we let
// it. Applied via req.setTimeout() so it fires even after the connection has
// been established (socket read stalls, not just connect stalls).
const FETCH_TIMEOUT_MS = 30_000;

// Default headers on every API request. Node's https module sends NO
// User-Agent by default, and Eventbrite's CloudFront WAF started blocking
// UA-less requests with a 403 "Request blocked" HTML page (first observed
// 2026-06-11 — every organizer call failed and events.json silently went
// Ticketmaster-only). An identifying UA is also just good API citizenship.
const DEFAULT_HEADERS = {
  "User-Agent": "ComedyHouston-EventBot/1.0 (+https://comedyhouston.com)",
  "Accept": "application/json",
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Strip credentials from a URL before it reaches a log line, an Error
 * message or a committed file. This repo is public and its Action logs are
 * public, so a key in a query string is a leaked key.
 */
function redactUrl(url) {
  return String(url).replace(
    /([?&](?:apikey|api_key|key|token|access_token|input_token|client_secret)=)[^&#\s]+/gi,
    "$1REDACTED"
  );
}

function fetchJSON(url, headers = {}, retries = 3) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith("https") ? https : http;
    const req = mod.get(url, { headers: { ...DEFAULT_HEADERS, ...headers } }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => {
        // Retry transient server errors too — a single TM/EB 502 used to kill
        // that source's whole fetch for the run.
        if ((res.statusCode === 429 || res.statusCode >= 500) && retries > 0) {
          const wait = (4 - retries) * 2000;
          console.log(`  HTTP ${res.statusCode}. Retrying in ${wait / 1000}s...`);
          return setTimeout(
            () => fetchJSON(url, headers, retries - 1).then(resolve, reject),
            wait
          );
        }
        if (res.statusCode >= 400) {
          return reject(
            new Error(`HTTP ${res.statusCode} for ${redactUrl(url)}\n${body.slice(0, 500)}`)
          );
        }
        try {
          resolve(JSON.parse(body));
        } catch (e) {
          reject(new Error(`JSON parse error for ${redactUrl(url)}: ${e.message}`));
        }
      });
    });
    req.setTimeout(FETCH_TIMEOUT_MS, () => {
      req.destroy(new Error(`Request timed out after ${FETCH_TIMEOUT_MS}ms: ${redactUrl(url)}`));
    });
    req.on("error", (err) => {
      if (retries > 0) {
        const wait = (4 - retries) * 2000;
        console.log(`  Network error. Retrying in ${wait / 1000}s...`);
        setTimeout(
          () => fetchJSON(url, headers, retries - 1).then(resolve, reject),
          wait
        );
      } else {
        reject(err);
      }
    });
    req.end();
  });
}

// ---------------------------------------------------------------------------
// Ticket-page fetching (price fallback)
//
// The Discovery API has NO priceRanges for most Houston comedy events (the
// 2026-07-17 run backfilled 0/200 via the detail endpoint with zero request
// failures — the data simply isn't there, especially for TicketWeb-fulfilled
// Houston Improv shows). The public event pages DO show prices, and both
// ticketmaster.com and ticketweb.com embed schema.org Event JSON-LD with an
// offers block carrying price/lowPrice/highPrice. So as a last resort we
// fetch the event's own ticket page and read the price out of its JSON-LD.
// NOTE: page prices include fees (the API's priceRanges are face value), so
// these are stamped price_source:"page" and the UI labels them "incl. fees".
// ---------------------------------------------------------------------------

// A plain browser UA: ticket vendors serve the full page (JSON-LD included)
// to browsers, while obvious bot UAs risk a WAF block page with no schema.
const PAGE_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "Accept-Encoding": "gzip, deflate, br",
};

/** Fetch an HTML page as text: follows redirects (TM URLs often 301 to the
 * canonical slug), decompresses gzip/brotli, no retries — a per-event miss
 * is tolerated by the caller and retried on the next scheduled run. */
function fetchPage(url, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (e) {
      return reject(new Error(`Bad URL: ${redactUrl(url)}`));
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return reject(new Error(`Unsupported protocol: ${redactUrl(url)}`));
    }
    const mod = parsed.protocol === "https:" ? https : http;
    const req = mod.get(url, { headers: PAGE_HEADERS }, (res) => {
      if (
        res.statusCode >= 300 &&
        res.statusCode < 400 &&
        res.headers.location &&
        redirectsLeft > 0
      ) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        return fetchPage(next, redirectsLeft - 1).then(resolve, reject);
      }
      if (res.statusCode >= 400) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode} for ${redactUrl(url)}`));
      }
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        let buf = Buffer.concat(chunks);
        const enc = String(res.headers["content-encoding"] || "").toLowerCase();
        try {
          if (enc.includes("br")) buf = zlib.brotliDecompressSync(buf);
          else if (enc.includes("gzip")) buf = zlib.gunzipSync(buf);
          else if (enc.includes("deflate")) {
            try {
              buf = zlib.inflateSync(buf);
            } catch (e) {
              buf = zlib.inflateRawSync(buf);
            }
          }
        } catch (e) {
          return reject(new Error(`Decompress failed (${enc}): ${e.message}`));
        }
        resolve(buf.toString("utf8"));
      });
      res.on("error", reject);
    });
    req.setTimeout(FETCH_TIMEOUT_MS, () => {
      req.destroy(new Error(`Request timed out after ${FETCH_TIMEOUT_MS}ms: ${redactUrl(url)}`));
    });
    req.on("error", reject);
  });
}

// ---------------------------------------------------------------------------
// Headless-browser page fetching (Ticketmaster / TicketWeb)
//
// 2026-08-17: Ticketmaster began returning HTTP 401 to plain HTTPS fetches
// even from residential IPs — the page now requires JavaScript + cookies to
// pass bot detection. A real headless Chrome (Puppeteer) still gets the full
// page, JSON-LD included. This path is used ONLY for domains that need it;
// Eventbrite et al. keep the cheap fetchPage() above. Puppeteer is an
// optional dependency on purpose: the scheduled GitHub runs don't install it
// (TM blocks datacenter IPs regardless, so a browser there is wasted money),
// and when it's absent this degrades to exactly the old behavior. The local
// update-prices.sh installs it automatically.
// ---------------------------------------------------------------------------

const BROWSER_PRICE_DOMAINS = /(^|\.)(ticketmaster\.com|ticketweb\.com|livenation\.com|concerts\.livenation\.com)$/i;
const BROWSER_NAV_TIMEOUT_MS = 30_000;
// Extra politeness gap on top of PAGE_FETCH_DELAY_MS: browser fetches hit
// bot-detection-sensitive vendors, so pace them like a slow human.
const BROWSER_FETCH_DELAY_MS = 2_000;
// Hard ceiling on total browser time per run. If TM re-escalates and every
// nav crawls to timeout, this stops the bleeding instead of burning an hour.
// 30 min: ~110 pages at ~5s + 2s pacing fits with headroom (15 min didn't —
// the 2026-08-17 run hit the ceiling with 55 events still unattempted).
const BROWSER_BUDGET_MS = 30 * 60 * 1000;

let _priceBrowser = null;
let _browserStartMs = 0;
let _browserUnavailableReason = null;
// Circuit breaker: N consecutive 4xx responses means the vendor has
// rate-limited this IP (observed 2026-08-17 after three back-to-back runs:
// every page 403'd). Hammering the remaining pages only deepens the block —
// stop for the run and let the weekly cadence retry naturally.
let _browserConsecutive4xx = 0;
const BROWSER_4XX_BREAKER = 5;

function urlNeedsBrowser(url) {
  try {
    return BROWSER_PRICE_DOMAINS.test(new URL(url).hostname);
  } catch (e) {
    return false;
  }
}

async function getPriceBrowser() {
  if (_priceBrowser) return _priceBrowser;
  if (_browserUnavailableReason) throw new Error(_browserUnavailableReason);
  let puppeteer;
  try {
    puppeteer = require("puppeteer");
  } catch (e) {
    _browserUnavailableReason =
      "puppeteer not installed (run: npm install puppeteer)";
    console.log(
      `  [prices] NOTE: ${_browserUnavailableReason} — Ticketmaster/TicketWeb pages will be skipped this run.`
    );
    throw new Error(_browserUnavailableReason);
  }
  console.log("  [prices] Launching headless Chrome for vendor pages...");
  _priceBrowser = await puppeteer.launch({
    headless: "new",
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-blink-features=AutomationControlled",
    ],
  });
  _browserStartMs = Date.now();
  return _priceBrowser;
}

async function closePriceBrowser() {
  if (_priceBrowser) {
    try {
      await _priceBrowser.close();
    } catch (e) {
      /* already dead is fine */
    }
    _priceBrowser = null;
  }
}

/** Fetch a page's rendered HTML through headless Chrome. Throws on nav
 * failure, HTTP >= 400, missing puppeteer, or exhausted time budget — the
 * caller's existing per-event catch (stale-cache fallback) handles all of
 * those identically to a fetchPage() failure. */
async function fetchPageWithBrowser(url) {
  if (_browserUnavailableReason) {
    throw new Error(_browserUnavailableReason);
  }
  if (_browserStartMs && Date.now() - _browserStartMs > BROWSER_BUDGET_MS) {
    throw new Error("browser time budget exhausted for this run");
  }
  const browser = await getPriceBrowser();
  await sleep(BROWSER_FETCH_DELAY_MS);
  const page = await browser.newPage();
  try {
    // Look like the Chrome we actually are, minus the automation tells.
    const ua = (await browser.userAgent()).replace("HeadlessChrome", "Chrome");
    await page.setUserAgent(ua);
    await page.setViewport({ width: 1366, height: 900 });
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, "webdriver", { get: () => undefined });
    });
    // domcontentloaded, not networkidle2: TM pages keep ad/analytics sockets
    // open long past useful render, and waiting for them made runs blow the
    // time budget. The price slider appearing is the actual readiness signal.
    let resp = await page.goto(url, {
      waitUntil: "domcontentloaded",
      timeout: BROWSER_NAV_TIMEOUT_MS,
    });
    let status = resp ? resp.status() : 0;
    // TM's anti-bot serves a 401 challenge page on the first-ever request;
    // its JS sets cookies and a reload then gets the real page. Cookies are
    // browser-wide, so this usually happens once per run, not per event.
    if (status === 401 || status === 403) {
      await sleep(10_000);
      resp = await page.goto(url, {
        waitUntil: "domcontentloaded",
        timeout: BROWSER_NAV_TIMEOUT_MS,
      });
      status = resp ? resp.status() : 0;
    }
    if (status >= 400) {
      // 404s are dead events, not rate limiting — only 401/403 trip the breaker.
      if (status === 401 || status === 403) {
        _browserConsecutive4xx++;
        if (_browserConsecutive4xx >= BROWSER_4XX_BREAKER) {
          _browserUnavailableReason =
            `vendor is rate-limiting this IP (${BROWSER_4XX_BREAKER} consecutive ` +
            `4xx) — skipping remaining browser fetches; retry tomorrow or next week`;
          console.log(`  [prices] CIRCUIT BREAKER: ${_browserUnavailableReason}`);
        }
      }
      throw new Error(`HTTP ${status} (browser) for ${redactUrl(url)}`);
    }
    _browserConsecutive4xx = 0;
    // Wait for the client-rendered price slider (where the price range
    // lives); fall through on timeout — JSON-LD pages don't have one.
    await page
      .waitForSelector('input[aria-label^="Minimum price"]', { timeout: 8_000 })
      .catch(() => {});
    return await page.content();
  } finally {
    try {
      await page.close();
    } catch (e) {
      /* page already gone is fine */
    }
  }
}

/**
 * Fallback price extraction for Ticketmaster's 2026 event pages, which
 * dropped the offers block from their JSON-LD. The rendered page's
 * price-filter slider carries the event's true range as attributes:
 *   <input aria-label="Minimum price $41" min="41" max="55" ...>
 * Same sanity bounds as the JSON-LD path; slider prices are per-ticket and
 * treated as price_source "page" (labeled "incl. fees" in the UI).
 */
function parseTmSliderPrices(html) {
  const grab = (re) => {
    const m = html.match(re);
    if (!m) return null;
    const n = parseFloat(m[1].replace(/,/g, ""));
    return Number.isFinite(n) && n >= 1 && n <= 5000 ? n : null;
  };
  const min = grab(/aria-label="Minimum price \$([0-9][0-9,]*\.?[0-9]*)"/i);
  const max = grab(/aria-label="Maximum price \$([0-9][0-9,]*\.?[0-9]*)"/i);
  if (min === null) return null;
  return { min, max: max !== null && max >= min ? max : min, currency: "USD" };
}

/** All parseable <script type="application/ld+json"> payloads in a page. */
function extractJsonLdBlocks(html) {
  const blocks = [];
  const re =
    /<script[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const raw = m[1].trim();
    if (!raw) continue;
    try {
      blocks.push(JSON.parse(raw));
    } catch (e) {
      // Malformed block — skip it, others may still parse.
    }
  }
  return blocks;
}

/**
 * Pull {min, max, currency} out of a ticket page's schema.org Event JSON-LD,
 * or null when the page carries no usable price. Handles single Offer,
 * Offer arrays, AggregateOffer (lowPrice/highPrice), priceSpecification,
 * @graph nesting, and Event subtypes (ComedyEvent, TheaterEvent, ...).
 *
 * Guards: a page price of 0 is a placeholder (unavailable/TBA), NOT a free
 * show — free shows come from the APIs, never from scraping. Prices are also
 * sanity-bounded so a parse artifact can't publish a $0.50 or $50,000 ticket.
 */
function parseJsonLdPrices(html) {
  const toNum = (v) => {
    if (v === null || v === undefined || typeof v === "object") return null;
    const n = parseFloat(String(v).replace(/[^0-9.]/g, ""));
    return Number.isFinite(n) ? n : null;
  };

  const lows = [];
  const highs = [];
  let currency = null;

  const visitOffer = (offer) => {
    if (!offer || typeof offer !== "object") return;
    if (Array.isArray(offer)) {
      for (const o of offer) visitOffer(o);
      return;
    }
    const spec =
      offer.priceSpecification && typeof offer.priceSpecification === "object"
        ? offer.priceSpecification
        : null;
    let low = toNum(offer.lowPrice);
    if (low === null) low = toNum(offer.price);
    if (low === null && spec) low = toNum(spec.minPrice) ?? toNum(spec.price);
    let high = toNum(offer.highPrice);
    if (high === null && spec) high = toNum(spec.maxPrice);
    if (low !== null && low > 0 && low < 5000) {
      lows.push(low);
      if (high !== null && high >= low && high < 10000) highs.push(high);
      if (!currency) {
        currency = offer.priceCurrency || (spec ? spec.priceCurrency : null) || null;
      }
    } else if (high !== null && high > 0 && high < 10000) {
      // Aggregate offer with only a highPrice — still worth the range top.
      highs.push(high);
    }
  };

  const visitNode = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const n of node) visitNode(n);
      return;
    }
    const type = [].concat(node["@type"] || []).join(",");
    if (/Event/i.test(type) && node.offers) visitOffer(node.offers);
    if (node["@graph"]) visitNode(node["@graph"]);
  };

  for (const block of extractJsonLdBlocks(html)) visitNode(block);
  if (lows.length === 0) return null;
  const min = Math.min(...lows);
  // Multiple tier Offers (GA $29, VIP $41.50) each carry a plain `price`;
  // the top of the range is the highest of everything seen.
  const top = Math.max(...lows.concat(highs));
  return {
    min,
    max: top >= min ? top : min,
    currency: currency || "USD",
  };
}

// ---------------------------------------------------------------------------
// Price cache (config/price-cache.json)
//
// Page-scraped (and API-detail) prices are persisted across runs keyed by
// event id, so an event resolved once isn't re-fetched twice a day for the
// rest of its on-sale life. Entries refresh after PRICE_CACHE_TTL_DAYS and
// are pruned when their event leaves the feed.
// ---------------------------------------------------------------------------

function loadPriceCache() {
  try {
    const raw = JSON.parse(fs.readFileSync(PRICE_CACHE_PATH, "utf8"));
    return raw && typeof raw.entries === "object" && raw.entries !== null
      ? raw.entries
      : {};
  } catch (e) {
    return {};
  }
}

function savePriceCache(entries) {
  for (const entry of Object.values(entries || {})) {
    if (entry && typeof entry.url === "string") entry.url = redactUrl(entry.url);
  }
  const payload = {
    _readme:
      "Prices recovered by scripts/fetch-events.js price enrichment (API detail endpoint or ticket-page JSON-LD), keyed by event id. source:'page' prices include fees. Safe to delete — it will be rebuilt over the next runs.",
    last_updated: new Date().toISOString(),
    entries,
  };
  fs.writeFileSync(PRICE_CACHE_PATH, JSON.stringify(payload, null, 2));
}

function applyPrice(ev, min, max, currency, source) {
  ev.price_min = min;
  ev.price_max = max !== null && max !== undefined ? max : min;
  if (currency) ev.currency = currency;
  ev.price_source = source;
}

/**
 * Best-effort price backfill, run AFTER relevance filtering + dedup so we
 * never spend a request on an event that won't be published.
 *
 *   1. cache  — reuse prices resolved on previous runs (fresh within TTL)
 *   2. api    — Ticketmaster detail endpoint (face value, throttled 250ms)
 *   3. page   — the event's own ticket page's schema.org JSON-LD (includes
 *               fees; throttled; works for TM, TicketWeb, Eventbrite, etc.)
 *
 * We NEVER fabricate a price. Every step logs per-event success/failure and
 * a summary so the Action log shows exactly what was recovered from where.
 */
async function enrichPrices(events, opts = {}) {
  const force = !!opts.force;
  const isMissing = (e) => e.price_min === null || e.price_min === undefined;
  const cache = loadPriceCache();
  const cacheSnapshot = JSON.stringify(cache);
  const nowMs = Date.now();
  const ttlMs = PRICE_CACHE_TTL_DAYS * 24 * 60 * 60 * 1000;

  const missing = events.filter(isMissing);
  const currentIds = new Set(events.map((e) => e.id));

  const missRetryMs = PRICE_MISS_RETRY_DAYS * 24 * 60 * 60 * 1000;
  let fromCache = 0;
  let fromApi = 0;
  let fromPage = 0;
  let skippedRecentMiss = 0;
  let skippedNoBrowser = 0;
  const attempted = new Set();

  if (missing.length > 0) {
    console.log(`[prices] ${missing.length} event(s) missing a price.`);

    // Pass 1: cache.
    const uncached = [];
    for (const e of missing) {
      const c = cache[e.id];
      const fresh =
        c &&
        typeof c.price_min === "number" &&
        c.price_min > 0 &&
        nowMs - (Date.parse(c.fetched_at) || 0) < ttlMs;
      if (fresh) {
        applyPrice(e, c.price_min, c.price_max, c.currency, c.source || "page");
        fromCache++;
      } else if (!force && c && nowMs - (Date.parse(c.missed_at) || 0) < missRetryMs) {
        // Looked recently, found nothing. Reuse an old price if we have one.
        if (typeof c.price_min === "number" && c.price_min > 0) {
          applyPrice(e, c.price_min, c.price_max, c.currency, c.source || "page");
          fromCache++;
        }
        skippedRecentMiss++;
      } else {
        uncached.push(e);
      }
    }
    if (skippedRecentMiss > 0) {
      console.log(
        `[prices] Skipping ${skippedRecentMiss} event(s) with no price found in the last ` +
          `${PRICE_MISS_RETRY_DAYS} days.`
      );
    }

    // Pass 2: Ticketmaster detail endpoint.
    const detailTargets = TM_API_KEY ? uncached.filter((e) => e._tmId) : [];
    if (detailTargets.length > 0) {
      console.log(
        `[prices] Trying TM detail endpoint for ${detailTargets.length} event(s)...`
      );
    }
    for (const e of detailTargets) {
      attempted.add(e.id);
      await sleep(API_DETAIL_DELAY_MS);
      const url =
        `https://app.ticketmaster.com/discovery/v2/events/` +
        `${encodeURIComponent(e._tmId)}.json?apikey=${encodeURIComponent(TM_API_KEY)}`;
      try {
        const detail = await fetchJSON(url);
        const pr = detail && Array.isArray(detail.priceRanges) ? detail.priceRanges : [];
        if (pr.length > 0 && typeof pr[0].min === "number" && pr[0].min > 0) {
          applyPrice(
            e,
            pr[0].min,
            typeof pr[0].max === "number" ? pr[0].max : pr[0].min,
            pr[0].currency || null,
            "api"
          );
          cache[e.id] = {
            price_min: e.price_min,
            price_max: e.price_max,
            currency: e.currency,
            source: "api",
            // The ticket page, NOT the detail-endpoint URL: that one carries
            // the API key and this file is committed to a public repo.
            url: e.ticket_url || null,
            fetched_at: new Date().toISOString(),
          };
          fromApi++;
          console.log(`  [prices] api hit: "${e.name}" ${e.date} → $${e.price_min}`);
        } else {
          console.log(`  [prices] api: no priceRanges for "${e.name}" (${e._tmId})`);
        }
      } catch (err) {
        console.log(`  [prices] api detail FAILED for "${e.name}": ${err.message}`);
      }
    }

    // Pass 3: the event's own ticket page.
    const pageTargets = uncached.filter(
      (e) => isMissing(e) && /^https?:\/\//i.test(String(e.ticket_url || ""))
    );
    if (pageTargets.length > 0) {
      console.log(
        `[prices] Trying ticket-page JSON-LD for ${pageTargets.length} event(s)...`
      );
    }
    for (const e of pageTargets) {
      // No Chrome on this runner means every Ticketmaster/TicketWeb page is
      // a guaranteed skip. Don't wait in line for it, and don't count it as
      // a miss, so the local run with Chrome still tries it.
      if (_browserUnavailableReason && urlNeedsBrowser(e.ticket_url)) {
        skippedNoBrowser++;
        continue;
      }
      await sleep(PAGE_FETCH_DELAY_MS);
      attempted.add(e.id);
      const stale = cache[e.id];
      try {
        let html;
        if (urlNeedsBrowser(e.ticket_url)) {
          // TM/TicketWeb 401 plain fetches since 2026-08 — go straight to Chrome.
          html = await fetchPageWithBrowser(e.ticket_url);
        } else {
          try {
            html = await fetchPage(e.ticket_url);
          } catch (err) {
            // A vendor that newly turns on bot detection gets one browser retry.
            if (/HTTP (401|403)/.test(err.message)) {
              html = await fetchPageWithBrowser(e.ticket_url);
            } else {
              throw err;
            }
          }
        }
        const p = parseJsonLdPrices(html) || parseTmSliderPrices(html);
        if (p) {
          applyPrice(e, p.min, p.max, p.currency, "page");
          cache[e.id] = {
            price_min: p.min,
            price_max: p.max,
            currency: p.currency,
            source: "page",
            url: e.ticket_url,
            fetched_at: new Date().toISOString(),
          };
          fromPage++;
          console.log(
            `  [prices] page hit: "${e.name}" ${e.date} → $${p.min}` +
              (p.max !== p.min ? `–$${p.max}` : "") +
              " (incl. fees)"
          );
        } else if (stale && typeof stale.price_min === "number" && stale.price_min > 0) {
          // Page no longer carries a price (e.g. sold out) — a stale cached
          // price beats regressing to "Price TBA".
          applyPrice(e, stale.price_min, stale.price_max, stale.currency, stale.source || "page");
          fromCache++;
          console.log(`  [prices] page had no price for "${e.name}" — kept stale cache`);
        } else {
          console.log(`  [prices] page: no JSON-LD price on ${e.ticket_url}`);
        }
      } catch (err) {
        if (stale && typeof stale.price_min === "number" && stale.price_min > 0) {
          applyPrice(e, stale.price_min, stale.price_max, stale.currency, stale.source || "page");
          fromCache++;
          console.log(
            `  [prices] page fetch FAILED for "${e.name}" (${err.message}) — kept stale cache`
          );
        } else {
          console.log(`  [prices] page fetch FAILED for "${e.name}": ${err.message}`);
        }
      }
    }
  }

  await closePriceBrowser();
  if (skippedNoBrowser > 0) {
    console.log(`[prices] ${skippedNoBrowser} vendor page(s) skipped: no headless Chrome on this machine.`);
  }

  // Remember what we tried and failed so the next scheduled runs leave it
  // alone for PRICE_MISS_RETRY_DAYS. Skipped on the forced local run so a
  // run that recovers nothing still leaves the file untouched.
  if (!force) {
    const stamp = new Date().toISOString();
    for (const e of events) {
      if (!attempted.has(e.id) || !isMissing(e)) continue;
      cache[e.id] = { ...(cache[e.id] || {}), missed_at: stamp };
    }
  }

  // Prune cache entries for events no longer in the feed, then persist —
  // but only when the entries actually changed, so a run that recovers
  // nothing doesn't dirty the file with a timestamp-only bump (which would
  // make update-prices.sh publish an empty "price refresh" commit).
  for (const id of Object.keys(cache)) {
    if (!currentIds.has(id)) delete cache[id];
  }
  if (JSON.stringify(cache) !== cacheSnapshot) {
    try {
      savePriceCache(cache);
    } catch (err) {
      console.warn(`[prices] Could not write ${PRICE_CACHE_PATH}: ${err.message}`);
    }
  }

  const stillUnknown = events.filter(isMissing).length;
  console.log(
    `[prices] Summary: ${fromCache} from cache, ${fromApi} from API detail, ` +
      `${fromPage} from ticket pages; ${stillUnknown} still unknown ` +
      `(of ${missing.length} initially missing, ${events.length} total).`
  );
}

// ---------------------------------------------------------------------------
// Ticketmaster
// ---------------------------------------------------------------------------

async function fetchTicketmaster() {
  if (!TM_API_KEY) {
    console.log("[Ticketmaster] No API key — skipping.");
    return [];
  }

  console.log("[Ticketmaster] Fetching comedy events near Houston, TX...");
  const events = [];

  const now = new Date();
  const endDate = new Date(now);
  endDate.setDate(endDate.getDate() + MAX_DAYS_AHEAD);

  // Format as "yyyy-MM-ddTHH:mm:ssZ". Anchored to the start of TODAY in
  // America/Chicago, not the current UTC instant — the same fix the
  // Eventbrite side got in 6d9dec7. Anchoring to now.toISOString() made an
  // evening run (00:00 UTC = ~7pm CT) drop every Ticketmaster show earlier
  // that same evening, so tonight's lineup vanished from the feed mid-day.
  const startDateTime = centralStartOfDayUTC(now)
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z");
  const endDateTime = endDate.toISOString().replace(/\.\d{3}Z$/, "Z");

  // Broad comedy search near Houston using lat/long + radius
  const params = new URLSearchParams({
    apikey: TM_API_KEY,
    classificationName: "comedy",
    latlong: `${HOUSTON_LAT},${HOUSTON_LON}`,
    radius: SEARCH_RADIUS,
    unit: SEARCH_UNIT,
    stateCode: "TX",
    startDateTime,
    endDateTime,
    size: "200",
    sort: "date,asc",
  });

  try {
    const data = await fetchJSON(`${TM_BASE}?${params}`);
    if (data._embedded && data._embedded.events) {
      for (const ev of data._embedded.events) {
        events.push(normalizeTM(ev));
      }
    }
    console.log(`[Ticketmaster] Found ${events.length} events from geo search.`);
  } catch (err) {
    console.error(`[Ticketmaster] Geo search failed: ${err.message}`);
  }

  // Venue-specific searches for Houston Improv
  const venueIds = [
    { id: "KovZpZAJledA", name: "Houston Improv" },
  ];

  for (const venue of venueIds) {
    try {
      const vp = new URLSearchParams({
        apikey: TM_API_KEY,
        venueId: venue.id,
        startDateTime,
        endDateTime,
        size: "200",
        sort: "date,asc",
      });
      const data = await fetchJSON(`${TM_BASE}?${vp}`);
      if (data._embedded && data._embedded.events) {
        const added = addNewTmListings(
          events,
          data._embedded.events.map((ev) => normalizeTM(ev))
        );
        console.log(`[Ticketmaster] +${added} events from ${venue.name}.`);
      }
    } catch (err) {
      console.error(`[Ticketmaster] ${venue.name} search failed: ${err.message}`);
    }
  }

  // Post-fetch safety filter: only keep events in Texas
  const txEvents = events.filter((e) => {
    if (!e.venue_state) return true; // keep if state unknown
    return e.venue_state === "TX";
  });
  const removed = events.length - txEvents.length;
  if (removed > 0) {
    console.log(`[Ticketmaster] Filtered out ${removed} non-TX events.`);
  }

  // Price enrichment happens in main() AFTER relevance filtering + dedup so
  // no requests are spent on events that won't be published. _tmId rides
  // along until then and is stripped before events.json is written.
  return txEvents;
}

/**
 * Add the venue lookup's listings that the geo search did not already return.
 *
 * "Already returned" means the same Ticketmaster event, not the same id. Our
 * id hashes name + date + venue, so a 7 PM and a 9:45 PM show share one. The
 * old check compared ids, so when the geo search had the early show and only
 * the venue lookup had the late one, the late show was thrown away here,
 * before the performance-aware dedup in deduplicateEvents ever saw it.
 * Returns how many were added.
 */
function addNewTmListings(events, incoming) {
  const sameListing = (a, b) => {
    if (a._tmId && b._tmId) return a._tmId === b._tmId;
    if (a.ticket_url && b.ticket_url) return a.ticket_url === b.ticket_url;
    return a.id === b.id && (a.time || "") === (b.time || "");
  };
  let added = 0;
  for (const ev of incoming) {
    if (!events.some((e) => sameListing(e, ev))) {
      events.push(ev);
      added++;
    }
  }
  return added;
}

function normalizeTM(ev) {
  const venueObj =
    ev._embedded && ev._embedded.venues && ev._embedded.venues[0]
      ? ev._embedded.venues[0]
      : null;
  const venue = normalizeVenueName(venueObj ? venueObj.name : "Unknown Venue");
  const venueState =
    venueObj && venueObj.state ? venueObj.state.stateCode : null;
  const venueCity =
    venueObj && venueObj.city ? venueObj.city.name : null;

  const dateStr =
    ev.dates && ev.dates.start ? ev.dates.start.localDate : null;
  const timeStr =
    ev.dates && ev.dates.start ? ev.dates.start.localTime : null;

  const priceRanges = ev.priceRanges || [];
  const priceMin = priceRanges.length > 0 ? priceRanges[0].min : null;
  const priceMax = priceRanges.length > 0 ? priceRanges[0].max : null;
  const currency = priceRanges.length > 0 ? priceRanges[0].currency : "USD";

  const image = pickEventImage(ev);
  const ageRestriction =
    ev.ageRestrictions && ev.ageRestrictions.legalAgeEnforced ? "18+" : null;

  const status =
    ev.dates && ev.dates.status ? ev.dates.status.code : "unknown";

  // Ticketmaster's "comedy" search leaks touring musicals and plays
  // (Spamilton, Clue). Stamp the genre so downstream consumers (daily
  // Tonight post, weekly hero backfill) can filter Theatre out.
  const genre =
    ev.classifications && ev.classifications[0] && ev.classifications[0].genre
      ? ev.classifications[0].genre.name || null
      : null;

  return {
    id: makeId(ev.name, dateStr, venue),
    // Raw Ticketmaster event id, used only to enrich missing prices via the
    // detail endpoint (see enrichTMPrices). Stripped before events are
    // returned, so it never lands in events.json.
    _tmId: ev.id || null,
    name: ev.name || "Untitled Event",
    genre,
    venue,
    venue_state: venueState,
    venue_city: venueCity,
    date: dateStr,
    time: formatTime(timeStr),
    day_of_week: dateStr ? getDayOfWeek(dateStr) : null,
    price_min: priceMin,
    price_max: priceMax,
    currency,
    // Where the price came from: "api" = face value from the source API,
    // "page" = scraped from the ticket page's JSON-LD (includes fees —
    // the UI labels those "incl. fees"). Null when no price is known.
    price_source: priceMin !== null ? "api" : null,
    ticket_url: ev.url || null,
    image_url: image,
    source: "ticketmaster",
    age_restriction: ageRestriction,
    status: mapTMStatus(status),
    description: ev.info || ev.pleaseNote || null,
    last_updated: new Date().toISOString(),
  };
}

function mapTMStatus(code) {
  const map = {
    onsale: "on_sale",
    offsale: "off_sale",
    cancelled: "cancelled",
    postponed: "postponed",
    rescheduled: "rescheduled",
  };
  return map[code] || "unknown";
}

/**
 * Ticketmaster serves a stock "category" photo (stage lights, a crowd) when
 * an event has no artwork of its own. Those live under /dam/c/ on
 * s1.ticketm.net; real event art is /dam/e/ and artist photos are /dam/a/.
 * TicketWeb-fulfilled rooms (Houston Improv) hit this on almost every show,
 * so 22 Improv events carried the identical stage-lights image in Oct 2026
 * and the weekly collage ran it next to real headshots.
 */
function isTmPlaceholderImage(url) {
  return typeof url === "string" && /\/dam\/c\//i.test(url);
}

function pickBestImage(images) {
  if (!images || images.length === 0) return null;
  // Real artwork beats a category placeholder regardless of size.
  const real = images.filter((i) => i && i.url && !isTmPlaceholderImage(i.url));
  const candidates = real.length > 0 ? real : images.filter((i) => i && i.url);
  if (candidates.length === 0) return null;
  // Prefer 16:9 ratio, largest width
  const ratio16x9 = candidates.filter((i) => i.ratio === "16_9");
  const pool = ratio16x9.length > 0 ? ratio16x9 : candidates;
  pool.sort((a, b) => (b.width || 0) - (a.width || 0));
  return pool[0].url || null;
}

/**
 * Event image, falling back to the headliner's Ticketmaster artist photo
 * when the event itself only has a category placeholder. The Discovery API
 * embeds attractions (with their own image sets) on every event, so this
 * costs no extra request. A placeholder is still returned when nothing
 * better exists: the site's event cards can show it, and the collage /
 * spotlight templates reject it via image-utils and use initials instead.
 */
// Below this width a 16:9 image turns to mush on a 1080px Instagram card.
const MIN_GOOD_IMAGE_WIDTH = 1000;

function pickEventImage(ev) {
  const attractions =
    ev._embedded && Array.isArray(ev._embedded.attractions)
      ? ev._embedded.attractions
      : [];
  const own = pickBestImage(ev.images || []);
  // TicketWeb rooms (Houston Improv) often list the artist photo on the
  // event only as a 205x115 EVENT_DETAIL_PAGE thumbnail, with every large
  // size being category stock art. The old "own real image wins" rule took
  // that thumbnail and never looked at the attraction, which carries the
  // same photo at 2048px (Nasser Al-Rayess, Phil Hanley, Kev Adams, Ellen
  // Skrmetti and Usama Siddiquee went out blurry, Nov-Dec 2026). So pool
  // the real images from the event AND its attractions, then pick from
  // the large ones first.
  const real = [ev, ...attractions]
    .flatMap((x) => (x && Array.isArray(x.images) ? x.images : []))
    .filter((i) => i && i.url && !isTmPlaceholderImage(i.url));
  const large = real.filter((i) => (i.width || 0) >= MIN_GOOD_IMAGE_WIDTH);
  return pickBestImage(large) || pickBestImage(real) || own;
}

// ---------------------------------------------------------------------------
// Eventbrite
// ---------------------------------------------------------------------------

async function fetchEventbrite() {
  if (!EB_TOKEN) {
    console.log("[Eventbrite] No token — skipping.");
    return [];
  }

  console.log("[Eventbrite] Fetching events from known organizers...");
  const events = [];
  const headers = { Authorization: `Bearer ${EB_TOKEN}` };

  const now = new Date();
  const endDate = new Date(now);
  endDate.setDate(endDate.getDate() + MAX_DAYS_AHEAD);

  // Eventbrite reads a NAIVE `start_date.range_*` (no "Z"/offset) as the
  // event's LOCAL time — Central for Houston — not UTC. Passing
  // now.toISOString() (a UTC wall-clock like "21:10") therefore got read as
  // 9:10pm Central, which silently dropped every show still to come earlier
  // that evening: an afternoon run wiped out that night's whole lineup.
  //
  // Anchor the window to Central calendar days instead: from the start of
  // today (Central) so today's full lineup is always retained regardless of
  // run time, through end-of-day on the last day. The plugin filters display
  // by date (not time), so including earlier-today shows is exactly what it
  // expects, and past days are still trimmed from the payload.
  const rangeStart = `${centralDay(now)}T00:00:00`;
  const rangeEnd = `${centralDay(endDate)}T23:59:59`;

  // Per-organizer collapse guard: the whole-source guard in main() only
  // trips when Eventbrite returns 0 events TOTAL. If 4 of 6 organizers fail
  // (WAF block, auth change) but two still respond, a gutted feed would
  // publish silently. Any organizer failing after fetchJSON's retries fails
  // the run instead — last good events.json stays live and the failure
  // email fires.
  const failedOrgs = [];

  for (const org of EB_ORGANIZERS) {
    try {
      let page = 1;
      let hasMore = true;

      while (hasMore) {
        const params = new URLSearchParams({
          status: "live",
          order_by: "start_asc",
          "expand": "venue,ticket_availability",
          "start_date.range_start": rangeStart,
          "start_date.range_end": rangeEnd,
          page: String(page),
        });
        const url = `${EB_BASE}/organizers/${org.id}/events/?${params}`;
        const data = await fetchJSON(url, headers);

        if (data.events && data.events.length > 0) {
          for (const ev of data.events) {
            events.push(normalizeEB(ev, org.name, org.forceVenue));
          }
        }

        hasMore = data.pagination
          ? data.pagination.has_more_items
          : false;
        page++;

        // Safety limit
        if (page > 10) break;
      }
      console.log(
        `[Eventbrite] Fetched events from ${org.name} (${org.id}).`
      );
    } catch (err) {
      console.error(
        `[Eventbrite] Failed for ${org.name}: ${err.message}`
      );
      failedOrgs.push(org.name);
    }
  }

  if (failedOrgs.length > 0) {
    throw new Error(
      `[Eventbrite] ${failedOrgs.length}/${EB_ORGANIZERS.length} organizer ` +
        `fetch(es) failed after retries: ${failedOrgs.join(", ")}. ` +
        `Refusing to publish a partial Eventbrite feed — keeping last good data.`
    );
  }

  // Same TX-only safety filter the Ticketmaster fetch applies. Most EB
  // organizers here are Houston-only producers, but Greatest Show Ever runs
  // shows nationally from one account; unknown state (no venue on the
  // event) is kept, matching the TM behavior.
  const txEvents = events.filter((e) => !e.venue_state || e.venue_state === "TX");
  const removed = events.length - txEvents.length;
  if (removed > 0) {
    console.log(`[Eventbrite] Filtered out ${removed} non-TX events.`);
  }

  console.log(`[Eventbrite] Total: ${txEvents.length} events.`);
  return txEvents;
}

function normalizeEB(ev, orgFallbackName, forceVenue) {
  // A location-specific organizer can pin its events to one canonical venue
  // (forceVenue) so an inconsistent per-event venue string can't split it off
  // into an unmatched venue. Otherwise fall back to the event's own venue name.
  const venueName = forceVenue
    ? forceVenue
    : normalizeVenueName(
        ev.venue && ev.venue.name ? ev.venue.name : orgFallbackName
      );

  // City/state from the expanded venue (requested via expand=venue). TM
  // records have carried these since day one; stamping them here lets the
  // TX-only safety filter and config/filters.json city blocklist apply to
  // Eventbrite events too. Null when the event has no venue (e.g. online).
  const address = ev.venue && ev.venue.address ? ev.venue.address : null;
  const venueState = address ? address.region || null : null;
  const venueCity = address ? address.city || null : null;

  const startLocal = ev.start ? ev.start.local : null; // "2026-02-15T19:30:00"
  const dateStr = startLocal ? startLocal.slice(0, 10) : null;
  const timeRaw = startLocal ? startLocal.slice(11, 16) : null;

  let priceMin = null;
  let priceMax = null;
  let currency = "USD";

  if (ev.ticket_availability && ev.ticket_availability.minimum_ticket_price) {
    priceMin = parseFloat(ev.ticket_availability.minimum_ticket_price.major_value);
    if (Number.isNaN(priceMin)) priceMin = null;
    currency = ev.ticket_availability.minimum_ticket_price.currency || "USD";
  }
  if (ev.ticket_availability && ev.ticket_availability.maximum_ticket_price) {
    priceMax = parseFloat(ev.ticket_availability.maximum_ticket_price.major_value);
    if (Number.isNaN(priceMax)) priceMax = null;
  }

  const image = ev.logo ? ev.logo.original ? ev.logo.original.url : ev.logo.url : null;

  return {
    id: makeId(ev.name ? ev.name.text : "Untitled", dateStr, venueName),
    name: ev.name ? ev.name.text : "Untitled Event",
    venue: venueName,
    venue_state: venueState,
    venue_city: venueCity,
    date: dateStr,
    time: formatTime(timeRaw),
    day_of_week: dateStr ? getDayOfWeek(dateStr) : null,
    price_min: priceMin,
    price_max: priceMax,
    currency,
    price_source: priceMin !== null ? "api" : null,
    ticket_url: ev.url || null,
    image_url: image,
    source: "eventbrite",
    age_restriction: ev.is_free ? null : null,
    status: ev.status === "live" ? "on_sale" : ev.status || "unknown",
    description: ev.summary || (ev.description ? ev.description.text : null),
    last_updated: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// StandupTix (config/standuptix-venues.json)
//
// StandupTix is the all-in-one ticketing+website platform The Riot's new
// Washington Ave room runs on (and many other comedy clubs). There is no
// public REST API (/api/events → 401), but every venue site exposes the same
// two structured surfaces, so this is a scripted harvest, not HTML scraping:
//
//   1. {base_url}/site-maps/upcoming-events — XML sitemap of event page URLs
//   2. each event page — a schema.org ComedyEvent JSON-LD block with name,
//      startDate (ISO 8601 with tz offset), location+address, offers, image
//
// Etiquette: the platform's robots.txt sets Crawl-Delay: 3, so page fetches
// are spaced STANDUPTIX_PAGE_DELAY_MS apart (~70 events ≈ 3.5 min/venue —
// fine for the scheduled Action, which runs the other sources in parallel).
// fetchPage() already sends a plain browser UA, which the platform's
// Cloudflare front end serves normally.
// ---------------------------------------------------------------------------

// Env-overridable so tests (and a future faster venue) don't sit through the
// real crawl delay; defaults to robots.txt's Crawl-Delay: 3.
const STANDUPTIX_PAGE_DELAY_MS = Number(process.env.STANDUPTIX_PAGE_DELAY_MS ?? 3000);

function loadStandupTixConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(STANDUPTIX_VENUES_JSON_PATH, "utf8"));
    return {
      venues: (Array.isArray(raw.venues) ? raw.venues : [])
        .filter((v) => v && v.enabled !== false && v.base_url)
        .map((v) => ({
          name: String(v.name || "").trim(),
          baseUrl: String(v.base_url).replace(/\/+$/, ""),
          forceVenue: v.force_venue ? String(v.force_venue).trim() : null,
        })),
    };
  } catch (err) {
    console.warn(`Could not load ${STANDUPTIX_VENUES_JSON_PATH}: ${err.message} — StandupTix skipped.`);
    return { venues: [] };
  }
}

/** <loc> URLs from a sitemap, XML-entity-decoded, order preserved. */
/**
 * <url> entries from a sitemap as { url, lastmod } pairs (lastmod may be
 * null). Used by the StandupTix harvest to skip re-fetching event pages
 * whose lastmod hasn't moved since the cached copy.
 */
function parseSitemapEntries(xml) {
  const entries = [];
  const blockRe = /<url>([\s\S]*?)<\/url>/gi;
  let b;
  while ((b = blockRe.exec(String(xml))) !== null) {
    const block = b[1];
    const locM = /<loc>\s*([\s\S]*?)\s*<\/loc>/i.exec(block);
    if (!locM) continue;
    const url = locM[1]
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .trim();
    const lmM = /<lastmod>\s*([\s\S]*?)\s*<\/lastmod>/i.exec(block);
    entries.push({ url, lastmod: lmM ? lmM[1].trim() : null });
  }
  return entries;
}

function parseSitemapLocs(xml) {
  const locs = [];
  const re = /<loc>\s*([\s\S]*?)\s*<\/loc>/gi;
  let m;
  while ((m = re.exec(String(xml))) !== null) {
    const url = m[1]
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .trim();
    if (url) locs.push(url);
  }
  return locs;
}

/**
 * The schema.org Event node in a page's JSON-LD, or null. Pages can carry
 * several ld+json blocks (Organization, BreadcrumbList, ...) — pick the one
 * whose @type is Event or an Event subtype (ComedyEvent, TheaterEvent, ...),
 * looking inside arrays and @graph wrappers like parseJsonLdPrices does.
 */
function pickEventJsonLd(html) {
  let found = null;
  const visit = (node) => {
    if (found || !node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const n of node) visit(n);
      return;
    }
    const type = [].concat(node["@type"] || []).join(",");
    if (/Event/i.test(type) && node.name && node.startDate) {
      found = node;
      return;
    }
    if (node["@graph"]) visit(node["@graph"]);
  };
  for (const block of extractJsonLdBlocks(html)) {
    visit(block);
    if (found) break;
  }
  return found;
}

/** schema.org offers.availability ("InStock" or a schema.org URL) → the
 * feed's status vocabulary. Unknown/absent values stay "on_sale" — the page
 * is in the venue's *upcoming* sitemap, so on sale is the safe default. */
function mapStandupTixStatus(node) {
  const eventStatus = String((node && node.eventStatus) || "");
  if (/EventCancelled/i.test(eventStatus)) return "cancelled";
  if (/EventPostponed/i.test(eventStatus)) return "postponed";
  if (/EventRescheduled/i.test(eventStatus)) return "rescheduled";
  const offers = node && node.offers;
  const availability = String(
    (Array.isArray(offers) ? offers[0] && offers[0].availability : offers && offers.availability) || ""
  );
  if (/SoldOut|OutOfStock|Discontinued/i.test(availability)) return "off_sale";
  return "on_sale";
}

function normalizeStandupTix(node, pageUrl, venueCfg) {
  // startDate arrives with the venue's own tz offset ("2026-08-14T21:00:00
  // -05:00"), so the leading date/time substrings ARE local wall-clock —
  // exactly what the feed stores (same treatment as Eventbrite's start.local).
  const startRaw = String(node.startDate || "");
  const dm = startRaw.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/);
  const dateStr = dm ? dm[1] : (startRaw.slice(0, 10) || null);
  const timeRaw = dm ? dm[2] : null;

  const location = node.location && typeof node.location === "object" ? node.location : {};
  const address = location.address && typeof location.address === "object" ? location.address : {};
  const venue = venueCfg.forceVenue
    ? venueCfg.forceVenue
    : normalizeVenueName(location.name || venueCfg.name || "Unknown Venue");

  const offers = Array.isArray(node.offers) ? node.offers[0] || {} : node.offers || {};
  const toNum = (v) => {
    if (v === null || v === undefined || typeof v === "object") return null;
    const n = parseFloat(String(v).replace(/[^0-9.]/g, ""));
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const priceMin = toNum(offers.price) ?? toNum(offers.lowPrice);
  const priceMax = toNum(offers.highPrice) ?? priceMin;

  // StandupTix emits site-RELATIVE asset paths in the JSON-LD ("/img/shows/
  // ...-large-thumb.png"). The front-end and WP plugin only render http(s)
  // URLs (isSafeHttpUrl), so resolve everything against the event page's URL
  // — absolute URLs pass through new URL() unchanged.
  const resolveUrl = (u) => {
    if (typeof u !== "string" || !u.trim()) return null;
    try {
      const abs = new URL(u.trim(), pageUrl).toString();
      return /^https?:\/\//i.test(abs) ? abs : null;
    } catch (e) {
      return null;
    }
  };
  const image = resolveUrl(
    Array.isArray(node.image) ? node.image.find((i) => typeof i === "string") : node.image
  );
  const description = typeof node.description === "string" && node.description.trim()
    ? node.description.trim()
    : null;

  return {
    id: makeId(node.name, dateStr, venue),
    name: String(node.name).trim() || "Untitled Event",
    venue,
    venue_state: address.addressRegion || null,
    venue_city: address.addressLocality || null,
    date: dateStr,
    time: formatTime(timeRaw),
    day_of_week: dateStr ? getDayOfWeek(dateStr) : null,
    price_min: priceMin,
    price_max: priceMax,
    currency: offers.priceCurrency || "USD",
    // Structured data from the venue's own ticketing platform = face value,
    // same semantics as the API sources (not a fee-inclusive "page" scrape).
    price_source: priceMin !== null ? "api" : null,
    ticket_url: resolveUrl(offers.url) || pageUrl,
    image_url: image,
    source: "standuptix",
    age_restriction: null,
    status: mapStandupTixStatus(node),
    description,
    last_updated: new Date().toISOString(),
  };
}

/** fetchPage with retries for the one-per-venue sitemap request. Event-page
 * fetches stay single-shot (a per-event miss is skipped and recovered on the
 * next scheduled run), but a transient failure on the sitemap itself would
 * wipe the venue's whole feed — worth three attempts. */
async function fetchPageWithRetries(url, retries = 3) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) {
      const wait = attempt * 2000;
      console.log(`  [StandupTix] Retrying in ${wait / 1000}s...`);
      await sleep(wait);
    }
    try {
      return await fetchPage(url);
    } catch (err) {
      lastErr = err;
      console.log(`  [StandupTix] Fetch failed for ${url}: ${err.message}`);
    }
  }
  throw lastErr;
}

async function fetchStandupTix(configOverride) {
  const config = configOverride || loadStandupTixConfig();
  if (config.venues.length === 0) {
    console.log("[StandupTix] No enabled venues configured — skipping.");
    return [];
  }

  console.log(`[StandupTix] Harvesting ${config.venues.length} venue site(s)...`);
  const events = [];
  // Same partial-publish stance as the Eventbrite per-organizer guard: if a
  // venue's sitemap can't be fetched at all, fail the run rather than
  // silently publishing a feed missing that venue. Per-EVENT failures below
  // are tolerated — one bad page shouldn't hide the other ~69 shows.
  const failedVenues = [];

  // Page cache keyed by URL: { lastmod, node }. A page is only re-fetched
  // when it's new, its sitemap lastmod moved, or its show starts within
  // STANDUPTIX_REFRESH_DAYS (near-term freshness guard) — this is what keeps
  // the harvest minutes instead of tens of minutes: with Crawl-Delay: 3 the
  // full ~330-page crawl alone costs ~17 minutes of mandatory sleeping.
  // The raw JSON-LD node is cached (not the normalized event) so
  // normalizeStandupTix() changes take effect without a re-fetch.
  let pageCache = { pages: {} };
  try {
    const rawCache = JSON.parse(fs.readFileSync(STANDUPTIX_CACHE_PATH, "utf8"));
    if (rawCache && typeof rawCache.pages === "object") pageCache = rawCache;
  } catch (e) {
    // Cold cache — full crawl this run.
  }
  const refreshCutoff = new Date();
  refreshCutoff.setDate(refreshCutoff.getDate() + STANDUPTIX_REFRESH_DAYS);
  const seenUrls = new Set();
  let cacheStats = { fetched: 0, hits: 0, nearTermRefresh: 0 };

  for (const venueCfg of config.venues) {
    const sitemapUrl = `${venueCfg.baseUrl}/site-maps/upcoming-events`;
    let entries;
    try {
      const xml = await fetchPageWithRetries(sitemapUrl);
      entries = parseSitemapEntries(xml);
    } catch (err) {
      console.error(`[StandupTix] Sitemap fetch failed for ${venueCfg.name}: ${err.message}`);
      failedVenues.push(venueCfg.name);
      continue;
    }
    // Identical URLs can repeat in the sitemap; slug VARIANTS of the same
    // show (e.g. "...-the-riot-houston" and timestamp-suffixed copies) can't
    // be told apart by URL — those are folded below by the JSON-LD
    // name+startDate key after each page is read.
    const byUrl = new Map();
    for (const e of entries) if (!byUrl.has(e.url)) byUrl.set(e.url, e);
    const urls = Array.from(byUrl.keys());
    console.log(`[StandupTix] ${venueCfg.name}: ${urls.length} event page(s) in sitemap.`);

    // Key: normalized name + full startDate (offset included). The sitemap
    // lists the same show under several slugs; every variant carries the
    // same JSON-LD, so this collapses them while keeping two same-named
    // shows at different times distinct.
    const byShow = new Map();
    let skipped = 0;
    for (const url of urls) {
      seenUrls.add(url);
      const sitemapLastmod = byUrl.get(url).lastmod;
      const cached = pageCache.pages[url];

      // Cache hit: same lastmod, and the show isn't near-term.
      let node = null;
      if (cached && cached.node && sitemapLastmod && cached.lastmod === sitemapLastmod) {
        const start = Date.parse(cached.node.startDate || "");
        if (!isNaN(start) && start > refreshCutoff.getTime()) {
          node = cached.node;
          cacheStats.hits++;
        } else {
          cacheStats.nearTermRefresh++;
        }
      }

      if (!node) {
        await sleep(STANDUPTIX_PAGE_DELAY_MS);
        try {
          const html = await fetchPage(url);
          node = pickEventJsonLd(html);
          cacheStats.fetched++;
        } catch (err) {
          if (cached && cached.node) {
            // Transient page failure with a cached copy — serve stale rather
            // than dropping the show from the feed.
            console.warn(`  [StandupTix] Page fetch failed, using cached copy: ${url} (${err.message})`);
            node = cached.node;
          } else {
            console.warn(`  [StandupTix] Page fetch failed, skipping: ${url} (${err.message})`);
            skipped++;
            continue;
          }
        }
        if (node) {
          pageCache.pages[url] = { lastmod: sitemapLastmod || null, node };
        }
      }
      if (!node) {
        console.warn(`  [StandupTix] No Event JSON-LD on ${url} — skipping.`);
        delete pageCache.pages[url];
        skipped++;
        continue;
      }
      const ev = normalizeStandupTix(node, url, venueCfg);
      if (!ev.date) {
        console.warn(`  [StandupTix] Unparseable startDate "${node.startDate}" on ${url} — skipping.`);
        skipped++;
        continue;
      }
      const key =
        String(ev.name).toLowerCase().replace(/[^a-z0-9]/g, "") + "|" + String(node.startDate);
      const existing = byShow.get(key);
      if (!existing) {
        byShow.set(key, ev);
      } else {
        // Duplicate slug of the same show — keep the fuller record.
        const winner = mergePreferenceScore(ev) > mergePreferenceScore(existing) ? ev : existing;
        const loser = winner === ev ? existing : ev;
        backfillEvent(winner, loser);
        byShow.set(key, winner);
      }
    }

    const venueEvents = Array.from(byShow.values());
    console.log(
      `[StandupTix] ${venueCfg.name}: ${venueEvents.length} unique event(s)` +
        (urls.length - venueEvents.length - skipped > 0
          ? ` (${urls.length - venueEvents.length - skipped} duplicate listing(s) folded)`
          : "") +
        (skipped > 0 ? `, ${skipped} page(s) skipped` : "") +
        "."
    );
    events.push(...venueEvents);
  }

  if (failedVenues.length > 0) {
    throw new Error(
      `[StandupTix] ${failedVenues.length}/${config.venues.length} venue sitemap ` +
        `fetch(es) failed after retries: ${failedVenues.join(", ")}. ` +
        `Refusing to publish a partial StandupTix feed — keeping last good data.`
    );
  }

  // Prune pages that left every sitemap (past shows), then persist. Only
  // reached on full success — a failed venue above throws first, so its
  // cached pages are never pruned by a run that couldn't see its sitemap.
  for (const url of Object.keys(pageCache.pages)) {
    if (!seenUrls.has(url)) delete pageCache.pages[url];
  }
  try {
    fs.writeFileSync(STANDUPTIX_CACHE_PATH, JSON.stringify(pageCache, null, 2) + "\n");
  } catch (e) {
    console.warn(`[StandupTix] Could not write page cache: ${e.message}`);
  }
  console.log(
    `[StandupTix] Pages: ${cacheStats.fetched} fetched, ${cacheStats.hits} cache hits, ` +
      `${cacheStats.nearTermRefresh} near-term refreshes (cache: ${Object.keys(pageCache.pages).length} pages)`
  );

  // Same date window the API sources request server-side: from the start of
  // today (Central) through MAX_DAYS_AHEAD. The upcoming-events sitemap can
  // reach further out than the feed publishes.
  const now = new Date();
  const endDate = new Date(now);
  endDate.setDate(endDate.getDate() + MAX_DAYS_AHEAD);
  const minDay = centralDay(now);
  const maxDay = centralDay(endDate);
  const inWindow = events.filter((e) => e.date >= minDay && e.date <= maxDay);
  if (inWindow.length < events.length) {
    console.log(`[StandupTix] ${events.length - inWindow.length} event(s) outside the ${MAX_DAYS_AHEAD}-day window dropped.`);
  }

  console.log(`[StandupTix] Total: ${inWindow.length} events.`);
  return inWindow;
}

// ---------------------------------------------------------------------------
// Don't Tell Comedy (config/donttellcomedy.json)
//
// DTC produces secret-location pop-up shows. No API and no JSON-LD, but the
// city page (/cities/{slug}/) is server-rendered with machine-readable
// hooks the site's own filter script relies on:
//
//   <div class="card ..." data-show-date="2026-08-15" ...>
//     ... Houston - Katy, TX ...            (area line; venue stays secret)
//     <span class="badge ...">21+</span>
//     <a href="/shows/houston-20217/" data-show-slug="houston-20217">
//       Buy 7:00 PM Tickets</a>             (one button per showtime)
//
// Each show's own page (/shows/{slug}/) carries the checkout select —
//   <option data-remaining="66" ...> 7:00 PM - General Admission ($27) —
// plus og:image / og:description, so a second fetch per show recovers
// price, seat availability, image, and description. This is attribute-level
// HTML parsing (more fragile than JSON-LD): if DTC redesigns, the card
// parser returns 0 events, the run logs it loudly, and the source-collapse
// guard in main() keeps the last good feed.
//
// DTC's robots.txt allows crawling with no Crawl-Delay; fetches are spaced
// DONTTELL_PAGE_DELAY_MS apart anyway (~12 show pages per run).
// ---------------------------------------------------------------------------

const DONTTELL_PAGE_DELAY_MS = Number(process.env.DONTTELL_PAGE_DELAY_MS ?? 1000);

function loadDontTellConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(DONTTELL_JSON_PATH, "utf8"));
    return {
      cities: (Array.isArray(raw.cities) ? raw.cities : [])
        .filter((c) => c && c.enabled !== false && c.slug)
        .map((c) => ({
          slug: String(c.slug).trim(),
          label: String(c.label || "Don't Tell Comedy").trim(),
          venue: String(c.venue || "Don't Tell Comedy (Secret Location)").trim(),
        })),
    };
  } catch (err) {
    console.warn(`Could not load ${DONTTELL_JSON_PATH}: ${err.message} — Don't Tell Comedy skipped.`);
    return { cities: [] };
  }
}

/**
 * Show cards from a DTC city page. Returns one entry per SHOWTIME:
 * {date, area, slug, time, ageRestriction, cardImage}. A card can carry two
 * Buy buttons (early/late show, distinct slugs), and every button appears
 * twice in the markup (desktop + mobile layouts) — deduped by slug.
 */
function parseDontTellCityPage(html) {
  const shows = [];
  const cardRe = /data-show-date="(\d{4}-\d{2}-\d{2})"/g;
  const cardStarts = [];
  let m;
  while ((m = cardRe.exec(html)) !== null) cardStarts.push({ date: m[1], index: m.index });

  for (let i = 0; i < cardStarts.length; i++) {
    const seg = html.slice(cardStarts[i].index, cardStarts[i + 1] ? cardStarts[i + 1].index : html.length);
    const date = cardStarts[i].date;

    // "Houston - Katy, TX" / "Houston - Rice Village" → area after the dash.
    const areaMatch = seg.match(/class="font-weight-bold mb-2">\s*([^<]+?)\s*</);
    let area = areaMatch ? areaMatch[1].trim() : null;
    let state = null;
    if (area) {
      const dash = area.indexOf(" - ");
      if (dash !== -1) area = area.slice(dash + 3).trim();
      const st = area.match(/,\s*([A-Z]{2})$/);
      if (st) {
        state = st[1];
        area = area.replace(/,\s*[A-Z]{2}$/, "").trim();
      }
    }

    const badges = [...seg.matchAll(/badge badge-secondary">\s*([^<]+?)\s*<\/span>/g)].map((b) => b[1].trim());
    const ageRestriction = badges.find((b) => /^\d{1,2}\+$/.test(b)) || null;

    const imgMatch = seg.match(/<img\s+src="\s*(https?:\/\/[^"]+)"/);
    const cardImage = imgMatch ? imgMatch[1].trim() : null;

    const seen = new Set();
    for (const btn of seg.matchAll(
      /data-show-slug="([a-z0-9-]+)"[^>]*>\s*Buy\s+(\d{1,2}:\d{2}\s*[AP]M)\s+Tickets/gi
    )) {
      const slug = btn[1];
      if (seen.has(slug)) continue;
      seen.add(slug);
      shows.push({ date, area, state, slug, time: btn[2].toUpperCase().replace(/\s+/, " "), ageRestriction, cardImage });
    }
  }
  return shows;
}

/**
 * Price / availability / image / description from a DTC show page.
 * The checkout <option>s look like " 7:00 PM - General Admission ($27) "
 * with data-remaining="66"; a page whose every option has remaining 0 is
 * sold out. Returns nulls for anything it can't find — the caller keeps
 * the event either way.
 */
function parseDontTellShowPage(html) {
  const prices = [];
  let anyRemaining = null;
  for (const opt of html.matchAll(/<option\b[^>]*>([^<]*\(\$\s?(\d{1,3}(?:\.\d{2})?)\)[^<]*)<\/option>/gi)) {
    const p = parseFloat(opt[2]);
    if (Number.isFinite(p) && p > 0 && p < 5000) prices.push(p);
  }
  for (const rem of html.matchAll(/data-remaining="(\d+)"/g)) {
    const n = parseInt(rem[1], 10);
    anyRemaining = anyRemaining === null ? n > 0 : anyRemaining || n > 0;
  }
  const ogAll = (prop) => {
    const out = [];
    const re = new RegExp(
      `<meta[^>]*(?:property="og:${prop}"[^>]*content="([^"]+)"|content="([^"]+)"[^>]*property="og:${prop}")`,
      "g"
    );
    let mm;
    while ((mm = re.exec(html)) !== null) out.push((mm[1] || mm[2]).trim());
    return out;
  };
  // The base template emits a site-logo og:image before the show-specific
  // photo; real show art lives on DTC's Cloudinary CDN — prefer that, and
  // return null otherwise so the caller falls back to the city-card image
  // (also Cloudinary) instead of publishing the logo.
  const image = ogAll("image").find((u) => /cloudinary/i.test(u)) || null;
  return {
    priceMin: prices.length ? Math.min(...prices) : null,
    priceMax: prices.length ? Math.max(...prices) : null,
    soldOut: anyRemaining === false,
    image,
    description: ogAll("description")[0] || null,
  };
}

async function fetchDontTell(configOverride) {
  const config = configOverride || loadDontTellConfig();
  if (config.cities.length === 0) {
    console.log("[DontTell] No enabled cities configured — skipping.");
    return [];
  }

  const BASE = "https://www.donttellcomedy.com";
  console.log(`[DontTell] Harvesting ${config.cities.length} city page(s)...`);
  const events = [];
  const failedCities = [];

  for (const city of config.cities) {
    let cards;
    try {
      const html = await fetchPageWithRetries(`${BASE}/cities/${city.slug}/`);
      cards = parseDontTellCityPage(html);
    } catch (err) {
      console.error(`[DontTell] City page fetch failed for ${city.slug}: ${err.message}`);
      failedCities.push(city.slug);
      continue;
    }
    if (cards.length === 0) {
      // Zero cards on a page that fetched fine = the markup changed out from
      // under the parser. Treat like a fetch failure so the run refuses to
      // silently publish a feed missing this source.
      console.error(`[DontTell] ${city.slug}: page fetched but 0 show cards parsed — markup change?`);
      failedCities.push(city.slug);
      continue;
    }
    console.log(`[DontTell] ${city.slug}: ${cards.length} showtime(s) on the city page.`);

    for (const card of cards) {
      const ticketUrl = `${BASE}/shows/${card.slug}/`;
      // Second fetch per show for price/availability/art. A miss here is
      // tolerated — the card alone is a valid (price-TBA) listing.
      let detail = { priceMin: null, priceMax: null, soldOut: false, image: null, description: null };
      await sleep(DONTTELL_PAGE_DELAY_MS);
      try {
        detail = parseDontTellShowPage(await fetchPage(ticketUrl));
      } catch (err) {
        console.warn(`  [DontTell] Show page fetch failed (${card.slug}): ${err.message} — keeping card data only.`);
      }

      const area = card.area || "Secret Location";
      // Time in the name on purpose: the dedupe id hashes name|date|venue,
      // and the same area hosts early+late shows on one date.
      const name = `${city.label}: ${area} (${card.time} Show)`;
      events.push({
        id: makeId(name, card.date, city.venue),
        name,
        venue: city.venue,
        venue_state: card.state || null,
        venue_city: area,
        date: card.date,
        time: card.time,
        day_of_week: getDayOfWeek(card.date),
        price_min: detail.priceMin,
        price_max: detail.priceMax !== null ? detail.priceMax : detail.priceMin,
        currency: "USD",
        price_source: detail.priceMin !== null ? "api" : null,
        ticket_url: ticketUrl,
        image_url: detail.image || card.cardImage,
        source: "donttellcomedy",
        age_restriction: card.ageRestriction,
        status: detail.soldOut ? "off_sale" : "on_sale",
        description: detail.description,
        last_updated: new Date().toISOString(),
      });
    }
  }

  if (failedCities.length > 0) {
    throw new Error(
      `[DontTell] ${failedCities.length}/${config.cities.length} city ` +
        `harvest(s) failed: ${failedCities.join(", ")}. ` +
        `Refusing to publish a partial Don't Tell Comedy feed — keeping last good data.`
    );
  }

  // Same publish window as every other source.
  const now = new Date();
  const endDate = new Date(now);
  endDate.setDate(endDate.getDate() + MAX_DAYS_AHEAD);
  const minDay = centralDay(now);
  const maxDay = centralDay(endDate);
  const inWindow = events.filter((e) => e.date >= minDay && e.date <= maxDay);
  if (inWindow.length < events.length) {
    console.log(`[DontTell] ${events.length - inWindow.length} event(s) outside the ${MAX_DAYS_AHEAD}-day window dropped.`);
  }

  console.log(`[DontTell] Total: ${inWindow.length} events.`);
  return inWindow;
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

/** Calendar day ("YYYY-MM-DD") of a Date in America/Chicago. */
function centralDay(d) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

/**
 * The UTC instant of midnight (start of day) in America/Chicago for the
 * Central calendar day containing `d`. Central is UTC-5 (CDT) or UTC-6
 * (CST); try both candidate instants and keep the one that is actually
 * 00:00 in Chicago — DST transitions happen at 2am, so Central midnight
 * always exists and exactly one candidate matches.
 */
function centralStartOfDayUTC(d) {
  const day = centralDay(d);
  for (const offset of ["-05:00", "-06:00"]) {
    const candidate = new Date(`${day}T00:00:00${offset}`);
    const hour = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Chicago",
      hour: "2-digit",
      hourCycle: "h23",
    }).format(candidate);
    if (centralDay(candidate) === day && hour === "00") return candidate;
  }
  // Unreachable, but never let a TZ-library surprise kill the fetch.
  return new Date(`${day}T00:00:00-06:00`);
}

// The same physical venue arrives under different names per source —
// Ticketmaster says "Houston Improv" while the club's ticketweb/Eventbrite
// listings say "Improv Comedy Club- Houston". The venue is part of the
// dedupe hash (makeId), so without normalization the same show appears
// twice on the site and the venue filter splits into two entries.
// Keys are lowercased with whitespace collapsed.
const VENUE_ALIASES = {
  "improv comedy club- houston": "Houston Improv",
  "improv comedy club - houston": "Houston Improv",
  "improv comedy club-houston": "Houston Improv",
  "improv comedy club houston": "Houston Improv",
  "houston improv comedy club": "Houston Improv",
  "the houston improv": "Houston Improv",
  // The Riot's Eventbrite listings carry the old "Upstairs at Rudyards"
  // location string; both point at 2010 Waugh Dr. Without this alias the
  // venue filter splits into two entries and dedupe misses collisions.
  // NOTE: "Stages" is a genuinely different venue The Riot produces shows
  // at — do NOT alias it here.
  "the riot comedy club upstairs at rudyards": "The Riot Comedy Club",
  "the riot comedy club upstairs at rudyard's": "The Riot Comedy Club",
  // Eventbrite ships this room with no venue name at all, just its street
  // address, so 12 listings told a customer to go to "1008 Prairie St".
  // The club's own event titles ("Friday Night Comedy at The Pink Flamingo")
  // and its Eventbrite organizer page both confirm the name.
  "1008 prairie st": "The Pink Flamingo Comedy Club",
  "1008 prairie": "The Pink Flamingo Comedy Club",
  "1008 prairie street": "The Pink Flamingo Comedy Club",
  "the pink flamingo": "The Pink Flamingo Comedy Club",
  "pink flamingo comedy club": "The Pink Flamingo Comedy Club",
};

// Merge venue aliases from config/venues.json — the single source of truth
// for venue data (also consumed by the WP plugin and the page-sync script).
// Non-fatal on failure; the hardcoded aliases above still apply.
try {
  const venuesConfig = JSON.parse(
    fs.readFileSync(path.join(OUTPUT_DIR, "config", "venues.json"), "utf8")
  );
  for (const v of venuesConfig.venues || []) {
    if (!v || !v.name) continue;
    for (const alias of v.aliases || []) {
      VENUE_ALIASES[String(alias).toLowerCase().replace(/\s+/g, " ").trim()] = v.name;
    }
  }
} catch (err) {
  console.warn(`Could not merge venue aliases from config/venues.json: ${err.message}`);
}

function normalizeVenueName(name) {
  if (!name) return name;
  // Collapse whitespace and trim the returned name too — Ticketmaster has
  // shipped venues like "White Oak Music Hall - Upstairs " (trailing space),
  // which otherwise survives into events.json and splits the venue filter.
  const cleaned = String(name).replace(/\s+/g, " ").trim();
  return VENUE_ALIASES[cleaned.toLowerCase()] || cleaned;
}

function makeId(name, date, venue) {
  // Strip punctuation/whitespace from the name before hashing so the same show
  // from two sources doesn't survive as two events. Ticketmaster and Eventbrite
  // spell headliners differently ("DL Hughley" vs "D. L. Hughley"), and without
  // this the dedupe hash differs and the same show is listed twice — on the
  // site and in the weekly hero. This mirrors what VENUE_ALIASES already does
  // for the venue half of the key. Only collapses punctuation/spacing/case;
  // genuinely different names still differ in letters, so distinct shows at the
  // same venue+date are never merged.
  const nameKey = (name || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const raw = `${nameKey}|${date || ""}|${(venue || "").toLowerCase().trim()}`;
  return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

function getDayOfWeek(dateStr) {
  const days = [
    "Sunday", "Monday", "Tuesday", "Wednesday",
    "Thursday", "Friday", "Saturday",
  ];
  const d = new Date(dateStr + "T12:00:00");
  return days[d.getDay()];
}

function formatTime(timeStr) {
  if (!timeStr) return null;
  // timeStr may be "HH:MM:SS" or "HH:MM"
  const parts = timeStr.split(":");
  let h = parseInt(parts[0], 10);
  const m = parts[1] || "00";
  const ampm = h >= 12 ? "PM" : "AM";
  if (h === 0) h = 12;
  else if (h > 12) h -= 12;
  return `${h}:${m} ${ampm}`;
}

/** "8:00 PM" → minutes since midnight. String compares put "10:00 PM"
 * before "8:00 PM"; missing/unparseable times sort last. */
function timeToMinutes(t) {
  if (!t) return 24 * 60 + 1;
  const m = String(t).match(/(\d{1,2}):(\d{2})\s*(AM|PM)/i);
  if (!m) return 24 * 60 + 1;
  let h = parseInt(m[1], 10) % 12;
  if (/pm/i.test(m[3])) h += 12;
  return h * 60 + parseInt(m[2], 10);
}

/**
 * Id for the 2nd, 3rd... performance of the same show on the same night.
 * The first (earliest) performance keeps makeId() so every ledger keyed on
 * the old ids (seen-announcements, show-tags, price cache) stays valid.
 */
function makePerformanceId(seriesId, ordinal) {
  return crypto
    .createHash("sha256")
    .update(`${seriesId}|show${ordinal}`)
    .digest("hex")
    .slice(0, 16);
}

/** Collapse listings of ONE performance into the best record. */
function mergeSamePerformance(listings) {
  let winner = listings[0];
  for (let i = 1; i < listings.length; i++) {
    const ev = listings[i];
    // Keep the record with more/better data as the winner, then backfill
    // any fields it's missing from the loser (same as the fuzzy pass) —
    // previously the loser's fields were simply discarded, so a TM listing
    // with a price could lose it to an EB duplicate with a better image.
    const next = mergePreferenceScore(ev) > mergePreferenceScore(winner) ? ev : winner;
    const loser = next === ev ? winner : ev;
    backfillEvent(next, loser);
    winner = next;
  }
  return winner;
}

function deduplicateEvents(events) {
  // makeId() hashes name + date + venue, with no start time. That is right
  // for matching one show across vendors, but it also gave the 7 PM and the
  // 9 PM show of the same act one id, and this pass then kept only one of
  // them (14 late shows at The Riot were missing from the site when this was
  // found, 2026-12-28). So: listings sharing an id are split into
  // performances by start time first, and only listings of the SAME
  // performance are merged.
  const groups = new Map();
  for (const ev of events) {
    if (!groups.has(ev.id)) groups.set(ev.id, []);
    groups.get(ev.id).push(ev);
  }

  const MISSING_TIME = 24 * 60 + 1; // timeToMinutes() sentinel
  const out = [];
  let extraPerformances = 0;
  for (const [seriesId, group] of groups) {
    if (group.length === 1) {
      out.push(group[0]);
      continue;
    }
    const timed = group
      .filter((e) => timeToMinutes(e.time) !== MISSING_TIME)
      .sort(
        (a, b) =>
          timeToMinutes(a.time) - timeToMinutes(b.time) ||
          String(a.ticket_url || "").localeCompare(String(b.ticket_url || ""))
      );
    const untimed = group.filter((e) => timeToMinutes(e.time) === MISSING_TIME);

    // Start times within FUZZY_TIME_WINDOW_MIN of the first listing in a
    // slot are the same performance (TM lists showtime, EB lists doors).
    const slots = [];
    for (const ev of timed) {
      const t = timeToMinutes(ev.time);
      const last = slots[slots.length - 1];
      if (last && t - last.start <= FUZZY_TIME_WINDOW_MIN) last.listings.push(ev);
      else slots.push({ start: t, listings: [ev] });
    }
    // A listing with no time can't be placed on a two-show night. Fold it
    // into the first performance rather than publish a phantom extra show.
    if (slots.length === 0) slots.push({ start: MISSING_TIME, listings: [] });
    slots[0].listings.push(...untimed);

    slots.forEach((slot, i) => {
      const merged = mergeSamePerformance(slot.listings);
      if (i > 0) {
        merged.series_id = seriesId;
        merged.id = makePerformanceId(seriesId, i + 1);
        extraPerformances++;
        console.log(
          `  [dedupe] kept separate performance: "${merged.name}" @ ${merged.venue} ` +
            `${merged.date} ${merged.time}`
        );
      }
      out.push(merged);
    });
  }
  if (extraPerformances > 0) {
    console.log(`Dedup kept ${extraPerformances} additional same-night performance(s).`);
  }
  return out;
}

function scoreCompleteness(ev) {
  let s = 0;
  if (ev.image_url) s++;
  if (ev.price_min !== null) s++;
  if (ev.description) s++;
  if (ev.ticket_url) s++;
  if (ev.time) s++;
  return s;
}

// ---------------------------------------------------------------------------
// Fuzzy deduplication (second pass)
//
// The exact-hash dedup above only merges events whose normalized
// name|date|venue match exactly. The same show frequently arrives with
// VARIANT TITLES — e.g. Ticketmaster's geo search returns "Alfred Robles"
// (ticketmaster.com listing) while the Houston Improv venue query returns
// "Alfred Robles: Vatos with Gatos Tour" (ticketweb.com listing), same
// venue, same date, same start time. This pass buckets events by normalized
// venue + date + start time and merges pairs whose titles are similar
// (token-Jaccard ≥ 0.8) or where one title's tokens are a subset of the
// other's (the tour-subtitle case above).
// ---------------------------------------------------------------------------

function titleTokens(name) {
  return new Set(
    String(name || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim()
      .split(/\s+/)
      .filter(Boolean)
  );
}

const TITLE_SIMILARITY_THRESHOLD = 0.8;

function titlesLookLikeSameShow(nameA, nameB) {
  const a = titleTokens(nameA);
  const b = titleTokens(nameB);
  if (a.size === 0 || b.size === 0) return false;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  const union = a.size + b.size - inter;
  const jaccard = inter / union;
  if (jaccard >= TITLE_SIMILARITY_THRESHOLD) return true;
  // Containment: "alfred robles" ⊂ "alfred robles vatos with gatos tour".
  // Require the contained title to have ≥2 tokens so a single generic word
  // ("comedy") can't swallow an unrelated show in the same room.
  const smaller = a.size <= b.size ? a : b;
  if (smaller.size >= 2 && inter === smaller.size) return true;
  return false;
}

// Vendors we can append affiliate params to (see the WP plugin) — a listing
// on one of these hosts beats the same show's ticketweb/universe mirror.
const PREFERRED_TICKET_HOSTS = /(^|\.)(ticketmaster\.com|eventbrite\.com|livenation\.com)$/i;

function ticketHost(url) {
  const m = String(url || "").match(/^https?:\/\/([^/?#]+)/i);
  return m ? m[1].toLowerCase() : "";
}

function mergePreferenceScore(ev) {
  let s = scoreCompleteness(ev);
  // Real price data trumps "Price TBA" — weight it above everything else.
  if (ev.price_min !== null && ev.price_min !== undefined) s += 10;
  if (PREFERRED_TICKET_HOSTS.test(ticketHost(ev.ticket_url))) s += 5;
  return s;
}

/** Copy any fields the winner is missing from the record being dropped. */
function backfillEvent(winner, loser) {
  if (winner.price_min === null || winner.price_min === undefined) {
    winner.price_min = loser.price_min;
    winner.price_max = loser.price_max;
    winner.currency = loser.currency || winner.currency;
    if (loser.price_min !== null && loser.price_min !== undefined) {
      winner.price_source = loser.price_source || "api";
    }
  }
  if (
    (!winner.image_url || isTmPlaceholderImage(winner.image_url)) &&
    loser.image_url &&
    !isTmPlaceholderImage(loser.image_url)
  ) {
    winner.image_url = loser.image_url;
  } else if (!winner.image_url) {
    winner.image_url = loser.image_url;
  }
  if (!winner.description) winner.description = loser.description;
  if (!winner.ticket_url) winner.ticket_url = loser.ticket_url;
  if (!winner.time) winner.time = loser.time;
  if (!winner.age_restriction) winner.age_restriction = loser.age_restriction;
  if (!winner.genre) winner.genre = loser.genre;
  // Keep the TM id so the price-detail pass can still try the winner.
  if (!winner._tmId && loser._tmId) winner._tmId = loser._tmId;
}

// Two listings of the same show can disagree on start time — TM lists the
// showtime ("7:30 PM") while EB lists doors ("7:00 PM"). Treat times within
// this window as the same slot; a typical early/late double-header is 2h+
// apart so 60 minutes can't bridge two genuinely different shows.
const FUZZY_TIME_WINDOW_MIN = 60;

/** Times-of-day mentioned in a title (e.g. "5PM Show"), as minutes. */
function titleTimeTokens(name) {
  const tokens = new Set();
  const re = /\b(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)\b/gi;
  let m;
  while ((m = re.exec(String(name || ""))) !== null) {
    let h = parseInt(m[1], 10) % 12;
    if (/^p/i.test(m[3])) h += 12;
    tokens.add(h * 60 + (m[2] ? parseInt(m[2], 10) : 0));
  }
  return tokens;
}

/** True when both titles name times and they differ — "5PM Show" vs
 * "7PM Show" is two separate shows even if the titles otherwise match. */
function conflictingTitleTimes(nameA, nameB) {
  const a = titleTimeTokens(nameA);
  const b = titleTimeTokens(nameB);
  if (a.size === 0 || b.size === 0) return false;
  if (a.size !== b.size) return true;
  for (const t of a) if (!b.has(t)) return true;
  return false;
}

function fuzzyDeduplicateEvents(events) {
  // Bucket by venue + date only. Bucketing on the exact time string meant a
  // TM "7:30 PM" and EB "7:00 PM" (doors) listing of the same show were
  // never even compared; the ±FUZZY_TIME_WINDOW_MIN check below replaces
  // the exact-time equality.
  const buckets = new Map();
  for (const ev of events) {
    const venueKey = String(ev.venue || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
    const key = `${venueKey}|${ev.date || ""}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(ev);
  }

  const MISSING_TIME = 24 * 60 + 1; // timeToMinutes() sentinel
  const dropped = new Set();
  for (const group of buckets.values()) {
    if (group.length < 2) continue;
    for (let i = 0; i < group.length; i++) {
      if (dropped.has(group[i].id)) continue;
      for (let j = i + 1; j < group.length; j++) {
        const a = group[i];
        const b = group[j];
        if (dropped.has(b.id)) continue;
        // Same slot? Merge when both start times are known and within the
        // window, or both are unknown. One-known/one-unknown stays split:
        // on a two-show night we can't tell which show the timeless
        // listing belongs to.
        const ta = timeToMinutes(a.time);
        const tb = timeToMinutes(b.time);
        const bothKnown = ta !== MISSING_TIME && tb !== MISSING_TIME;
        const bothUnknown = ta === MISSING_TIME && tb === MISSING_TIME;
        if (!(bothUnknown || (bothKnown && Math.abs(ta - tb) <= FUZZY_TIME_WINDOW_MIN))) {
          continue;
        }
        // "5PM Show" vs "7PM Show": explicit conflicting times in the
        // titles mean two different shows in the same room.
        if (conflictingTitleTimes(a.name, b.name)) continue;
        if (!titlesLookLikeSameShow(a.name, b.name)) continue;
        const winner = mergePreferenceScore(b) > mergePreferenceScore(a) ? b : a;
        const loser = winner === a ? b : a;
        backfillEvent(winner, loser);
        dropped.add(loser.id);
        console.log(
          `  [fuzzy-dedupe] "${loser.name}" (${loser.source}) merged into ` +
            `"${winner.name}" (${winner.source}) @ ${winner.venue} ${winner.date} ${winner.time || ""}`
        );
        // If the loser was slot i, the winner (slot j) keeps comparing.
        if (loser === a) break;
      }
    }
  }

  if (dropped.size > 0) {
    console.log(`Fuzzy dedup merged ${dropped.size} variant-title listing(s).`);
  }
  return events.filter((e) => !dropped.has(e.id));
}

// ---------------------------------------------------------------------------
// Relevance filtering (config/filters.json)
//
// The site should list ONLY comedy events in the Houston metro. The
// Ticketmaster comedy search reaches 100 miles (Beaumont) and the Eventbrite
// organizer feeds include everything a venue publishes (karaoke, dance
// parties, music tours). Rules live in config/filters.json so they're easy
// to edit without touching code; every excluded event is logged to
// excluded-events.json for false-positive auditing.
// ---------------------------------------------------------------------------

function loadRelevanceFilters() {
  try {
    const raw = JSON.parse(fs.readFileSync(FILTERS_JSON_PATH, "utf8"));
    const lc = (arr) => (Array.isArray(arr) ? arr.map((s) => String(s).toLowerCase().trim()).filter(Boolean) : []);
    return {
      venueBlocklist: lc(raw.venue_blocklist),
      cityBlocklist: lc(raw.city_blocklist),
      titleBlocklist: lc(raw.title_blocklist),
      artistBlocklist: lc(raw.artist_blocklist),
      genreBlocklist: lc(raw.genre_blocklist),
      titleAllowlist: lc(raw.title_allowlist),
    };
  } catch (err) {
    console.warn(`Could not load ${FILTERS_JSON_PATH}: ${err.message} — relevance filtering skipped.`);
    return null;
  }
}

/**
 * Returns a human-readable exclusion reason, or null if the event should be
 * kept. The title allowlist protects against title/genre blocks only —
 * venue, city, and music-artist blocks always win.
 */
function classifyExclusion(ev, filters) {
  if (!filters) return null;
  const name = String(ev.name || "").toLowerCase();
  const venue = String(ev.venue || "").toLowerCase().trim();
  const city = String(ev.venue_city || "").toLowerCase().trim();
  const genre = String(ev.genre || "").toLowerCase().trim();

  if (venue && filters.venueBlocklist.includes(venue)) {
    return `venue blocklisted: ${ev.venue}`;
  }
  if (city && filters.cityBlocklist.includes(city)) {
    return `city blocklisted: ${ev.venue_city}`;
  }
  for (const artist of filters.artistBlocklist) {
    if (name.includes(artist)) {
      return `music artist blocklisted: "${artist}"`;
    }
  }

  const allowlisted = filters.titleAllowlist.some((kw) => name.includes(kw));
  if (!allowlisted) {
    for (const kw of filters.titleBlocklist) {
      if (name.includes(kw)) {
        return `title keyword blocklisted: "${kw}"`;
      }
    }
    if (genre && filters.genreBlocklist.includes(genre)) {
      return `genre blocklisted: ${ev.genre}`;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Open-mic classification (config/open-mics.json)
//
// The WordPress plugin's /open-mics/ page used to detect mics by the literal
// title substring "open mic" — which only The Secret Group's series names
// contain, so the "complete list" rendered exactly one venue. Classification
// now happens here at ingest: every event gets an explicit `is_open_mic`
// boolean (title match OR series allowlist). The file's `manual_mics` list
// (bar mics with no API feed) is reference data only — it is not read here.
// ---------------------------------------------------------------------------

function loadOpenMicConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(OPEN_MICS_JSON_PATH, "utf8"));
    return {
      seriesAllowlist: (Array.isArray(raw.series_allowlist) ? raw.series_allowlist : [])
        .filter((r) => r && r.enabled !== false)
        .map((r) => ({
          titleMatch: String(r.title_match || "").toLowerCase().trim(),
          venueMatch: String(r.venue_match || "").toLowerCase().trim(),
        }))
        .filter((r) => r.titleMatch),
    };
  } catch (err) {
    console.warn(`Could not load ${OPEN_MICS_JSON_PATH}: ${err.message} — title-only open-mic matching.`);
    return { seriesAllowlist: [] };
  }
}

function isOpenMicEvent(ev, openMicConfig) {
  // Legacy rule: "open mic" in the title (hyphens normalized, as the WP
  // plugin and front-end JS always did).
  const name = String(ev.name || "").toLowerCase().replace(/-/g, " ");
  if (name.includes("open mic")) return true;

  const venue = String(ev.venue || "").toLowerCase();
  return openMicConfig.seriesAllowlist.some(
    (r) => name.includes(r.titleMatch) && (!r.venueMatch || venue.includes(r.venueMatch))
  );
}

// ---------------------------------------------------------------------------
// Performer-booking MVP eligibility (config/performer-requests.json)
//
// Stamps an explicit `performer_requests` boolean on every event (default
// false). The WordPress plugin renders the "🎤 Interested in performing?"
// CTA only on flagged events. Eligibility is a manual allowlist — open mics
// (via is_open_mic, when include_open_mics), recurring local showcase
// series, and per-venue rules — NOT a classifier. See PERFORMER_REQUESTS.md
// for the experiment.
// ---------------------------------------------------------------------------

/**
 * Curated show tags (config/show-tags.json). Everything auto-applies —
 * title rules, comedian rules, and the model classifier — and the
 * `exclusions` list is the opt-out kill switch that always wins (the
 * owner's weekly false-positive review edits only that list).
 */
function loadShowTagsConfig() {
  const empty = { titleRules: [], comedianRules: [], descriptionRules: [], exclusions: [] };
  try {
    const raw = JSON.parse(fs.readFileSync(SHOW_TAGS_JSON_PATH, "utf8"));
    const norm = (r, key) => ({
      match: String(r[key] || "").toLowerCase().trim(),
      tags: (Array.isArray(r.tags) ? r.tags : []).map(String).filter(Boolean),
    });
    const load = (arr, key) =>
      (Array.isArray(arr) ? arr : [])
        .map((r) => norm(r, key))
        .filter((r) => r.match && r.tags.length);
    return {
      titleRules: load(raw.title_rules, "contains"),
      comedianRules: load(raw.comedian_rules, "name"),
      descriptionRules: load(raw.description_rules, "contains"),
      exclusions: load(raw.exclusions, "contains"),
    };
  } catch (e) {
    console.warn(`Could not load show-tags config: ${e.message}`);
    return empty;
  }
}

/**
 * Merge config-rule tags with model-classified tags, then apply exclusions.
 * `modelTags` is the Map returned by classifyShowTags (may be empty when the
 * API key is absent or the call failed — fail open, config rules still work).
 */
function tagsForEvent(ev, cfg, modelTags) {
  const title = String(ev.name || "").toLowerCase();
  const tags = new Set();
  for (const r of cfg.titleRules) {
    if (title.includes(r.match)) r.tags.forEach((t) => tags.add(t));
  }
  for (const r of cfg.comedianRules) {
    if (title.includes(r.match)) r.tags.forEach((t) => tags.add(t));
  }
  // Description rules run against the event description (ticketing-page
  // boilerplate lives here, so config keeps these to explicit billing
  // phrases only — see the note in show-tags.json).
  const desc = String(ev.description || "").toLowerCase();
  for (const r of cfg.descriptionRules) {
    if (desc.includes(r.match)) r.tags.forEach((t) => tags.add(t));
  }
  const fromModel = modelTags && modelTags.get(showTagCacheKey(ev.name));
  if (Array.isArray(fromModel)) fromModel.forEach((t) => tags.add(t));
  for (const r of cfg.exclusions) {
    if (!title.includes(r.match)) continue;
    if (r.tags.includes("*")) return [];
    r.tags.forEach((t) => tags.delete(t));
  }
  return [...tags].sort();
}

function loadPerformerRequestsConfig() {
  const lc = (arr) =>
    (Array.isArray(arr) ? arr : [])
      .map((s) => String(s).toLowerCase().trim())
      .filter(Boolean);
  try {
    const raw = JSON.parse(fs.readFileSync(PERFORMER_REQUESTS_JSON_PATH, "utf8"));
    return {
      enabled: raw.enabled === true,
      includeOpenMics: raw.include_open_mics === true,
      seriesAllowlist: (Array.isArray(raw.series_allowlist) ? raw.series_allowlist : [])
        .filter((r) => r && r.enabled !== false)
        .map((r) => ({
          titleMatch: String(r.title_match || "").toLowerCase().trim(),
          venueMatch: String(r.venue_match || "").toLowerCase().trim(),
        }))
        .filter((r) => r.titleMatch),
      // Venue-wide eligibility: a rule flags every show at a matching venue,
      // optionally narrowed to titles containing a title_include keyword and
      // always minus title_exclude matches (headliner wording). Added
      // 2026-08-08 when the owner opened up The Secret Group wholesale —
      // per-series entries couldn't keep up with that venue's catalog.
      venueRules: (Array.isArray(raw.venue_rules) ? raw.venue_rules : [])
        .filter((r) => r && r.enabled !== false)
        .map((r) => ({
          venueMatch: String(r.venue_match || "").toLowerCase().trim(),
          titleInclude: lc(r.title_include),
          titleExclude: lc(r.title_exclude),
        }))
        .filter((r) => r.venueMatch),
    };
  } catch (err) {
    console.warn(`Could not load ${PERFORMER_REQUESTS_JSON_PATH}: ${err.message} — performer_requests defaults to false.`);
    return { enabled: false, includeOpenMics: false, seriesAllowlist: [], venueRules: [] };
  }
}

function isPerformerRequestEvent(ev, cfg) {
  if (!cfg.enabled) return false;
  if (cfg.includeOpenMics && ev.is_open_mic === true) return true;

  const name = String(ev.name || "").toLowerCase().replace(/-/g, " ");
  const venue = String(ev.venue || "").toLowerCase();
  if (
    cfg.seriesAllowlist.some(
      (r) => name.includes(r.titleMatch) && (!r.venueMatch || venue.includes(r.venueMatch))
    )
  ) {
    return true;
  }
  return cfg.venueRules.some(
    (r) =>
      venue.includes(r.venueMatch) &&
      (r.titleInclude.length === 0 || r.titleInclude.some((kw) => name.includes(kw))) &&
      !r.titleExclude.some((kw) => name.includes(kw))
  );
}

function applyRelevanceFilters(events, filters) {
  const kept = [];
  const excluded = [];
  for (const ev of events) {
    const reason = classifyExclusion(ev, filters);
    if (reason) {
      excluded.push({
        name: ev.name,
        venue: ev.venue,
        venue_city: ev.venue_city || null,
        date: ev.date,
        time: ev.time,
        source: ev.source,
        genre: ev.genre || null,
        ticket_url: ev.ticket_url,
        reason,
      });
    } else {
      kept.push(ev);
    }
  }
  return { kept, excluded };
}

function writeExcludedLog(excluded, updatedAt) {
  const sorted = excluded
    .slice()
    .sort((a, b) => (a.date || "").localeCompare(b.date || "") || (a.name || "").localeCompare(b.name || ""));
  const payload = {
    _readme:
      "Events removed by config/filters.json at the last fetch. Review for false positives; edit the config to adjust.",
    last_updated: updatedAt,
    total_excluded: sorted.length,
    events: sorted,
  };
  fs.writeFileSync(EXCLUDED_JSON_PATH, JSON.stringify(payload, null, 2));
  console.log(`Wrote ${EXCLUDED_JSON_PATH} (${sorted.length} excluded)`);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  console.log("=== Comedy Houston — Event Fetcher ===");
  console.log(`Time: ${new Date().toISOString()}`);
  console.log("");

  const [tmEvents, ebEvents, stEvents, dtcEvents] = await Promise.all([
    fetchTicketmaster(),
    fetchEventbrite(),
    fetchStandupTix(),
    fetchDontTell(),
  ]);

  console.log("");
  console.log(`Ticketmaster:      ${tmEvents.length} events`);
  console.log(`Eventbrite:        ${ebEvents.length} events`);
  console.log(`StandupTix:        ${stEvents.length} events`);
  console.log(`Don't Tell Comedy: ${dtcEvents.length} events`);

  // Source-collapse guard. On 2026-06-11 Eventbrite's WAF started 403-ing
  // every API call; the fetcher logged the errors, got 0 events, and
  // silently published a Ticketmaster-only file — the site lost half its
  // listings (The Riot, Secret Group, Den, …) with no alert. If a source
  // that contributed events to the last good events.json suddenly returns
  // zero, fail the run instead: the commit step never runs, the last good
  // data stays live (stale > gutted), and the notify-on-failure email fires.
  if (fs.existsSync(EVENTS_JSON_PATH)) {
    try {
      const prev = JSON.parse(fs.readFileSync(EVENTS_JSON_PATH, "utf8"));
      const prevEvents = prev.events || [];
      const checks = [
        ["eventbrite", ebEvents.length],
        ["ticketmaster", tmEvents.length],
        ["standuptix", stEvents.length],
        ["donttellcomedy", dtcEvents.length],
      ];
      for (const [source, count] of checks) {
        const prevCount = prevEvents.filter((e) => e.source === source).length;
        if (prevCount > 0 && count === 0) {
          throw new Error(
            `${source} returned 0 events but the previous events.json had ${prevCount}. ` +
              `Refusing to publish a gutted file — keeping last good data. ` +
              `Check the fetch errors above (API outage, WAF block, expired token?).`
          );
        }
      }
    } catch (err) {
      if (err instanceof SyntaxError) {
        console.warn("Could not parse previous events.json — skipping source-collapse guard.");
      } else {
        throw err;
      }
    }
  }

  // Relevance filtering (comedy-only, Houston-metro-only) — see
  // config/filters.json. Runs before dedup so junk can't win a merge.
  const filters = loadRelevanceFilters();
  const { kept: relevantEvents, excluded } = applyRelevanceFilters(
    [...tmEvents, ...ebEvents, ...stEvents, ...dtcEvents],
    filters
  );
  if (excluded.length > 0) {
    console.log(`Relevance filter excluded ${excluded.length} events:`);
    for (const ex of excluded.slice(0, 30)) {
      console.log(`  [excluded] ${ex.date} | ${ex.venue} | ${ex.name} — ${ex.reason}`);
    }
    if (excluded.length > 30) console.log(`  ... and ${excluded.length - 30} more (see excluded-events.json)`);
  }
  writeExcludedLog(excluded, new Date().toISOString());

  const allEvents = relevantEvents;
  const deduped = fuzzyDeduplicateEvents(deduplicateEvents(allEvents));

  // Price backfill: cache → TM detail API → ticket-page JSON-LD. Runs after
  // filtering + dedup so requests are only spent on events being published.
  await enrichPrices(deduped);
  // The raw Ticketmaster id was only needed for the detail-endpoint pass —
  // strip it so it never reaches events.json.
  for (const e of deduped) delete e._tmId;

  // Open-mic classification — see config/open-mics.json. The explicit
  // is_open_mic flag is what the WP plugin and front-end JS filter on (with
  // a title-match fallback for any events.json written before this field
  // existed). Only API-sourced events are flagged; the hand-curated bar mics
  // in that file's `manual_mics` are reference data and are NOT expanded
  // into events.json (owner call, 2026-07-31 — the dateless placeholder
  // cards cluttered the home page).
  // Repair upstream mojibake BEFORE any title matching (open mics, tags),
  // so config rules match clean text ("(En Español)", not "(En Espaã±Ol)").
  {
    let repaired = 0;
    for (const ev of deduped) {
      for (const field of ["name", "description", "venue"]) {
        const fixed = fixMojibake(ev[field]);
        if (fixed !== ev[field]) {
          ev[field] = fixed;
          repaired++;
        }
      }
    }
    if (repaired) console.log(`Mojibake: repaired ${repaired} field(s)`);
  }

  const openMicConfig = loadOpenMicConfig();
  for (const ev of deduped) {
    ev.is_open_mic = isOpenMicEvent(ev, openMicConfig);
  }
  console.log(`Open mics: ${deduped.filter((e) => e.is_open_mic).length} flagged`);

  // Performer-booking MVP eligibility — see config/performer-requests.json
  // and PERFORMER_REQUESTS.md. Every event gets an explicit boolean (default
  // false); flagged events show the "Interested in performing?" CTA in the
  // WordPress plugin. Must run AFTER is_open_mic stamping above because the
  // config can include open mics wholesale.
  const performerConfig = loadPerformerRequestsConfig();
  for (const ev of deduped) {
    ev.performer_requests = isPerformerRequestEvent(ev, performerConfig);
  }
  console.log(`Performer requests: ${deduped.filter((e) => e.performer_requests).length} flagged`);

  // Curated show tags — see config/show-tags.json. Config rules plus the
  // model classifier all auto-apply; the config's `exclusions` list is the
  // opt-out that always wins. Every event gets an explicit tags array
  // (possibly empty) so the WP plugin can filter on it.
  const showTagsConfig = loadShowTagsConfig();
  const modelTags = await classifyShowTags(deduped, SHOW_TAGS_CACHE_PATH);
  for (const ev of deduped) {
    ev.tags = tagsForEvent(ev, showTagsConfig, modelTags);
  }
  console.log(`Show tags: ${deduped.filter((e) => e.tags.length).length} events tagged`);

  // Headliner stamp — the same venue-tier / junk-title / recurring-series
  // verdict the "just announced" feed uses (config/announce-venues.json via
  // lib/announce-rules.js), minus its lead-time floor. The WP plugin reads
  // `headliner` + `venue_tier` to build the "Headliners this month" block on
  // the month pages and the unlinked tail of the /comedians/ hub, so the
  // notability rules live in exactly one place.
  try {
    const announceCtx = announceRules.buildContext(deduped, { ignoreLead: true });
    let stamped = 0;
    for (const ev of deduped) {
      const verdict = announceRules.classify(ev, announceCtx);
      ev.headliner = !!verdict.notable;
      ev.venue_tier = announceRules.venueTier(ev.venue, announceCtx.config) || null;
      if (ev.headliner) stamped++;
    }
    console.log(`Headliner stamp: ${stamped} events flagged`);
  } catch (e) {
    console.warn(`Headliner stamp skipped: ${e.message}`);
  }

  // Sort by date, then time. Times are 12-hour strings ("8:00 PM"), so a
  // string compare puts "10:00 PM" before "8:00 PM" — compare minutes instead.
  deduped.sort((a, b) => {
    if (a.date !== b.date) return (a.date || "").localeCompare(b.date || "");
    return timeToMinutes(a.time) - timeToMinutes(b.time);
  });

  console.log(`After dedup:  ${deduped.length} events`);
  console.log("");

  // Preserve each event's last_updated stamp from the previous run when its
  // content is otherwise identical. Re-stamping all ~280 events every run
  // made every twice-daily commit a ~570 KB diff even when nothing changed —
  // and made the field meaningless (it's meant to say when THIS event's data
  // last changed; the WP plugin uses it for JSON-LD validFrom).
  try {
    if (fs.existsSync(EVENTS_JSON_PATH)) {
      const prev = JSON.parse(fs.readFileSync(EVENTS_JSON_PATH, "utf8"));
      const prevById = new Map((prev.events || []).map((e) => [e.id, e]));
      const contentKey = ({ last_updated, ...rest }) => JSON.stringify(rest);
      let preserved = 0;
      for (const ev of deduped) {
        const old = prevById.get(ev.id);
        if (old && old.last_updated && contentKey(old) === contentKey(ev)) {
          ev.last_updated = old.last_updated;
          preserved++;
        }
      }
      console.log(`Preserved last_updated on ${preserved}/${deduped.length} unchanged events`);
    }
  } catch (e) {
    console.warn(`Could not diff against previous events.json: ${e.message}`);
  }

  const updatedAt = new Date().toISOString();

  // Write events.json
  const output = {
    last_updated: updatedAt,
    total_events: deduped.length,
    events: deduped,
  };
  fs.writeFileSync(EVENTS_JSON_PATH, JSON.stringify(output, null, 2));
  console.log(`Wrote ${EVENTS_JSON_PATH}`);

  console.log("");
  console.log("Done!");
}

/**
 * `--prices-only`: refresh prices on the ALREADY-PUBLISHED events.json without
 * touching the event list itself. No API keys needed — the TM detail pass is
 * skipped automatically (events.json carries no _tmId), so this is purely
 * cache + ticket-page scraping.
 *
 * This mode exists because Ticketmaster/TicketWeb block page fetches from
 * GitHub Actions' datacenter IPs (HTTP 403/530) but serve them fine to
 * residential IPs. Run it from a home machine (see update-prices.sh) and the
 * recovered prices land in config/price-cache.json, which the scheduled
 * Action then reuses on every run — including as a stale fallback after the
 * TTL, so prices survive until the event leaves the feed.
 */
async function pricesOnlyMain() {
  console.log("=== Comedy Houston — Price Refresh (prices-only mode) ===");
  console.log(`Time: ${new Date().toISOString()}`);
  console.log("");

  if (!fs.existsSync(EVENTS_JSON_PATH)) {
    throw new Error(
      `${EVENTS_JSON_PATH} not found — run a full fetch first (npm run fetch).`
    );
  }
  const prev = JSON.parse(fs.readFileSync(EVENTS_JSON_PATH, "utf8"));
  const events = prev.events || [];
  if (events.length === 0) {
    throw new Error("events.json has no events — refusing to run prices-only.");
  }

  const priceKey = (e) =>
    JSON.stringify([e.price_min, e.price_max, e.currency, e.price_source]);
  const before = new Map(events.map((e) => [e.id, priceKey(e)]));

  await enrichPrices(events, { force: true });

  const changed = events.filter((e) => before.get(e.id) !== priceKey(e));
  if (changed.length === 0) {
    console.log("No price changes — events.json left untouched.");
    return;
  }

  // Only re-stamp events whose price actually changed, mirroring the full
  // run's diff-aware last_updated handling (the WP plugin reads this field).
  const updatedAt = new Date().toISOString();
  for (const e of changed) e.last_updated = updatedAt;

  const output = {
    last_updated: updatedAt,
    total_events: events.length,
    events,
  };
  fs.writeFileSync(EVENTS_JSON_PATH, JSON.stringify(output, null, 2));
  console.log(`Wrote ${EVENTS_JSON_PATH} (${changed.length} event(s) re-priced)`);

  console.log("");
  console.log("Done!");
}

if (require.main === module) {
  const entry = process.argv.includes("--prices-only") ? pricesOnlyMain : main;
  entry().catch((err) => {
    console.error("Fatal error:", err);
    process.exit(1);
  });
}

// Exported for tests — running `node scripts/fetch-events.js` still executes
// main() as before; require()-ing the module does not.
module.exports = {
  addNewTmListings,
  normalizeVenueName,
  redactUrl,
  makeId,
  makePerformanceId,
  deduplicateEvents,
  fuzzyDeduplicateEvents,
  titlesLookLikeSameShow,
  conflictingTitleTimes,
  loadRelevanceFilters,
  classifyExclusion,
  applyRelevanceFilters,
  loadOpenMicConfig,
  isOpenMicEvent,
  loadPerformerRequestsConfig,
  isPerformerRequestEvent,
  loadStandupTixConfig,
  fetchStandupTix,
  parseSitemapLocs,
  pickEventJsonLd,
  normalizeStandupTix,
  loadDontTellConfig,
  fetchDontTell,
  parseDontTellCityPage,
  parseDontTellShowPage,
  parseJsonLdPrices,
  extractJsonLdBlocks,
  enrichPrices,
  pricesOnlyMain,
  fetchPage,
  centralStartOfDayUTC,
  timeToMinutes,
};
