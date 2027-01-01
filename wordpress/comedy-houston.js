/**
 * Comedy Houston — WordPress Plugin JavaScript (v2)
 *
 * Fetches events.json from the GitHub repo and renders event cards
 * with filtering, sorting, and affiliate click tracking.
 *
 * Config is injected by the PHP plugin via wp_add_inline_script:
 *   window.ComedyHoustonConfig = {
 *     jsonUrl:      "https://raw.githubusercontent.com/.../events.json",
 *     colorScheme:  "dark" | "light" | "auto",
 *     trackClicks:  true | false,
 *     redirectBase: "https://yoursite.com/?ch_go=",
 *     shortcodeParams: {
 *       filter:   "all"|"today"|"tomorrow"|"weekend"|"week"|"month",
 *       maxPrice: number|null,
 *       venue:    ""|"Venue Name",
 *       source:   ""|"ticketmaster"|"eventbrite"|"standuptix"
 *     }
 *   }
 */
(function () {
  "use strict";

  // ================================================================
  // CONFIGURATION
  // ================================================================
  var config = window.ComedyHoustonConfig || {};
  var JSON_URL = config.jsonUrl ||
    "https://raw.githubusercontent.com/sanjmanak/show_lister/main/events.json";
  var TRACK_CLICKS = config.trackClicks !== false;
  var SHOW_SOURCE_BADGES = config.showSourceBadges !== false;
  var REDIRECT_BASE = config.redirectBase || "";

  // Published comedian posts, injected by the PHP plugin. Each entry is
  // { date: "YYYY-MM-DD", comedian: "Mo Amer", wpLink: "https://..." }.
  // findComedianPostForEvent() below uses this to add a "More info" link
  // next to "Get Tickets" when an event matches a published post.
  var COMEDIAN_POSTS = Array.isArray(config.comedianPosts) ? config.comedianPosts : [];

  // venue name → /venues/{slug}/ URL map (injected by PHP from
  // config/venues.json). Venue names on cards link to their venue page.
  var VENUE_PAGES = config.venuePages || {};

  // Performer-booking MVP (PERFORMER_REQUESTS.md): REST endpoints injected
  // by PHP. When absent (e.g. an old cached inline config), the CTA still
  // renders but the modal shows a graceful error on submit.
  var PERFORMER_ENDPOINT = config.performerEndpoint || "";
  var PERFORMER_TOKEN_URL = config.performerTokenUrl || "";

  // Shortcode params (locked filters from PHP shortcode attributes)
  var scParams = config.shortcodeParams || {};

  // ================================================================
  // APP STATE
  // ================================================================
  var allEvents = [];
  var currentTimeFilter = scParams.filter || "all";
  var currentVenueFilter = scParams.venue || "all";
  var currentSourceFilter = scParams.source || "all";
  var currentSort = "date";
  var lockedMaxPrice = (scParams.maxPrice !== null && scParams.maxPrice !== undefined)
    ? scParams.maxPrice : null;
  var showOpenMic = scParams.showOpenMic !== false;
  var typeFilter = scParams.type || "";
  var tagFilter = scParams.tag || "";
  // Initial render window (days) for the "all" view — the rest of the list
  // is revealed by the "Show all" button. Mirrors initial_days in PHP.
  var initialDays = typeof scParams.initialDays === "number" ? scParams.initialDays : 14;
  var showAllRequested = false;

  // ================================================================
  // INIT — wait for DOM to be ready
  // ================================================================
  function onReady(fn) {
    if (document.readyState !== "loading") {
      fn();
    } else {
      document.addEventListener("DOMContentLoaded", fn);
    }
  }

  onReady(function () {
    if (!document.getElementById("ch-app")) return;
    init();
  });

  async function init() {
    // Check if server-rendered (SSR) content is already in the DOM
    var main = document.getElementById("chMain");
    var hasSSR = main && !main.querySelector("#chLoadingState");

    try {
      var resp = await fetch(JSON_URL);
      if (resp.ok) {
        var data = await resp.json();
        allEvents = data.events || [];
        setUpdatedAt(data.last_updated);
      } else {
        console.warn("Comedy Houston: Could not fetch events.json — HTTP " + resp.status);
      }
    } catch (e) {
      console.warn("Comedy Houston: Could not load events.json:", e);
    }

    populateVenueFilter();
    applyShortcodeDefaults();
    bindEvents();

    // Only re-render if we have fresh data, or if there's no SSR content to preserve
    if (allEvents.length > 0 || !hasSSR) {
      render();
    } else {
      // SSR content kept as-is (fetch failed) — still count eligible views
      // and pre-mint the anti-bot token off the server-rendered CTAs.
      firePerformerViewTracking();
    }
  }

  // ================================================================
  // TICKET URL BUILDER — routes through redirect for tracking
  // ================================================================
  // Keep in sync with is_allowed_ticket_url() in comedy-houston.php. The
  // redirect endpoint only forwards to these vendors, so anything else must
  // link directly — otherwise the click bounces back to the homepage.
  var ALLOWED_TICKET_HOSTS = /(^|\.)(ticketmaster\.(com|ca)|livenation\.com|eventbrite\.(com|ca)|ticketweb\.com|universe\.com|theriothtx\.com|riotconroe\.com|donttellcomedy\.com)$/i;

  function isAllowedTicketUrl(url) {
    try {
      var a = document.createElement("a");
      a.href = url;
      return ALLOWED_TICKET_HOSTS.test(a.hostname);
    } catch (_) {
      return false;
    }
  }

  // Only allow http(s) URLs into href/src attributes. Event data comes from
  // external feeds — escapeAttr() alone doesn't stop javascript:/data: schemes.
  function isSafeHttpUrl(url) {
    return typeof url === "string" && /^https?:\/\//i.test(url.trim());
  }

  // Keep listing cards near 640–1024px. Ticketmaster _SOURCE files are often
  // multi-megabyte PNGs; Eventbrite originals are signed and cannot be
  // resized by query string, so those go through the plugin proxy.
  function cardImageUrl(url) {
    if (!isSafeHttpUrl(url)) return url;
    var tm = url.match(/^(https:\/\/s1\.ticketm\.net\/dam\/[ace]\/[^?\s]+)_SOURCE$/i);
    if (tm) return tm[1] + "_TABLET_LANDSCAPE_16_9.jpg";
    try {
      var host = new URL(url).hostname.toLowerCase();
      var proxyHosts = {
        "img.evbuc.com": 1,
        "cdn.evbuc.com": 1,
        "www.theriothtx.com": 1,
        "theriothtx.com": 1,
        "www.riotconroe.com": 1,
        "riotconroe.com": 1,
        "dont-tell-comedy.mo.cloudinary.net": 1
      };
      if (proxyHosts[host]) {
        return location.origin + "/?ch_img=" + encodeURIComponent(url);
      }
    } catch (_) {}
    return url;
  }

  function buildTicketUrl(originalUrl) {
    if (!originalUrl || !isSafeHttpUrl(originalUrl)) return "";
    // If tracking is enabled and we have a redirect base, route through it.
    // URL-safe base64 (- and _ instead of + and /, no padding): a literal
    // "+" in standard base64 becomes a space in the query string and the
    // redirect handler's strict decode used to fail on it.
    if (TRACK_CLICKS && REDIRECT_BASE && isAllowedTicketUrl(originalUrl)) {
      try {
        return REDIRECT_BASE + btoa(originalUrl).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      } catch (_) {
        return originalUrl;
      }
    }
    // Otherwise link directly
    return originalUrl;
  }

  // ================================================================
  // SETUP
  // ================================================================
  function setUpdatedAt(ts) {
    if (!ts) return;
    var d = new Date(ts);
    var el = document.getElementById("chUpdatedAt");
    if (el) {
      el.textContent = "Updated " + d.toLocaleDateString("en-US", {
        month: "short", day: "numeric", hour: "numeric", minute: "2-digit"
      });
    }
  }

  function populateVenueFilter() {
    var venueSet = {};
    for (var i = 0; i < allEvents.length; i++) {
      venueSet[allEvents[i].venue] = true;
    }
    var venues = Object.keys(venueSet).sort();
    var sel = document.getElementById("chVenueFilter");
    if (!sel) return;
    for (var j = 0; j < venues.length; j++) {
      var opt = document.createElement("option");
      opt.value = venues[j];
      opt.textContent = venues[j];
      sel.appendChild(opt);
    }
  }

  function applyShortcodeDefaults() {
    // Set the active time filter button to match shortcode param
    if (currentTimeFilter !== "all") {
      var timeButtons = document.querySelectorAll("#chTimeFilters .filter-btn");
      for (var i = 0; i < timeButtons.length; i++) {
        timeButtons[i].classList.remove("active");
        if (timeButtons[i].getAttribute("data-filter") === currentTimeFilter) {
          timeButtons[i].classList.add("active");
        }
      }
    }

    // Pre-select venue dropdown if shortcode specifies one
    if (currentVenueFilter !== "all") {
      var venueEl = document.getElementById("chVenueFilter");
      if (venueEl) venueEl.value = currentVenueFilter;
    }

    // Pre-select source dropdown if shortcode specifies one
    if (currentSourceFilter !== "all") {
      var sourceEl = document.getElementById("chSourceFilter");
      if (sourceEl) sourceEl.value = currentSourceFilter;
    }
  }

  function bindEvents() {
    var timeButtons = document.querySelectorAll("#chTimeFilters .filter-btn");
    for (var i = 0; i < timeButtons.length; i++) {
      timeButtons[i].addEventListener("click", handleTimeFilter);
    }

    var venueEl = document.getElementById("chVenueFilter");
    if (venueEl) venueEl.addEventListener("change", function (e) {
      currentVenueFilter = e.target.value;
      render();
    });

    var sourceEl = document.getElementById("chSourceFilter");
    if (sourceEl) sourceEl.addEventListener("change", function (e) {
      currentSourceFilter = e.target.value;
      render();
    });

    var sortEl = document.getElementById("chSortSelect");
    if (sortEl) sortEl.addEventListener("change", function (e) {
      currentSort = e.target.value;
      render();
    });

    // "Show all upcoming shows" — delegated so it works for both the
    // server-rendered button and every JS re-render.
    var main = document.getElementById("chMain");
    if (main) main.addEventListener("click", function (e) {
      var btn = e.target.closest ? e.target.closest(".ch-show-all-btn") : null;
      if (!btn) return;
      showAllRequested = true;
      render();
    });

    // "Interested in performing?" — delegated for the same reason (SSR
    // markup + every JS re-render share one listener).
    if (main) main.addEventListener("click", function (e) {
      var btn = e.target.closest ? e.target.closest(".card-perform-link") : null;
      if (!btn) return;
      openPerformerModal({
        event_id: btn.getAttribute("data-event-id") || "",
        event_name: btn.getAttribute("data-event-name") || "",
        venue: btn.getAttribute("data-venue") || "",
        event_date: btn.getAttribute("data-event-date") || "",
        event_time: btn.getAttribute("data-event-time") || "",
        event_source: btn.getAttribute("data-event-source") || "",
        is_open_mic: btn.getAttribute("data-open-mic") === "1"
      });
    });
  }

  function handleTimeFilter(e) {
    var btn = e.currentTarget;
    var allBtns = document.querySelectorAll("#chTimeFilters .filter-btn");
    for (var i = 0; i < allBtns.length; i++) {
      allBtns[i].classList.remove("active");
    }
    btn.classList.add("active");
    currentTimeFilter = btn.getAttribute("data-filter");
    render();
  }

  // ================================================================
  // FILTERING & SORTING
  // ================================================================
  function getFiltered() {
    var now = new Date();
    var today = toDateStr(now);
    var tomorrow = toDateStr(addDays(now, 1));

    var dayOfWeek = now.getDay();
    var friDate, satDate, sunDate;
    if (dayOfWeek === 0) {
      // Sunday: weekend = last Fri, last Sat, today
      friDate = toDateStr(addDays(now, -2));
      satDate = toDateStr(addDays(now, -1));
      sunDate = today;
    } else if (dayOfWeek === 6) {
      // Saturday: weekend = yesterday (Fri), today, tomorrow (Sun)
      friDate = toDateStr(addDays(now, -1));
      satDate = today;
      sunDate = tomorrow;
    } else if (dayOfWeek === 5) {
      // Friday: weekend = today, tomorrow (Sat), day after (Sun)
      friDate = today;
      satDate = tomorrow;
      sunDate = toDateStr(addDays(now, 2));
    } else {
      // Mon-Thu: weekend = upcoming Fri, Sat, Sun
      var daysToFri = 5 - dayOfWeek;
      friDate = toDateStr(addDays(now, daysToFri));
      satDate = toDateStr(addDays(now, daysToFri + 1));
      sunDate = toDateStr(addDays(now, daysToFri + 2));
    }

    var endOfWeek = toDateStr(addDays(now, 7 - dayOfWeek));
    var endOfMonth = toDateStr(new Date(now.getFullYear(), now.getMonth() + 1, 0));

    var events = [];
    for (var i = 0; i < allEvents.length; i++) {
      var ev = allEvents[i];
      if (!ev.date) continue;
      if (ev.status === "cancelled") continue;

      // For weekend filter, allow past dates within the weekend window (Fri/Sat/Sun)
      // so a Sunday visitor still sees Friday & Saturday shows in "this weekend"
      if (currentTimeFilter === "weekend") {
        if (ev.date !== friDate && ev.date !== satDate && ev.date !== sunDate) continue;
      } else {
        if (ev.date < today) continue;
      }

      if (currentTimeFilter === "today" && ev.date !== today) continue;
      if (currentTimeFilter === "tomorrow" && ev.date !== tomorrow) continue;
      if (currentTimeFilter === "week" && ev.date > endOfWeek) continue;
      if (currentTimeFilter === "month" && ev.date > endOfMonth) continue;

      // Curated tag filter (mirrors PHP filter_events; events without a
      // tags array never match, so old payloads degrade safely).
      if (tagFilter && (!ev.tags || ev.tags.indexOf(tagFilter) === -1)) continue;

      if (currentVenueFilter !== "all" && ev.venue !== currentVenueFilter) continue;
      if (currentSourceFilter !== "all" && ev.source !== currentSourceFilter) continue;
      // Explicit ingest-time flag (see config/open-mics.json); title match
      // is only a fallback for pre-flag events.json payloads.
      var isOpenMic = (typeof ev.is_open_mic === "boolean")
        ? ev.is_open_mic
        : !!(ev.name && ev.name.toLowerCase().replace(/-/g, " ").indexOf("open mic") !== -1);
      if (!showOpenMic && isOpenMic) continue;
      if (typeFilter === "open_mic" && !isOpenMic) continue;

      // type="free": only confirmed $0 shows (null price is unknown, not free).
      if (typeFilter === "free" && ev.price_min !== 0) continue;

      // Max price filter: include free shows (price_min === 0 or null) and shows
      // with price_min <= maxPrice
      if (lockedMaxPrice !== null) {
        var evPrice = ev.price_min;
        // Include free shows (null/0 price_min)
        if (evPrice !== null && evPrice !== 0 && evPrice > lockedMaxPrice) continue;
      }

      var maxDate = toDateStr(addDays(new Date(), 90));
      if (ev.date > maxDate) continue;

      events.push(ev);
    }

    // Times are 12-hour strings ("8:00 PM") so a string compare puts
    // "10:00 PM" before "8:00 PM" — compare minutes-since-midnight instead.
    function timeToMinutes(t) {
      if (!t) return 24 * 60 + 1;
      var m = String(t).match(/(\d{1,2}):(\d{2})\s*(AM|PM)/i);
      if (!m) return 24 * 60 + 1;
      var h = parseInt(m[1], 10) % 12;
      if (/pm/i.test(m[3])) h += 12;
      return h * 60 + parseInt(m[2], 10);
    }
    if (currentSort === "date") {
      events.sort(function (a, b) {
        var dc = (a.date || "").localeCompare(b.date || "");
        return dc !== 0 ? dc : timeToMinutes(a.time) - timeToMinutes(b.time);
      });
    } else if (currentSort === "price-low") {
      // price_min === 0 is a real free show — `|| 9999` would sort it last.
      events.sort(function (a, b) {
        var ap = a.price_min == null ? 9999 : a.price_min;
        var bp = b.price_min == null ? 9999 : b.price_min;
        return ap - bp;
      });
    } else if (currentSort === "price-high") {
      events.sort(function (a, b) { return (b.price_max || 0) - (a.price_max || 0); });
    } else if (currentSort === "name") {
      events.sort(function (a, b) { return a.name.localeCompare(b.name); });
    }

    return events;
  }

  // ================================================================
  // RENDER
  // ================================================================
  function render() {
    var main = document.getElementById("chMain");
    if (!main) return;
    var events = getFiltered();
    var totalCount = events.length;

    // Initial 14-day window on the "all" view: render the near-term events
    // and a "Show all" button instead of hundreds of cards through +90 days.
    var truncated = false;
    if (currentTimeFilter === "all" && initialDays > 0 && !showAllRequested) {
      var cutoff = toDateStr(addDays(new Date(), initialDays));
      var windowed = [];
      for (var w = 0; w < events.length; w++) {
        if (!events[w].date || events[w].date <= cutoff) windowed.push(events[w]);
      }
      if (windowed.length > 0 && windowed.length < events.length) {
        events = windowed;
        truncated = true;
      }
    }

    var countEl = document.getElementById("chEventCount");
    if (countEl) countEl.textContent = totalCount + (totalCount === 1 ? " show" : " shows");

    if (events.length === 0) {
      main.innerHTML = '<div class="empty-state"><h2>No shows found</h2><p>Try changing your filters or check back later.</p></div>';
      return;
    }

    var groupKeys = [];
    var groups = {};
    for (var i = 0; i < events.length; i++) {
      var key = events[i].date || "Unknown Date";
      if (!groups[key]) {
        groups[key] = [];
        groupKeys.push(key);
      }
      groups[key].push(events[i]);
    }

    var html = "";
    for (var g = 0; g < groupKeys.length; g++) {
      var dateStr = groupKeys[g];
      var evts = groups[dateStr];
      var label = formatDateLabel(dateStr);
      html += '<section class="date-group"><div class="date-header">' +
        '<span class="date-header-text">' + label + '</span>' +
        '<span class="date-header-line"></span>' +
        '<span class="date-header-count">' + evts.length + ' show' + (evts.length !== 1 ? 's' : '') + '</span>' +
        '</div><div class="events-grid">';

      for (var k = 0; k < evts.length; k++) {
        html += renderCard(evts[k]);
      }

      html += '</div></section>';
    }

    if (truncated) {
      html += '<div class="ch-show-all-wrap"><button type="button" class="ch-show-all-btn">' +
        'Show all ' + totalCount + ' upcoming shows</button></div>';
    }

    main.innerHTML = html;

    // Bind GA4 event tracking on "Get Tickets" links
    var ctaLinks = main.querySelectorAll("a.card-cta");
    for (var c = 0; c < ctaLinks.length; c++) {
      ctaLinks[c].addEventListener("click", handleTicketClick);
    }

    firePerformerViewTracking();
  }

  // ================================================================
  // GA4 EVENT TRACKING — fires when visitor clicks "Get Tickets"
  // ================================================================
  // Reverse of buildTicketUrl: pull the vendor URL back out of a ?ch_go=
  // wrapper (URL-safe base64, no padding). Falls back to the input.
  function decodeTicketUrl(href) {
    var m = /[?&]ch_go=([A-Za-z0-9_-]+)/.exec(href || "");
    if (!m) return href || "";
    try {
      var b64 = m[1].replace(/-/g, "+").replace(/_/g, "/");
      while (b64.length % 4) b64 += "=";
      var decoded = atob(b64);
      return isSafeHttpUrl(decoded) ? decoded : href;
    } catch (_) {
      return href;
    }
  }

  function handleTicketClick(e) {
    var link = e.currentTarget;
    var card = link.closest(".event-card");
    if (!card) return;

    var eventName = (card.querySelector(".card-name") || {}).textContent || "Unknown";
    var venueName = (card.querySelector(".card-venue") || {}).textContent || "Unknown";
    var priceText = (card.querySelector(".card-price") || {}).textContent || "";
    // The href is the ?ch_go= tracking wrapper; report the real vendor URL
    // so the GA4 outbound_url dimension reads "ticketmaster.com/..." instead
    // of a base64 blob (2.17.0).
    var destUrl = decodeTicketUrl(link.href);
    var vendorDomain = "";
    try { vendorDomain = new URL(destUrl).hostname.replace(/^www\./, ""); } catch (_) {}

    // Fire GA4 event if gtag is available (injected by Site Kit)
    if (typeof gtag === "function") {
      gtag("event", "ticket_click", {
        event_category: "engagement",
        event_label: eventName,
        comedian_name: eventName,
        venue_name: venueName,
        price_info: priceText.trim(),
        outbound_url: destUrl,
        vendor_domain: vendorDomain
      });
    }

    // Mirror to the Meta Pixel (base code emitted by the plugin from
    // wp_head). Custom event so it can be registered as a conversion in
    // Ads Manager without colliding with Eventbrite's own purchase events
    // on the shared pixel.
    if (typeof fbq === "function") {
      fbq("trackCustom", "TicketClick", {
        content_name: eventName,
        venue_name: venueName,
        price_info: priceText.trim()
      });
    }
  }

  // ================================================================
  // PERFORMER-BOOKING MVP — "Interested in performing?" flow
  //
  // Demand-validation experiment (PERFORMER_REQUESTS.md): a comedian
  // browsing an eligible show can raise their hand for that specific
  // show. Bottom sheet on mobile / centered modal on desktop, four
  // fields, no account. Submission POSTs to the plugin's REST endpoint
  // (token + honeypot + rate limit) which emails the admin.
  //
  // GA4 funnel: eligible_show_viewed → performer_interest_clicked →
  // performer_interest_submitted.
  // ================================================================
  var performerTokenPromise = null;
  var performerViewedFired = false;
  var performerModal = null;
  var performerMeta = null;

  // Anti-bot token (8s-minimum age, like the corporate inquiry form).
  // Minted as soon as eligible cards are on the page so the clock runs
  // while the visitor browses, not while they type.
  function getPerformerToken() {
    if (!performerTokenPromise && PERFORMER_TOKEN_URL) {
      performerTokenPromise = fetch(PERFORMER_TOKEN_URL)
        .then(function (r) { return r.json(); })
        .then(function (d) { return (d && d.token) || ""; })
        .catch(function () { performerTokenPromise = null; return ""; });
    }
    return performerTokenPromise || Promise.resolve("");
  }

  function firePerformerViewTracking() {
    if (performerViewedFired) return;
    var links = document.querySelectorAll("#ch-app .card-perform-link");
    if (!links.length) return;
    performerViewedFired = true;
    getPerformerToken();
    if (typeof gtag === "function") {
      var ids = [];
      for (var i = 0; i < links.length && i < 20; i++) {
        ids.push(links[i].getAttribute("data-event-id") || "?");
      }
      gtag("event", "eligible_show_viewed", {
        event_category: "performer_mvp",
        eligible_count: links.length,
        event_ids: ids.join(",")
      });
    }
  }

  function performerGtag(name) {
    if (!performerMeta) return;
    if (typeof gtag === "function") {
      gtag("event", name, {
        event_category: "performer_mvp",
        event_label: performerMeta.event_name,
        event_id: performerMeta.event_id,
        venue_name: performerMeta.venue,
        event_date: performerMeta.event_date
      });
    }
    // Meta Pixel mirror: a completed submission is a Lead (standard event,
    // usable for conversion optimization); the click stays a custom event.
    if (typeof fbq === "function") {
      var fbParams = {
        content_name: performerMeta.event_name,
        venue_name: performerMeta.venue
      };
      if (name === "performer_interest_submitted") {
        fbq("track", "Lead", fbParams);
      } else {
        fbq("trackCustom", name, fbParams);
      }
    }
  }

  function buildPerformerModal() {
    var root = document.getElementById("ch-app") || document.body;
    var overlay = document.createElement("div");
    overlay.className = "ch-perf-overlay";
    overlay.innerHTML =
      '<div class="ch-perf-sheet" role="dialog" aria-modal="true" aria-labelledby="chPerfTitle">' +
      '<button type="button" class="ch-perf-close" aria-label="Close">&times;</button>' +
      '<h3 id="chPerfTitle">Interested in this show?</h3>' +
      '<p class="ch-perf-show"></p>' +
      '<p class="ch-perf-copy">ComedyHouston is testing a better way for local comedians and ' +
      'show producers to connect. Tell us you&rsquo;re interested in performing and ' +
      'we&rsquo;ll try to connect you with the right person.</p>' +
      '<form class="ch-perf-form" novalidate>' +
      '<label for="chPerfIg">Instagram handle *</label>' +
      '<div class="ch-perf-ig"><span>@</span>' +
      '<input id="chPerfIg" name="instagram" type="text" required maxlength="30" ' +
      'placeholder="yourhandle" autocomplete="username" autocapitalize="none" spellcheck="false"></div>' +
      '<label for="chPerfEmail">Email *</label>' +
      '<input id="chPerfEmail" name="email" type="email" required maxlength="120" ' +
      'placeholder="you@example.com" autocomplete="email" spellcheck="false">' +
      '<label for="chPerfLen">Set length *</label>' +
      '<select id="chPerfLen" name="set_length" required>' +
      '<option value="">Select&hellip;</option>' +
      '<option value="5">5 minutes</option>' +
      '<option value="10">10 minutes</option>' +
      '<option value="15">15 minutes</option>' +
      '<option value="20+">20+ minutes</option>' +
      '</select>' +
      '<label for="chPerfClip">Clip URL <span class="ch-perf-opt">(optional)</span></label>' +
      '<input id="chPerfClip" name="clip_url" type="url" maxlength="300" placeholder="https://… (YouTube, Instagram, Drive)">' +
      '<label for="chPerfNote">Short note <span class="ch-perf-opt">(optional)</span></label>' +
      '<textarea id="chPerfNote" name="note" rows="3" maxlength="2000" ' +
      'placeholder="Anything the producer should know — experience, style, availability."></textarea>' +
      '<div class="ch-perf-hp" aria-hidden="true"><label for="chPerfWeb">Website</label>' +
      '<input id="chPerfWeb" name="website" type="text" tabindex="-1" autocomplete="off"></div>' +
      '<p class="ch-perf-msg" role="status" aria-live="polite"></p>' +
      '<button type="submit" class="ch-perf-submit">&#127908; I&rsquo;m interested</button>' +
      '</form></div>';
    root.appendChild(overlay);

    overlay.addEventListener("click", function (e) {
      if (e.target === overlay) closePerformerModal();
    });
    overlay.querySelector(".ch-perf-close").addEventListener("click", closePerformerModal);
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && overlay.classList.contains("open")) closePerformerModal();
    });
    overlay.querySelector(".ch-perf-form").addEventListener("submit", submitPerformerInterest);
    return overlay;
  }

  function openPerformerModal(meta) {
    performerMeta = meta;
    if (!performerModal) performerModal = buildPerformerModal();
    getPerformerToken();

    var showLine = meta.event_name +
      (meta.venue ? " — " + meta.venue : "") +
      (meta.event_date ? ", " + meta.event_date : "") +
      (meta.event_time ? " · " + meta.event_time : "");
    performerModal.querySelector(".ch-perf-show").textContent = showLine;

    // Reset any previous state (form may have been replaced by the
    // thank-you message on a prior submission).
    var sheet = performerModal.querySelector(".ch-perf-sheet");
    var thanks = sheet.querySelector(".ch-perf-thanks");
    var form = sheet.querySelector(".ch-perf-form");
    if (thanks) thanks.remove();
    if (form) {
      form.style.display = "";
      var msg = form.querySelector(".ch-perf-msg");
      msg.className = "ch-perf-msg";
      msg.textContent = "";
      form.querySelector(".ch-perf-submit").disabled = false;
    }

    performerModal.classList.add("open");
    document.body.classList.add("ch-perf-lock");
    var ig = performerModal.querySelector("#chPerfIg");
    if (ig && window.matchMedia && !window.matchMedia("(max-width: 640px)").matches) {
      ig.focus();
    }
    performerGtag("performer_interest_clicked");
  }

  function closePerformerModal() {
    if (!performerModal) return;
    performerModal.classList.remove("open");
    document.body.classList.remove("ch-perf-lock");
  }

  function submitPerformerInterest(e) {
    e.preventDefault();
    var form = e.currentTarget;
    var msg = form.querySelector(".ch-perf-msg");
    var btn = form.querySelector(".ch-perf-submit");
    msg.className = "ch-perf-msg";
    msg.textContent = "";

    var handle = (form.querySelector("#chPerfIg").value || "").trim().replace(/^@/, "");
    var email = (form.querySelector("#chPerfEmail").value || "").trim();
    var setLen = form.querySelector("#chPerfLen").value;
    if (!/^[A-Za-z0-9._]{1,30}$/.test(handle)) {
      msg.className = "ch-perf-msg err";
      msg.textContent = "Please enter your Instagram handle (letters, numbers, dots, underscores).";
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      msg.className = "ch-perf-msg err";
      msg.textContent = "Please enter a valid email so the producer can reach you.";
      return;
    }
    if (!setLen) {
      msg.className = "ch-perf-msg err";
      msg.textContent = "Please pick a set length.";
      return;
    }
    if (!PERFORMER_ENDPOINT) {
      msg.className = "ch-perf-msg err";
      msg.textContent = "Submissions aren’t available right now — please try again later.";
      return;
    }

    btn.disabled = true;
    getPerformerToken().then(function (token) {
      var payload = {
        ch_token: token,
        website: form.querySelector("#chPerfWeb").value,
        instagram: handle,
        email: email,
        set_length: setLen,
        clip_url: (form.querySelector("#chPerfClip").value || "").trim(),
        note: (form.querySelector("#chPerfNote").value || "").trim(),
        // Event metadata captured silently from the card's event object —
        // this is what ties the raised hand to one specific show.
        event_id: performerMeta.event_id,
        event_name: performerMeta.event_name,
        venue: performerMeta.venue,
        event_date: performerMeta.event_date,
        event_time: performerMeta.event_time,
        event_source: performerMeta.event_source,
        is_open_mic: performerMeta.is_open_mic
      };
      return fetch(PERFORMER_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
    }).then(function (r) {
      return r.json().then(function (j) { return { ok: r.ok, body: j }; });
    }).then(function (res) {
      if (res.ok) {
        performerGtag("performer_interest_submitted");
        form.style.display = "none";
        var thanks = document.createElement("p");
        thanks.className = "ch-perf-thanks";
        thanks.innerHTML = "Got it — you’re on the list for this show. " +
          "If it’s a fit, we’ll reach out by email or Instagram to connect " +
          "you with the person who books it.";
        form.parentNode.appendChild(thanks);
      } else {
        btn.disabled = false;
        // A 403 usually means the anti-bot token expired — clear the cache
        // so the next attempt mints a fresh one.
        performerTokenPromise = null;
        msg.className = "ch-perf-msg err";
        msg.textContent = (res.body && res.body.message) ? res.body.message : "Something went wrong — please try again.";
      }
    }).catch(function () {
      btn.disabled = false;
      performerTokenPromise = null;
      msg.className = "ch-perf-msg err";
      msg.textContent = "Network error — please try again.";
    });
  }

  // Fuzzy-match an event to a published comedian post. Exact date + the
  // comedian's name appearing as a substring of the event title. Kept in
  // sync with find_comedian_post_for_event() in comedy-houston.php.
  function findComedianPostForEvent(ev) {
    if (!ev || !ev.date || !ev.name || COMEDIAN_POSTS.length === 0) return null;
    var evDate = ev.date;
    var evNameLower = ev.name.toLowerCase();
    for (var i = 0; i < COMEDIAN_POSTS.length; i++) {
      var p = COMEDIAN_POSTS[i];
      if (p.date !== evDate) continue;
      var c = (p.comedian || "").toLowerCase();
      if (!c) continue;
      if (evNameLower.indexOf(c) !== -1) return p;
    }
    return null;
  }

  function renderCard(ev) {
    var performHTML = renderPerformLink(ev);
    var imageHTML = ev.image_url && isSafeHttpUrl(ev.image_url)
      ? '<img src="' + escapeAttr(cardImageUrl(ev.image_url)) + '" alt="' + escapeAttr(ev.name) + '" loading="lazy" decoding="async" width="640" height="360">'
      : '<div class="card-image-placeholder">' +
        '<span class="venue-icon">&#127908;</span>' +
        '<span class="venue-label">' + escapeHTML(ev.venue) + '</span></div>';

    var priceHTML = formatPrice(ev.price_min, ev.price_max, ev.currency, ev.price_source);

    var statusClass = ev.status || "unknown";
    var statusLabel = (ev.status || "").replace(/_/g, " ");

    var ticketUrl = buildTicketUrl(ev.ticket_url);
    // rel="sponsored nofollow" — monetized outbound links (kept in sync with
    // the SSR renderer in comedy-houston.php).
    // Confirmed-free shows with no ticket link (curated open mics) are
    // walk-up events — "Coming Soon" would wrongly imply tickets are pending.
    var ticketHTML = ticketUrl
      ? '<a class="card-cta" href="' + escapeAttr(ticketUrl) + '" target="_blank" rel="sponsored nofollow noopener">' +
        'Get Tickets <span class="arrow">&rarr;</span></a>'
      : (ev.price_min === 0
        ? '<span class="card-cta" style="opacity:0.7;cursor:default;">Free &mdash; just show up</span>'
        : '<span class="card-cta" style="opacity:0.5;cursor:default;">Coming Soon</span>');

    // If we have an internal comedian post for this event, show a secondary
    // "More info" link. Keeps visitors on our site for the research content
    // before they click out to the ticket vendor.
    var matchedPost = findComedianPostForEvent(ev);
    var moreInfoHTML = "";
    if (matchedPost && matchedPost.wpLink && isSafeHttpUrl(matchedPost.wpLink)) {
      moreInfoHTML = '<a class="card-cta card-cta-secondary" href="' +
        escapeAttr(matchedPost.wpLink) + '">More info</a>';
    }

    return '<article class="event-card">' +
      '<div class="card-image">' + imageHTML +
      (SHOW_SOURCE_BADGES ? '<span class="card-source-badge ' + escapeAttr(ev.source) + '">' + escapeHTML(ev.source === "manual" ? "curated" : ev.source) + '</span>' : '') +
      '<span class="card-status-badge ' + escapeAttr(statusClass) + '">' + escapeHTML(statusLabel) + '</span>' +
      '</div>' +
      '<div class="card-body">' +
      '<div class="card-date-time">' +
      '<span>' + escapeHTML(ev.day_of_week || "") + '</span>' +
      '<span class="separator"></span>' +
      '<span>' + escapeHTML(ev.time || "TBA") + '</span>' +
      (ev.age_restriction ? '<span class="separator"></span><span>' + escapeHTML(ev.age_restriction) + '</span>' : '') +
      '</div>' +
      '<h3 class="card-name">' + escapeHTML(ev.name) + '</h3>' +
      '<div class="card-venue">' +
      (VENUE_PAGES[ev.venue]
        ? '<a href="' + escapeAttr(VENUE_PAGES[ev.venue]) + '">' + escapeHTML(ev.venue) + '</a>'
        : escapeHTML(ev.venue)) +
      '</div>' +
      '<div class="card-footer">' +
      '<div class="card-price">' + priceHTML + '</div>' +
      moreInfoHTML +
      ticketHTML +
      '</div>' +
      performHTML +
      '</div></article>';
  }

  // Performer-booking MVP: secondary text-link CTA under the ticket row,
  // only on events flagged eligible at ingest (performer_requests — see
  // config/performer-requests.json). Kept in sync with render_card_html()
  // in comedy-houston.php.
  function renderPerformLink(ev) {
    if (ev.performer_requests !== true) return "";
    return '<div class="card-perform-row"><button type="button" class="card-perform-link"' +
      ' data-event-id="' + escapeAttr(ev.id || "") + '"' +
      ' data-event-name="' + escapeAttr(ev.name || "") + '"' +
      ' data-venue="' + escapeAttr(ev.venue || "") + '"' +
      ' data-event-date="' + escapeAttr(ev.date || "") + '"' +
      ' data-event-time="' + escapeAttr(ev.time || "") + '"' +
      ' data-event-source="' + escapeAttr(ev.source || "") + '"' +
      ' data-open-mic="' + (ev.is_open_mic === true ? "1" : "") + '"' +
      '>&#127908; Interested in performing?</button></div>';
  }

  // ================================================================
  // HELPERS
  // ================================================================
  function toDateStr(d) {
    var y = d.getFullYear();
    var m = ('0' + (d.getMonth() + 1)).slice(-2);
    var day = ('0' + d.getDate()).slice(-2);
    return y + '-' + m + '-' + day;
  }

  function addDays(d, n) {
    var r = new Date(d);
    r.setDate(r.getDate() + n);
    return r;
  }

  function formatDateLabel(dateStr) {
    var now = new Date();
    var today = toDateStr(now);
    var tomorrow = toDateStr(addDays(now, 1));

    if (dateStr === today) return "Tonight";
    if (dateStr === tomorrow) return "Tomorrow";

    var d = new Date(dateStr + "T12:00:00");
    var days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    var months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

    var diff = Math.floor((d - new Date(today + "T12:00:00")) / (1000 * 60 * 60 * 24));

    var prefix = "";
    if (diff >= 2 && diff <= 6) {
      prefix = "This ";
    } else if (diff >= 7 && diff <= 13) {
      prefix = "Next ";
    }

    return prefix + days[d.getDay()] + " &mdash; " + months[d.getMonth()] + " " + d.getDate();
  }

  function formatPrice(min, max, currency, priceSource) {
    if (min === null && max === null) return '<span class="from">Price TBA</span>';
    if (min === 0 && (max === 0 || max === null)) return '<span style="color:var(--success);font-weight:600;">Free</span>';

    var fmt = function (v) {
      if (currency === "USD") return "$" + v.toFixed(0);
      return v.toFixed(0) + " " + currency;
    };

    // price_source "page" = scraped from the ticket page, where the number
    // includes fees (API prices are face value). Kept in sync with
    // format_price_html() in comedy-houston.php.
    var feesNote = priceSource === "page" ? ' <span class="from">incl. fees</span>' : '';

    if (min !== null && max !== null && min !== max) {
      return '<span class="from">From</span> ' + fmt(min) + '&ndash;' + fmt(max) + feesNote;
    }
    if (min !== null) {
      return '<span class="from">From</span> ' + fmt(min) + feesNote;
    }
    return '<span class="from">Up to</span> ' + fmt(max) + feesNote;
  }

  function escapeHTML(str) {
    if (!str) return "";
    return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function escapeAttr(str) {
    if (!str) return "";
    return str.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

})();
