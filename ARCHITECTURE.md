# Show Lister — Complete Architecture Guide

> **Version:** 2.4.0 | **Last updated:** March 2026 | **Owner:** sanjmanak

---

## Table of Contents

1. [What Is This? (The Simple Version)](#what-is-this-the-simple-version)
2. [Business Value & Intended Audience](#business-value--intended-audience)
3. [System Overview](#system-overview)
4. [Component Deep Dive](#component-deep-dive)
   - [Event Fetcher](#1-event-fetcher-scriptsfetch-eventsjs)
   - [Static Website](#2-static-website-indexhtml)
   - [Blog Post Generator](#3-weekly-blog-post-generator-scriptsgenerate-blog-postjs)
   - [WordPress Plugin](#4-wordpress-plugin-wordpress)
   - [GitHub Actions Workflows](#5-github-actions-workflows)
   - [GitHub Pages Hosting](#6-github-pages-hosting)
5. [Data Flow Diagram](#data-flow-diagram)
6. [Event Data Schema](#event-data-schema)
7. [Secrets & Environment Variables](#secrets--environment-variables)
8. [File Map](#file-map)
9. [Making the Repo Private — Impact Assessment](#making-the-repo-private--impact-assessment)
10. [Security Audit](#security-audit)
11. [Cost & Billing Exposure](#cost--billing-exposure)

---

## What Is This? (The Simple Version)

Imagine you love comedy and live in Houston. There are dozens of comedy shows every week at places like the Houston Improv, The Riot, The Secret Group, and more. But finding them is annoying — you'd have to check Ticketmaster, Eventbrite, and each venue's website separately.

**Show Lister fixes that.** It's a robot that:

1. **Checks Ticketmaster, Eventbrite, and StandupTix venue sites twice a day** for every comedy show happening in Houston (StandupTix venues — like The Riot's new Washington Ave room — are harvested from each site's sitemap + schema.org JSON-LD, configured in `config/standuptix-venues.json`)
2. **Removes duplicates** (the same show often appears on both platforms)
3. **Builds a beautiful dark-themed website** listing every show with dates, prices, and ticket links
4. **Publishes it automatically** — no human has to press any buttons
5. **Every Monday morning**, it uses AI (OpenAI/ChatGPT) to write a blog post about the best shows that week, research the comedians performing, find their Instagram handles, and generate a ready-to-post Instagram caption with a 1080×1080 graphic
6. **Emails the caption + graphic** to somebody so they can post it on Instagram in minutes
7. **Has a WordPress plugin** so the same show listings can be embedded on any WordPress website

The whole thing runs for free on GitHub (hosting, automation, scheduling) with the only costs being the API keys (Ticketmaster and Eventbrite are free; OpenAI costs a few dollars per month).

**Think of it like this:** It's a personal assistant that watches every comedy venue in Houston and keeps a constantly-updated website + weekly Instagram content pipeline running — completely on autopilot.

---

## Business Value & Intended Audience

| Aspect | Details |
|--------|---------|
| **Primary user** | The repo owner — a comedy fan in Houston who wants a personal aggregator |
| **Website visitors** | Anyone looking for Houston comedy shows (friends, social media followers) |
| **WordPress audience** | Visitors to any WordPress site that embeds the plugin |
| **Instagram followers** | People who follow the associated Instagram account for weekly show roundups |
| **Revenue model** | Optional affiliate tracking (Ticketmaster/Eventbrite affiliate IDs via the WordPress plugin) |
| **Competitive advantage** | Automated, zero-maintenance, covers multiple sources, AI-generated content pipeline |
| **Why it exists** | Personal pet project — solves a real annoyance, generates social media content effortlessly |

---

## System Overview

There are **eight major components** that work together:

| # | Component | What It Does | Tech |
|---|-----------|-------------|------|
| 1 | **Event Fetcher** | Pulls shows from Ticketmaster + Eventbrite APIs and StandupTix venue sites, deduplicates, writes JSON + HTML | Node.js script |
| 2 | **Static Website** | The public-facing show listing page (dark theme, filters, search) | Plain HTML/CSS/JS |
| 3 | **Blog Generator** | Weekly AI-written blog post + Instagram caption + hero image | Node.js + OpenAI API |
| 4 | **Comedian Post Generator** | Per-comedian 600-word SEO blog posts with source links and fact-checking | Node.js + OpenAI API |
| 5 | **Social Media Auto-Poster** | Publishes comedian spotlights to Instagram feed + stories, Facebook Page feed + stories, with comedian tagging | Node.js + Meta Graph API |
| 6 | **WordPress Plugin** | Embeds show listings on any WordPress site with filtering, themes, affiliate tracking, GA4 event tracking | PHP + JS + CSS |
| 7 | **GitHub Actions** | Six automated workflows: twice-daily fetch + weekly blog + weekly comedian posts + staggered IG posting + daily "Tonight in Houston" post + daily cleanup of aged Tonight posts | YAML workflow files |
| 8 | **GitHub Pages** | Serves the Instagram graphics in `blog/comedians/images/` (the only thing still hosted there) | GitHub infrastructure |

---

## Component Deep Dive

### 1. Event Fetcher (`scripts/fetch-events.js`)

**~500 lines of Node.js. Zero npm dependencies.** Uses only built-in Node modules (`https`, `fs`, `crypto`, `path`).

#### What it does, step by step:

1. **Fetches from Ticketmaster Discovery API v2**
   - Searches for comedy events within 100 miles of Houston (lat: 29.7604, lon: -95.3698)
   - Also does a venue-specific search for "Houston Improv" (Ticketmaster venue ID: `KovZpZAJledA`)
   - Looks 90 days into the future
   - Post-filters to only keep Texas events
   - Handles HTTP 429 rate limits with automatic retry (exponential backoff: 2s, 4s, 6s)

2. **Fetches from Eventbrite API v3**
   - Pulls from hardcoded comedy organizers:
     - The Riot Comedy Club (organizer ID: `29979960920`)
     - The Secret Group (organizer ID: `20138725138`)
     - Social Comedy Night (organizer ID: `120744254440`)
     - The Den Comedy Club (organizer ID: `120997218882`)
     - Cat Dad Comedy (organizer ID: `120461230041`)
   - Supports pagination (up to 10 pages per organizer)
   - Filters to live events within 90 days

3. **Normalizes** both API responses into a single unified schema (see [Event Data Schema](#event-data-schema))

4. **Deduplicates** using a SHA-256 hash of `name|date|venue` (lowercased, first 16 chars). When duplicates exist across sources, the event with more complete data wins (scored by presence of: image, price, description, ticket URL, time).

5. **Writes `events.json`** — all events as structured data. The WordPress plugin fetches it from raw.githubusercontent.com (and the workflow purges the plugin's cache after each push).

#### Runtime: ~3 seconds

---

### 2. Static Website (retired Sept 2026)

The repo used to carry an 866KB `index.html` with the event data embedded, rewritten twice a day and served from GitHub Pages. It was `noindex`, had no analytics, and nothing linked to it; the WordPress plugin reads `events.json` from raw.githubusercontent.com directly. It was deleted along with the static `blog/index.html` and `blog/comedians/*.html` mirrors (also noindexed, only ever linked from fallback lines in the Monday emails). Only `blog/comedians/images/` is still served from GitHub Pages, because the Instagram poster hands those URLs to Meta.

---

### 3. Weekly Blog Post Generator (`scripts/generate-blog-post.js`)

**~2,100 lines. The AI-powered content pipeline.** Runs once a week (Monday mornings). OpenAI plumbing (model policy, request shapes) lives in `scripts/lib/openai.js`; the small image helpers (URL-shape check, initials placeholder) in `scripts/lib/image-utils.js`. Both are shared with `generate-comedian-post.js`.

#### What it does, step by step:

1. **Reads `events.json`** and filters to this week's events (Monday–Sunday)

2. **Identifies top comedians** — sends the event list to OpenAI and asks it to pick out recognizable names (filters out open mics, showcases, karaoke nights, etc.)

3. **Researches each comedian** — uses OpenAI's Responses API (which has built-in web search) to find:
   - Netflix/HBO/Comedy Central specials (by title)
   - Podcast appearances (Joe Rogan, Kill Tony, Tigerbelly, etc.)
   - Late night TV spots, roasts, viral clips
   - Comedy style and stage presence

4. **Looks up Instagram handles** — web searches for each comedian's official Instagram

5. **Generates the blog post** — AI writes a full HTML blog post with:
   - Day-by-day event groupings (Thursday, Friday, Saturday…)
   - 2-sentence comedian blurbs with specific credits (not generic praise)
   - "Get Tickets" links for each show

6. **Generates a hero creative** — an HTML file (`blog/weekly-hero.html`) that renders a 1080×1080 image with a 3×2 grid of event images (circular crop) and a gradient overlay with the week range

7. **Screenshots the hero** — uses Puppeteer to render the HTML to a PNG (`blog/weekly-hero.png`)

8. **Generates an Instagram caption** — 110–150 words, specific comedian credits, hashtags, @handles, no fluff, 6th-grade reading level

9. **Emails everything** (if SMTP is configured) — sends the hero image + caption to a configured email address so someone can quickly post it to Instagram

#### Files generated:
| File | Purpose |
|------|---------|
| `blog/weekly-hero.html` | Hero creative as HTML (source for screenshot) |
| `blog/weekly-hero.png` | 1080×1080 PNG screenshot (Instagram-ready) |
| `blog/instagram-caption.txt` | Ready-to-paste Instagram caption |
| `blog/top-comedians.json` | Headliner handoff (consumed by `generate-comedian-post.js`) |

**Hero image is required for WordPress publish.** If the hero PNG is missing or the upload fails, the weekly roundup publish is aborted (throws) rather than silently publishing image-less. The slug-dedupe logic below means the next run updates the post in place once the image is available.

**Slug dedupe on WordPress publish.** Before creating a roundup post, the script looks up any existing post with the same slug and `POST /wp-json/wp/v2/posts/{id}` to update in place. Prevents "-2" suffixed duplicates when the workflow is re-run on the same Monday. The per-comedian publisher uses the same pattern.

#### Image policy — the event image, everywhere (`scripts/lib/image-utils.js`)

Every comedian tile, spotlight graphic and WordPress featured image uses the **event's own ticket image**: Ticketmaster (largest 16:9 rendition), Eventbrite (`logo.original`), StandupTix venue card, or Don't Tell's Cloudinary image. It is the image the venue chose for the show and the one the comedian's own promo uses.

Until Sept 2026 the scripts also asked the research call for "headshot pages", scraped them for `<img>` candidates and ran a strict gate (HEAD + real-dimension parse + aspect ratio) before letting a scraped photo replace the event image. The gate stopped the Instagram-glyph class of bug but still let through product shots and logos from official sites (a hot-sauce lineup for Arnez J on the 2026-09-07 hero), and it added a slow, flaky network round per comedian. The whole scrape was retired; git history has it.

What remains in `image-utils.js`:

1. **`isUsableImageUrl(url)`** — cheap URL-shape check against social-CDN profile-glyph patterns and vector/animated extensions. The renderers skip an image that fails it rather than draw junk.
2. **`buildInitialsPlaceholder(name)`** — branded initials SVG for an event with no image at all.
3. **`pickDisplayImage({eventImageUrl, comedianName})`** — event image if usable, otherwise the placeholder. Returns `{displayImage, source: "event" | "initials"}`.

`blog/top-comedians.json` (the handoff to `generate-comedian-post.js`) carries `imageUrl`, `displayImage` and `imageSource` so both Monday scripts agree on the lineup.

#### One tile per EVENT, not per performer

`identifyTopComedians()` answers "which recognizable comedians play Houston this week", so a show with several recognizable names comes back as several entries pointing at the same event. On 2026-09-21 that meant Dan Howell **and** Phil Lester for the one "Dan and Phil" date, plus Arin Hanson **and** Dan Avidan **and** Brian Wecht for the one Starbomb date: the hero rendered five circles showing two pictures, and the handoff would have spent all five spotlight posts on two shows while Martin Amini, Justin Whitehead and Chelby Morgan got none.

`groupComediansByEvent()` collapses those entries on `eventDedupeKey(event)` — normalized title + venue, which also folds a four-night run at one club into a single entry. Each group keeps:

| Field | Meaning |
|---|---|
| `name` | Tile label — the act's name from the event title when it is short and specific ("Dan and Phil", "Starbomb"), else "A & B", else "Headliner + N more" |
| `names` | Every recognizable comedian on that bill, highest-ranked first |
| `show` / `venue` / `date` / `eventKey` | The matched event |

Everything visual is per-event from there: hero tiles, the `/this-week/` cards (which print `names` under the heading when the label is the act's), the backfill's "already covered" check, and the handoff. `topComedians` stays per-person for research and Instagram @-mentions. `generate-comedian-post.js` applies the same `eventDedupeKey` grouping to whichever list it ends up with — handoff or its own OpenAI call — **before** the 5-post cap, so five slots buy five different shows.

#### WordPress publish reliability — per-request timeouts + cumulative budget

WordPress / Hostinger occasionally drop a TCP connection silently mid-upload. The script's `wpRequest`, `wpUploadImage`, and `downloadImage` helpers used to set no client-side timeout, so a hang would wait forever and burn the entire job-level `timeout-minutes` — losing the Instagram caption email along with it. Run #26 was killed exactly that way.

Three layers of defense are now in place:

| Layer | Value | Behavior |
|-------|-------|----------|
| Per-call timeout (JSON) | `WP_REQUEST_TIMEOUT_MS = 30_000` | `req.setTimeout()` destroys the socket and rejects with a clear `... timed out after 30000ms` error |
| Per-call timeout (media upload) | `WP_UPLOAD_TIMEOUT_MS = 60_000` | Larger budget for the hero PNG payload |
| Cumulative budget | `WP_TOTAL_BUDGET_MS = 8 * 60 * 1000` | `wpDeadline` is armed at the start of Step 7; every subsequent WP call short-circuits with a `budget-exceeded` error once the wall-clock blows past it |

Every `wpRequest` / `wpUploadImage` / `downloadImage` failure is already swallowed by the existing try/catch around Step 7 ("Publishing weekly roundup to WordPress…"), which `console.warn`s and continues. So the script always exits cleanly within ~10 minutes worst-case, the workflow's `Commit and push blog post` step still runs, and the email step still ships the hero PNG + Instagram caption to the operator's inbox even if the WordPress publish failed.

The workflow YAML reinforces the same idea: every step from `Commit and push blog post` onward runs under `if: ${{ !cancelled() }}`, so a non-zero exit from `node scripts/generate-blog-post.js` no longer skips the email. Job-level `timeout-minutes` is now `20` (down from 30), and the script's per-call + cumulative timeouts mean it should never come close to that ceiling.

#### OpenAI models used (`scripts/lib/openai.js`):
- **`OPENAI_MODEL`** (default `gpt-5.6-terra`, $2 in / $12 out per 1M tokens) — blog writing, comedian identification, research, fact-check, polish, captions. Replaced `gpt-4o` ($2.50 / $10) in Sept 2026 at roughly the same cost; Chat Completions calls run with `reasoning_effort: "low"` and `max_completion_tokens` (reasoning models reject a non-default `temperature`, so it is only sent when effort is `"none"`).
- **`OPENAI_MODEL_LIGHT`** (default `gpt-5.6-luna`, $0.20 / $1.20) — the show-tag classifier in `lib/classify-show-tags.js` (JSON mode, no reasoning). Replaced `gpt-4o-mini`.
- **Chat Completions API** (`/v1/chat/completions`) — everything except research
- **Responses API** (`/v1/responses`) with the `web_search` tool ($10 per 1k calls plus search content at model rates; `web_search_preview` is kept only for gpt-4o) — comedian research, Instagram handle lookup

Both env vars are plain overrides, so a bad model day is an env change, not a code change.

#### OpenAI call reliability — timeouts + transient retry

Every request goes through `postJsonWithRetry()`: a socket timeout (120s for Chat Completions, 180s for Responses) plus `OPENAI_MAX_ATTEMPTS` (default 2) tries on the classes a retry can actually fix — socket timeout, `ECONNRESET` / `ETIMEDOUT` / DNS blips, 408, 409, 429, 5xx — with a `OPENAI_RETRY_BASE_MS` × attempt backoff. A 400 or 401 is deterministic and still fails immediately, so a bad key alerts in seconds rather than minutes.

The blog body is the longest single generation (60–70 events in, a full HTML post out) and gets its own budget: `BLOG_BODY_TIMEOUT_MS` (default 240s) and `BLOG_BODY_ATTEMPTS` (default 3). Run #77 (2026-09-21) died on a single 120s timeout on exactly that call, four minutes into a run that had already paid for identification, research and the hero render — and because the caption and `weekly-meta.json` are written *after* it, the auto-post then skipped on stale meta and the creative email went out carrying the previous fortnight's caption. Hence also the freshness gate on the email step (below).

---

### 3b. Per-Comedian SEO Blog Post Generator (`scripts/generate-comedian-post.js`)

> **October 2026:** the per-show spotlight POST this section describes is
> retired. The same Monday run, headliner selection, research and editing
> passes now feed one evergreen PAGE per comedian at `/comedians/{slug}/`
> (see [§3c](#3c-comedian-pages--month-pages-october-2026)); the Instagram
> graphics, captions and week-keyed manifests are unchanged. The prompt
> details below that mention a title, a ticket link in the prose or show
> facts no longer apply; the research call and the fact-check/polish roles
> do.

**~2,050 lines of Node.js. Zero npm dependencies.** Runs once a week (Monday mornings, shortly after the weekly blog post), generating for the week **three weeks out** (`LEAD_WEEKS`, default 3). Shares the OpenAI and image helpers with `generate-blog-post.js` (see §3 above); the Instagram graphic templates live in `scripts/lib/comedian-graphics.js` so `ensure-comedian-graphics.js` can rebuild a missing PNG identically.

#### What it does, step by step:

1. **Reads `events.json`** and filters to this week's events (Monday–Sunday)

2. **Identifies headliners** — prefers `blog/top-comedians.json`, a handoff file written by `generate-blog-post.js` earlier on Monday. This guarantees the weekly roundup and the per-comedian posts cover the exact same shows and saves one OpenAI call. Falls back to its own OpenAI call (with JSON-array extraction as a second-chance parser) only if the handoff file is missing or stale (different `week_range`). Either way the list is deduped by name **and** by event (`eventDedupeKey`) before the 5-post cap, so co-headliners of one bill produce one post rather than three identical ones.

3. **For each headliner, runs a 4-call pipeline:**

   **Call 1 — Deep Research** (OpenAI Responses API with web search):
   - Full bio, hometown, career arc
   - Specific specials (title, platform, year)
   - Podcast appearances, TV spots, viral moments
   - Comedy style description
   - Instagram handle
   - **`recent_hook`** — the freshest piece of news about this comedian (last 90 days ideally), with verbatim quote, publication, URL, and date. The blog post is built around this hook so the lede is fresh, not the same Daily-Show / Netflix-special default that every other write-up uses.
   - **`unverifiable_claims_to_avoid`** — explicit do-not-use list of "facts" surfaced in low-quality sources. The writer is told these are forbidden, which structurally blocks credit hallucinations.
   - **Source URLs** (Wikipedia, IMDB, Netflix, YouTube, interviews) — 3-6 verified URLs per comedian

   **Call 2 — Write the Blog Post** (OpenAI Chat Completions):
   - **400-word hard ceiling** (down from 600 — shorter forces the model to cut padding, which is where most AI-voice lives)
   - System prompt includes a **voice anchor**: a real human-written paragraph in the target register, with annotation explaining what it does. Models imitate provided samples far better than they follow style descriptions.
   - **Absolute fact rules**: the writer can ONLY state facts present in the research JSON. No "reasonable inferences," no paraphrased quotes, no credits not in the verified list.
   - SEO title with comedian name + city + venue
   - **Banned structures** (separate from banned phrases): no "X isn't just Y, it's Z," no rhetorical questions, no atmospheric openings ("in the dim glow of"), no closing reassurance ("boundaries blur"), no metaphor stacking, no tricolons, the literal word "scalpel" forbidden.
   - **3-4 source hyperlinks** woven naturally into the text
   - Comedy Houston footer with links to homepage and contact page

   **Call 3 — Fact-Check Pass** (OpenAI Chat Completions):
   - Compares draft against research data and **silently removes** any claim not supported by the research (no `[VERIFY]` markers — the post must read as final)
   - Strips generic sentences, unverified adjectives, fabricated quotes, rhetorical questions, "isn't just" constructions, CTA paragraphs
   - Preserves source hyperlinks and footer

   **Call 4 — Polish Pass** (OpenAI Chat Completions):
   - Copy-chief style + rhythm tightening on the fact-checked draft
   - Cannot add new facts — only cuts and rearranges
   - Enforces 400-word ceiling by cutting the weakest paragraph entirely if over
   - Same "no editor flags" rule as fact-check

   **Final safety net — `stripEditorMarkers()`**: a regex pass that removes any `[VERIFY]`, `[CHECK]`, `[CITATION NEEDED]`, `[TODO]`, `[CONFIRM]`, `[FACT-CHECK]` tokens that slipped past both LLM passes. The published post is guaranteed to have no bracketed editor notes.

4. **Uses the event image.** The matched event's `image_url` is the WordPress featured image, the `og:image`, the static page hero and the photo on the Instagram square / portrait / story graphics (skipped on the graphics only if `isUsableImageUrl()` rejects the URL shape). No scraping, no second network round.

   **Cleanup is date-scoped.** At startup the script prunes only files whose slug date is more than two days in the past. It used to wipe `blog/comedians/images/` entirely, which with the 3-week lead deleted the *current* week's PNGs every Monday and made the next IG run 404 (2026-09-07). `delete-comedian-blog-posts.js` remains the real reaper.

   **WordPress hero figure is centered.** The inline `<figure>` at the top of the post carries `aligncenter` plus `width:fit-content; margin:auto`, so the Astra theme's figure box-shadow hugs the image instead of drawing a full-width white box with a square poster stuck to its left edge. Plugin CSS v2.16.0 applies the same rule to older posts.

5. **Writes individual HTML files** to `blog/comedians/` — one per comedian

6. **Generates an index page** listing all comedian posts for the week

7. **Writes a manifest.json** with post metadata (comedian name, venue, date, image URL, slug) — used by Phase 2 WordPress auto-publishing

#### Files generated:
| File | Purpose |
|------|---------|
| (WordPress) `/{slug}/` | The comedian post itself lives only on comedyhouston.com |
| `blog/comedians/manifest-YYYY-MM-DD.json` | Post metadata + `manifest_version` stamp, keyed by the Monday of the week it covers (used by the IG poster, the self-heal script and the reaper) |
| `blog/comedians/images/{slug}-{square,portrait,story}.{html,png}` | Designed Instagram graphics (event image + name / date / venue) |
| `blog/comedians/email-attachments.txt` | Exact PNG list for this run's email (images/ holds three weeks of graphics at once) |
| `blog/top-comedians.json` | Headliner handoff written by the weekly blog generator and consumed by this script so both workflows agree on the comedian list |

#### Cost per run:
~$0.15–0.35 per comedian (research with web search, write, fact-check, polish, caption). Typical weekly run with 3–5 comedians: **$0.60–1.75**.

#### Show-details guarantee (retired October 2026)

`scripts/lib/show-details.js` and `backfill-show-details.js` inserted "Name
plays Venue on Date. Get Tickets." into spotlight posts whose prose lacked
the show logistics. The evergreen comedian pages carry no logistics in the
prose at all: dates, venues and ticket links are rendered live by the
plugin's performer shortcode. Both files were deleted; git history has them.

#### Source-link verification (`scripts/lib/link-check.js`)

The writer cites URLs from the research but invents one now and then (`youtube.com/watch?v=xyz123` shipped in the Martin Amini spotlight, 2026-09-01), and the fact-checker "preserves all hyperlinks to real source URLs" with no way to know which are real. After sanitizing, `verifyOutboundLinks()` fetches every external link in the body: YouTube URLs go through the oEmbed endpoint (a bad video id still renders a 200 page, oEmbed answers 400/404), everything else is a short GET following redirects. Dead links (404/410, or oEmbed rejecting the id) are **unwrapped**, keeping the sentence text and dropping the citation. 403/429/5xx/timeouts are inconclusive and left alone, as are internal comedyhouston.com links and ticket links. (The retired `backfill-show-details.js` used to run the same pass on live posts.)

#### WordPress publishing — preflight & error logging

Before any OpenAI call, `wpPreflight()` calls `GET /wp-json/wp/v2/users/me?context=edit`. A 403, 408, 429, 5xx or network error is retried up to `WP_PREFLIGHT_ATTEMPTS` (4) times with `WP_PREFLIGHT_RETRY_MS` (35s) between tries: Hostinger's edge ("hcdn") intermittently serves the GitHub runner a 403 "Checking your browser" page instead of the API (2026-09-07, 2026-09-22), and it clears within minutes. A 401 or 400 is deterministic and fails on the first try. If the preflight never passes the run exits 1 **before any OpenAI spend** and the workflow's failure alert fires; re-dispatch once the host is reachable. `WP_PREFLIGHT_SOFT=1` restores the old carry-on behaviour (graphics + captions + manifest without WordPress) for a deliberate graphics-only run. It used to carry on by default: the 2026-09-22 backfill paid for five posts it could not publish and committed a manifest with no `wpLink` for the IG poster.

`wpRequest()` errors now include the HTTP method, path, a relevant subset of response headers (`content-type`, `www-authenticate`, `x-litespeed-cache`, `cf-ray`, `server`), and the first 1500 chars of the response body — enough to distinguish credential failures (`rest_not_logged_in` JSON) from host firewall blocks (HTML body, no JSON code) from payload validation errors (`rest_invalid_param`) from rate-limiting (429).

---

### 3c. Comedian pages & month pages (October 2026)

Two page types built from data the site already had, aimed at the queries
the venue sites cannot own: "comedians coming to houston", "[comedian]
houston", and "comedy shows in houston [month] [year]".

#### Comedian pages — `/comedians/{slug}/`

**Before.** Every Monday the generator wrote up to five per-show spotlight
POSTS for the week three weeks out (`/dave-chappelle-toyota-center-tx-2026-
10-28/`), each a 400-word article about one date, deleted the week after the
show by the reaper. The pages that earned the most clicks on the site were
thrown away as soon as they had any history, the slugs leaked legal names
and Ticketmaster venue strings into titles, and a returning comedian got a
brand-new URL and a brand-new OpenAI bill.

**Now.** One evergreen WordPress PAGE per comedian, child of the
`/comedians/` hub, titled "{Name} in Houston". Parts, top to bottom:

| Part | Source | Updates |
|---|---|---|
| Poster | the event image, uploaded to the media library once per distinct URL | on publish |
| Upcoming shows | `[comedy_houston_performer name=".." match="a|b" slug=".."]` — the plugin filters events.json by match terms at request time and renders cards + Event JSON-LD, an empty state when nothing is on sale, and an "Also coming to Houston" strip of other comedians with dates | live, every request |
| Profile | 250–400 words from `lib/comedian-profile-writer.js`: research → write → fact-check → polish. Stage name only (never the research's legal name), no show logistics, every news item dated | written once, rewritten after `REWRITE_AFTER_DAYS` (180) |
| Past Houston shows | registry history | on publish |
| Title / H1 / description | `{performer_next_short}` / `{performer_next_h1}` / `{performer_next_sentence}` tokens → "Oct 28 at Toyota Center" while a date is on sale, "Shows, Tickets and Dates" after | live, every request |

The source of truth is `blog/comedians/registry.json` (`lib/comedian-
registry.js`): one record per comedian with slug, name, match terms,
profile HTML, the research JSON it came from, `sameAs` links, Instagram
handle, WordPress page id/URL, every Houston date seen, the retired
spotlight slugs (`legacy_slugs`), and a `live`/`archived` status. The
plugin reads a compact projection, `blog/comedians/comedians-index.json`
(name, match terms, page URL, legacy slugs), with a one-hour transient.

**Match terms.** The performer filter is a normalized-substring test on the
event title (accents stripped, punctuation dropped — `normalizeName()` in
the registry and `normalize_match_text()` in the plugin must agree). When a
headliner's show title does not contain their name ("Kill Tony" for Tony
Hinchcliffe) the generator adds the whole title as a term, so the page lists
it without matching anything broader.

**Monday run, per headliner** (`generate-comedian-post.js`):

1. find or create the registry record; record every night of the run;
2. if the profile is missing or older than `REWRITE_AFTER_DAYS`: research,
   write, fact-check, polish, sanitize, verify links. Otherwise reuse it —
   a returning comedian costs no OpenAI spend beyond the caption;
3. publish/update the page (`lib/comedian-page.js`): looked up by stored id,
   then by slug under the hub, so re-runs update in place; schema =
   ProfilePage → Person (+ sameAs) + BreadcrumbList; `ch_performer` meta
   carries the name/match/slug the tokens and the shortcode read;
4. write the per-show Instagram graphics + caption and the week manifest
   exactly as before (`slug`, `date`, `venue`, `caption`, `graphicFiles`;
   `wpLink` now points at the page, `wpType: "page"`, `comedianSlug`);
5. adopt any legacy spotlight post for the same comedian: its slug goes
   into `legacy_slugs`, its manifest entry is repointed at the page;
6. rewrite `spotlight-index.json` (event-card "More info" links, unchanged
   contract) and `comedians-index.json`.

**Backfills run one at a time.** `registry.json`, `comedians-index.json` and
`spotlight-index.json` are single files rewritten by every run, and the
workflow's rebase-then-push cannot merge two runs' edits (2026-10-15: three
`lead_weeks` dispatches queued at once; GitHub's concurrency queue dropped
the middle one and let the third start before the first had pushed, and its
push died on a registry conflict). Dispatch the next run only after the
previous one shows green. A run whose push failed has still published its
pages; re-running it adopts them by slug and only re-spends the research.

**Redirects.** A 404 for a dated slug (`/{anything}-YYYY-MM-DD/`) is looked
up in the comedians index: a `legacy_slugs` hit 301s to the comedian page,
an archived comedian's slug 301s to the hub. Old Instagram links never dead-
end.

**Cleanup** (`delete-comedian-blog-posts.js`, daily): legacy spotlight posts
whose comedian page is live are deleted immediately (the 301 takes over);
finished-week manifests are archived and their local graphics removed, as
before; a comedian with no upcoming date and no date in `COMEDIAN_STALE_DAYS`
(365) has their page moved to the WordPress trash and their registry record
archived — profile and history kept, so a comeback republishes at the same
URL for free. Nothing stale stays indexable; nothing is lost.

**Hub.** `/comedians/` (in `config/landing-pages.json`, also created on
demand by the generator) renders `[comedy_houston_comedians]`: every
comedian with a page and a date on sale, soonest first, then the other
headliner-flagged shows (unlinked), then the month navigation.

#### Month pages — `/comedy-shows-houston-{month}-{year}/`

`scripts/sync-month-pages.js` (daily, `sync-month-pages.yml`) keeps one
page per FUTURE month whose first day is within 60 days — events.json holds
90 days, so a month is published only once it is fully inside the data
window. Body: a short intro, `[comedy_houston_months]` (navigation with
live counts), `[comedy_houston month="2026-11" show_summary="true" ...]`
(the plugin renders "226 shows at 20 venues … Headliners in November …"
then every card, server-side, no listings JS), planning copy and a three-
question FAQ (FAQPage schema).

When the month becomes current the sync trashes the page and the plugin
301s the URL to the evergreen `/houston-comedy-shows-this-month/` post, so
"november 2026" has one URL in October and hands its signals to the
current-month page on November 1st; nothing dated accumulates. The
evergreen post gets the month navigation prepended once and a
`{month_year}` title/description, additively.

#### Headliner stamp

`fetch-events.js` stamps every event with `headliner` (bool) and
`venue_tier` using the "just announced" rules in `lib/announce-rules.js`
(venue tiers, junk-title and recurring-series filters) with the lead-time
floor switched off (`ignoreLead`). The month summary and the hub's unlinked
list read it, so notability lives in one config file.

#### Server-rendered pages and the listings JS

`comedy-houston.js` re-renders `#chMain` from events.json with its own
filter set and knows nothing about a month or a performer, so month pages
and comedian pages never enqueue it (`ch-static`). They keep the stylesheet,
cards and JSON-LD; the "Interested in performing?" button (a JS modal) is
suppressed; ticket clicks are reported to GA4/Meta by an inline footer
tracker with the same parameters as the JS. New markup styles ride inline
for the same reason the tracker does: Hostinger's FTP rejects the CSS file.

#### Cache & sitemap

All four shortcodes get the midnight-Central `Cache-Control` and are purged
on every data change. Month pages and the hub are in the `lastmod` bump
(their content really changes with the data); comedian pages are not — a
sitemap claiming two hundred pages changed twice a day is one Google stops
believing. A comedian page's `lastmod` moves when the generator re-saves it.

### 4. WordPress Plugin (`wordpress/`)

**SEO-plugin reconciliation (August 2026).** This site runs Rank Math, and
an active SEO plugin owns titles, descriptions, robots directives and the
XML sitemap. Two bugs came from talking past it rather than to it:

- **Titles were static while H1s were dynamic.** `filter_document_title()`
  bails whenever an SEO plugin is active, so `_ch_meta_title` — the string
  the landing-page sync writes from `config/landing-pages.json` — was never
  used on this site at all. The H1 carried live dates (it comes from our own
  `_ch_h1` meta) while the SERP-visible `<title>` stayed frozen. Expanding
  tokens on the SEO plugin's output was not enough: its stored string never
  contained a token to expand. `filter_seo_plugin_title()` now returns
  `_ch_meta_title` (expanded) when it is set, and passes the plugin's own
  title through otherwise. Consequence: for pages in `landing-pages.json`,
  editing the title in Rank Math's UI has no effect — that file is the
  source of truth and the sync workflow is how you change them.
- **Sitemap and robots contradicted each other on 15 URLs.**
  `emit_noindex_meta()` used to print our own `noindex` tag unconditionally,
  reasoning that Google takes the most restrictive directive when robots
  tags conflict. True — the pages were noindexed — but Rank Math still
  believed they were indexable and kept all 15 in its sitemap, which is its
  own Search Console error and burns crawl budget. The plugin now tells the
  SEO plugin instead of shouting over it: `force_noindex_robots()` on
  `rank_math/frontend/robots` and `wpseo_robots_array`, and
  `exclude_noindexed_from_sitemap()` on `rank_math/sitemap/entry`. Our own
  tag is emitted only when no SEO plugin is active. `_ch_allow_index`
  remains the per-post override in both paths.

**Retired: the "This Weekend" blog post.** `updateWeekendPost()` in
`generate-blog-post.js` republished `/houston-comedy-shows-this-weekend/`
weekly. It duplicated the evergreen `/this-weekend/` page — same 31-event
ItemList, both indexable, both self-canonical — so the two competed for one
query. Redirecting was not sufficient on its own: the function recreated the
post with `status: "publish"` whenever it was missing, so drafting or
deleting it in WP admin only bought a week before it reappeared in the
sitemap. Publishing is removed; the URL 301s in the plugin.

This was deliberately **not** done by disabling `generate-blog-post.yml`.
That workflow also produces the weekly hero, the Instagram caption and
`top-comedians.json`, which `post-weekly-roundup.js` consumes — killing the
workflow would have silently killed the weekly social post with it. The
Thursday cron *is* gone, because its only output was that post; leaving it
would have spent OpenAI calls every week writing copy for an unreachable
URL. A manual dispatch on any day now does the full run.

**Past-event handling (August 2026).** Google Search Console reports an
`offers.availability: InStock` on a past `startDate` as an error, and
repeated invalid event markup is how a domain's event data stops being
trusted — not just the one URL. Three fixes, all at render time:

- `strip_past_event_offers()` removes `offers` from any event node whose
  start time has passed, applied in `emit_comedian_schema_head()`. **This
  deliberately does not live in `generate-comedian-post.js`.** The generator
  writes the graph once at publish, when the offers are accurate; a fix
  there would only protect future posts and leave the whole published
  archive emitting InStock forever, needing a backfill job that can fail.
  Guarding on output fixes the entire back catalogue at once and keeps
  working as each show ages out. `eventStatus` stays `EventScheduled` — the
  show was scheduled and it happened; `EventCancelled` would be a false
  claim.
- `render_jsonld()` applies the same rule per event. The weekend filter
  deliberately keeps Friday/Saturday shows visible through Sunday so a
  Sunday visitor sees the whole weekend, which means `/this-weekend/`
  carries past events two days out of seven and had the identical defect.
- `prepend_past_event_notice()` puts a "This show has already happened"
  banner on dated posts whose show is over, linking to `/tonight/`. Without
  it those posts stay in the present tense for a show that happened last
  week, and each is a dead end rather than a link to the page we want
  ranking.

Two thresholds, on purpose: `event_has_started()` (start time) governs
offers, because tickets are not InStock once doors open;
`event_has_finished()` (endDate, or start + 3h) governs the banner, because
"this show has already happened" at 8:05pm on the night would be a lie to a
reader standing outside the venue.

**Truthful sitemap `lastmod`.** Listing pages render from `events.json`
through a shortcode and are never re-saved, so `post_modified` froze on the
day each page was created — sitemaps advertised a three-week-old `lastmod`
on pages whose bodies change twice daily. Google reads `lastmod` as its
recrawl signal, so it stops coming back, keeps serving an old snapshot, and
any stale markup in that snapshot stays indexed: the frozen `lastmod` is
upstream of the schema problem rather than a separate one.
`bump_listing_lastmod()` moves it from `refresh_events_and_purge()`, and:

- the front page is added explicitly. It renders the same twice-daily data
  through the theme's front-page template rather than the shortcode, so
  `listing_page_ids()` missed it and its `lastmod` sat 22 days stale on the
  most important URL on the site.

- only when the events hash **actually changed**, never on `$force` alone.
  A manual webhook re-fire is not new content, and claiming a change that
  didn't happen is the fastest way to have Google stop believing `lastmod`.
- via raw SQL, not `wp_update_post()`. That function re-saves
  `post_content` through `wp_kses` when no user is present — exactly the
  case under WP-Cron — and would quietly rewrite the pages' HTML on a
  schedule. The cache invalidation it would have provided is done
  explicitly instead: `clean_post_cache()` plus the existing LiteSpeed
  purge, which runs on the same refresh.

**Dynamic date tokens in titles, descriptions and H1s.** A listing page's
real advantage in a SERP snippet is that it is *current*: "Comedy Shows in
Houston This Weekend — Aug 14–16, 2026" tells a searcher the page knows what
weekend it is, while "Comedy Shows in Houston This Weekend" does not. The
alternative — minting a dated URL per week — splits authority across URLs
that go stale, so the evergreen URL renders live dates at request time
instead. `meta_title`, `meta_description` and `h1` in
`config/landing-pages.json` may contain:

| Token | Renders as |
|---|---|
| `{weekend_range}` | `Friday, August 14 – Sunday, August 16, 2026` |
| `{weekend_range_short}` | `Aug 14–16, 2026` |
| `{week_range}` | `August 14 – August 16, 2026` |
| `{today}` / `{today_long}` / `{today_short}` | `Friday, August 14` / `…, 2026` / `Fri, Aug 14` |
| `{month_year}` / `{year}` | `August 2026` / `2026` |

Design points:

- **Token presence IS the opt-in.** `expand_date_tokens()` returns any
  string without a `{` untouched, so a page gets live dates only if whoever
  wrote its title asked for them. No feature flag to forget.
- **Short forms exist for the `<title>` budget.** Google truncates around 60
  characters and `{weekend_range}` alone is 43 of them. Use the short token
  in `meta_title`, the long one in `h1` where there is no length limit.
- **`h1` is a separate meta (`_ch_h1`), not the post title.** `the_title()`
  also feeds nav menus, breadcrumbs and the admin list; a literal
  `{weekend_range}` there would be worse than the static heading it
  replaced. `filter_entry_title()` is fenced to the main-loop render of the
  queried page via `in_the_loop() && is_main_query()`.
- **Works with or without an SEO plugin.** When none is active the existing
  `pre_get_document_title` path expands the tokens. When Yoast, Rank Math,
  AIOSEO or SEOPress owns the title, it also owns the stored string — so
  the same expander is registered on each plugin's title/description filter.
  Without that, an SEO-plugin site would render the literal `{weekend_range}`.
- **One weekend window, two consumers.** `weekend_window()` is shared by
  `filter_events()` and `date_tokens()`, so the dates in the headline can
  never disagree with the events listed under them. It looks BACKWARD on
  Sat/Sun so a Sunday visitor still sees the whole weekend.
- **Caching.** `send_cache_headers()` already expires listing pages at the
  next Houston midnight, which covers a daily-changing title. Note the
  existing README caveat: a host-level full-page cache that ignores
  `Cache-Control` must exclude these pages, or the dates freeze.



**Version 2.4.0. ~900 lines of PHP + 460 lines of JS + 639 lines of CSS.**

A full-featured WordPress plugin that embeds show listings on any WordPress site.

#### Installation:
1. Upload the `wordpress/` folder as `comedy-houston/` to `/wp-content/plugins/`
2. Activate in WordPress Admin → Plugins
3. Configure at Settings → Comedy Houston
4. Add `[comedy_houston]` shortcode to any page

#### Features:

| Feature | Details |
|---------|---------|
| **Data source** | Fetches `events.json` from GitHub (`raw.githubusercontent.com`) — cached for 1 hour via WordPress transients |
| **Three themes** | Dark, Light, Auto (follows OS dark mode preference) |
| **Filtering** | Time period, venue, source, max price, open mic toggle |
| **Sorting** | Date, price, name |
| **Affiliate tracking** | Redirects ticket links through the WordPress site, appending Ticketmaster/Eventbrite affiliate IDs. Logs clicks to a database table with hashed IPs |
| **GA4 event tracking** | Fires `gtag('event', 'ticket_click')` with comedian name, venue, price, and outbound URL on every "Get Tickets" click. Works with Google Site Kit's existing gtag injection. |
| **SEO** | Server-side rendering for Googlebot, JSON-LD structured data, Open Graph meta tags |
| **Shortcode params** | `filter`, `max_price`, `venue`, `source`, `theme`, `title`, `show_hero`, `show_controls`, `show_footer`, `show_venue_filter`, `show_sort`, `show_open_mic`, `type` |

#### Admin settings:
- GitHub username/repo (where to fetch `events.json` from)
- Color scheme
- Ticketmaster/Eventbrite affiliate IDs
- Click tracking on/off
- Shows click stats in admin panel

#### Admin click analytics dashboard:
The Settings → Comedy Houston page displays:
- **Clicks today** and **total clicks** summary banner
- **Top 10 clicked links today** — table with readable show names extracted from URLs, click counts
- **Top 10 clicked links last 30 days** — same format, wider window
- Show names are extracted from Ticketmaster/Eventbrite URL slugs for human-readable display

#### Database table (`wp_ch_clicks`):
Logs every ticket click with: timestamp, original URL, final URL (with affiliate params), hashed IP, user agent, referer.

---

### 5. GitHub Actions Workflows

#### Workflow 1: Update Events (`.github/workflows/update-events.yml`)

| Field | Value |
|-------|-------|
| **Schedule** | Twice daily: `0 14 * * *` and `0 0 * * *` UTC (~8 AM and ~6 PM Central) |
| **Manual trigger** | Yes (`workflow_dispatch`) |
| **What it runs** | `node scripts/fetch-events.js` |
| **Secrets used** | `TICKETMASTER_API_KEY`, `EVENTBRITE_TOKEN` |
| **Commits** | `events.json` (only if changed) |
| **Commit message** | `Update events data — {timestamp in CT}` |

#### Workflow 2: Generate Blog Post (`.github/workflows/generate-blog-post.yml`)

| Field | Value |
|-------|-------|
| **Schedule** | Weekly: `0 15 * * 1` UTC (Monday ~9–10 AM Central) and `0 15 * * 4` UTC (Thursday weekend-post refresh) |
| **Manual trigger** | Yes (`workflow_dispatch`) |
| **What it runs** | `generate-blog-post.js` (which calls `screenshot-hero.js` inline) → `git commit/push` → email (conditional) |
| **Secrets used** | `OPENAI_API_KEY` + optionally all SMTP secrets |
| **Commits** | `blog/weekly-hero.html`, `blog/weekly-hero.png`, `blog/instagram-caption.txt`, `blog/top-comedians.json`, `blog/weekly-meta.json` |
| **Job timeout** | `timeout-minutes: 20` (down from 30 — script-side per-call WP timeouts make this a fail-safe, not the primary kill switch) |
| **Auto-post** | After the commit/push, `post-weekly-roundup.js` posts the hero + caption to IG feed (anchor) + FB feed via `scripts/lib/meta-api.js`. Freshness is proven by `blog/weekly-meta.json` (written only when this week's caption + hero both exist); `blog/weekly-post-state.json` is week-keyed so Thursday runs and re-runs can't double-post; the hero URL carries a week-keyed cache-buster so the raw CDN can't serve last week's PNG. |
| **Email** | Sends whenever `SMTP_SERVER` is set AND the caption + hero files exist on disk AND `blog/weekly-meta.json` names the current week — now a receipt/backup for the auto-post rather than a to-do. The freshness gate matters because last week's caption and hero are *always* in the checkout: when generation died partway (runs #76 and #77), the old existence-only check mailed those stale files out as "this week's creative", twice, with a comedian whose show had already happened. Crucially, the `Commit and push`, auto-post, and email steps all run under `if: ${{ !cancelled() }}` — so if `node scripts/generate-blog-post.js` exits non-zero (e.g. WordPress publish failure), the operator still gets the Instagram caption + hero PNG by email and can post manually. |

#### Workflow 3: Generate Comedian Posts (`.github/workflows/generate-comedian-posts.yml`)

| Field | Value |
|-------|-------|
| **Schedule** | Weekly: `0 16 * * 1` UTC (Monday ~10–11 AM Central, 1 hour after blog post) |
| **Manual trigger** | Yes (`workflow_dispatch`) |
| **What it runs** | `generate-comedian-post.js`, then `screenshot-comedian-graphics.js` (Puppeteer renders the square / portrait / story HTML to PNG) |
| **Secrets used** | `OPENAI_API_KEY`, `WP_*`, SMTP |
| **Commits** | `blog/comedians/manifest-YYYY-MM-DD.json`, `blog/comedians/*-caption.txt`, `blog/comedians/images/*` |
| **Cost** | ~$0.60–1.75 per run (5 API calls per comedian, typically 3–5 comedians) |

#### Workflow 4: Social Media Auto-Poster (`.github/workflows/post-to-instagram.yml`)

| Field | Value |
|-------|-------|
| **Schedule** | Every 6 hours: `0 4,10,16,22 * * *` UTC (covers Mon 4pm CT onward) |
| **Manual trigger** | Yes (`workflow_dispatch`) |
| **What it runs** | `ensure-comedian-graphics.js` (rebuilds any missing designed PNG for the current week), `refresh-live-creative.js` (one 1080×1080 screenshot of each published post, the week of the show, as the carousel's second slide), then `post-to-instagram.js` — posts the next comedian across 4 channels |
| **Secrets used** | `INSTAGRAM_ACCESS_TOKEN`, `INSTAGRAM_USER_ID` |
| **Commits** | `blog/comedians/ig-post-state.json` |
| **Cost** | Free (Meta Graph API has no per-call cost) |

#### Workflow 5: Tonight in Houston (`.github/workflows/post-tonight.yml`)

| Field | Value |
|-------|-------|
| **Schedule** | Daily: `0 20 * * *` UTC (~3 PM CDT / 2 PM CST) |
| **Manual trigger** | Yes (`workflow_dispatch`) |
| **What it runs** | `generate-tonight-post.js` (graphic + caption) → commit/push → `post-tonight.js` (IG story + FB story; stories only since 2026-09-30, the feed square was retired) |
| **Secrets used** | `INSTAGRAM_ACCESS_TOKEN`, `INSTAGRAM_USER_ID` |
| **Commits** | `blog/tonight/tonight-{date}-*.png/.txt`, `tonight-meta.json`, `tonight-post-state.json` |
| **Cost** | $0 — no OpenAI calls; the creative is a deterministic typographic lineup card |

The daily post guarantees at least one Instagram post per day regardless of
how many recognizable comedians the weekly pipeline found. Key design points:

- **The card is an open loop, not a schedule** (rewritten August 2026). It
  leads with the *count* ("11 SHOWS TONIGHT."), adds one data-derived hook
  line, shows 4 rows, and names what it withholds ("+ 7 more, with prices &
  tickets →"). The previous six-row card answered the question in-feed —
  a reader had the whole night's lineup and no reason to click, which is
  why a growing follower count wasn't moving site traffic. `rowCountFor()`
  guarantees something is always held back: ≤5 shows drops to 2–3 rows, and
  at ≤3 the CTA switches to selling prices instead of shows.
- **The hook line** (`buildHook`) is picked from tonight's data, no AI:
  `N of them are free` → `One of them is free` → `Cheapest ticket: $X` →
  `N venues. One list.` → the weekday tagline as fallback. Both free rules
  MUST outrank the price rule — quoting a cheapest paid ticket on a night
  that has a free show is simply false. "Free" is strictly
  `price_min === 0`; a null price means UNKNOWN (most Ticketmaster rows)
  and is never advertised as free. Prices are quoted rounded UP, so a
  quoted number can never undercut the real one.
- **Caption structure** mirrors that: line one carries the count and the
  hook, because Instagram truncates at ~125 characters and most readers
  never expand. Teaser rows drop to 3, and the weekday tagline moves to the
  bottom as a sign-off. A comment-to-DM prompt is wired behind
  `TONIGHT_DM_KEYWORD` and stays off until an auto-DM tool exists — an
  unattended cron job can't answer the comments the prompt invites.
- **Story creative** reserves an empty band in the lower third with a
  "TAP THE LINK FOR ALL N ↓" pointer. The Content Publishing API cannot
  attach link stickers, so the sticker is placed by hand; the band is where
  it goes.
- **Row selection** prefers headliner-named shows ("Rob Schneider", "Tumua")
  over generic showcases — show-name shape is the ranking signal, NOT ticket
  price (Eventbrite `price_max` includes VIP tables; TM headliners are often
  null) and NOT start time (which buries 7:30 headliners under 6 PM showcases).
- **Show-name cleaning** (`cleanShowName`) strips a trailing venue however
  it's attached — "at The Den", "en Den Comedy Club", "Headlines The Riot
  Comedy Club" — plus trailing showtime tokens and dangling connectors. The
  venue has its own line underneath, so repeating it there forced mid-word
  ellipses on the card.
- **Non-comedy filtering**: name patterns (dance party, karaoke, …) plus a
  `genre` DENY-list. Genre used to be a require-`/comedy/` test, which
  silently dropped every Ticketmaster headliner filed under "Miscellaneous"
  or "Theatre" — Mark Normand, Jay Pharoah, Jo Koy, Kill Tony — i.e.
  exactly the names that stop a scroll, and it understated the nightly
  count too. Both feeds are already scoped to comedy upstream, so anything
  not explicitly another segment (music, sports, film, family, fair,
  festival) now stays in.
- Images are served to Meta from **raw.githubusercontent.com** (no GitHub
  Pages build to wait on) with date-stamped filenames (no CDN staleness).
- `tonight-post-state.json` records the last posted date so re-runs can't
  double-post, plus a `posted` array of each night's channel IDs (shape in
  `scripts/lib/tonight-state.js`) that the cleanup workflow below consumes.
  State only advances after the anchor channel (IG feed) succeeds. Old
  artifacts are deleted daily so the repo doesn't grow.
- Shares ALL Meta plumbing with the comedian poster via
  `scripts/lib/meta-api.js` (graphRequest rate-limit handling, container
  status workaround, 9007 publish retry, token expiry guards, socket-leak
  shutdown). Fix bugs in the lib once, both posters get it.

**Per comedian, 4 posts go out:**

| Channel | Image | Caption | Comedian Tag |
|---------|-------|---------|-------------|
| Instagram Feed | **Carousel**: slide 1 = designed square graphic (event image + name / date / venue), slide 2 = live screenshot of the top of the published post (falls back to a single image if the screenshot never happened) | Full caption + hashtags | Tagged in photo via `user_tags` |
| Instagram Story | Story (1080×1920) | None (API limitation) | Not supported in Stories API |
| Facebook Page Feed | Square (1080×1080) | Full caption + hashtags | N/A |
| Facebook Page Story | Story (1080×1920) | None | N/A |

The Instagram Feed post is the primary channel — if it fails, the run fails and state is NOT advanced, so the next scheduled cron retries the same comedian. The other 3 channels are **best-effort**: if any fail, the error is logged but the run still succeeds and state is saved. The Facebook Page ID is resolved automatically at runtime from the Page Access Token (no extra secret needed); if that resolution fails the error is now logged loudly (not silent) and FB posting is skipped for that run while IG posting continues.

**Rate limiting.** `graphRequest` parses the `Retry-After` header and treats any 429 or Meta rate-limit error code (4, 17, 32, 613) as a `RATE_LIMITED` condition. When that happens the run exits 0 without advancing state, so the next cron picks up cleanly instead of burning job minutes in-process. Network/5xx retries use exponential backoff capped at 30s.

**Exit handling / socket leak guard.** Both the success and error paths go through a single `exit(code)` helper that calls `https.globalAgent.destroy()` and gives Node 150 ms to tear down keep-alive sockets before `process.exit`. This prevents the post-success hang that used to cause the state-commit step to be cancelled by the job timeout, which in turn caused duplicate comedian posts on the following run.

**Manifest / state reconciliation.** The manifest written by `generate-comedian-post.js` includes a `manifest_version` timestamp. The IG poster compares it against `state.manifest_version`: if the week matches but the version changed (mid-week manifest regeneration), it prunes state entries whose slugs no longer appear in the new manifest so orphaned comedians can't resurface.

**Tagging policy.** Three posts, three different answers, and the
differences are deliberate:

| Post | Tags | Why |
|---|---|---|
| Comedian spotlight | the comic **+ the room** | The comic tag is the one that earns — comics reshare posts about themselves, which is real borrowed audience. The venue cares because it is literally their show. |
| Weekly roundup | up to 6 rooms, busiest first | A roundup genuinely *is* about all of them, and once a week is ~52 notifications a year per venue rather than 365. |
| Nightly "Tonight in Houston" | **nobody** | A photo tag is a notification, not reach — it never enters anyone's feed. Six venues × 365 nights is ~2,200 notifications a year, which converts "they noticed us" into "they muted us", and repetitive multi-account tagging is exactly what Instagram's spam heuristics look for. Venue names stay in the caption as plain text: `@mentions` would also hand the reader a tappable link *out* of the post, competing with the one CTA the post exists to serve. |

Mechanics, in `scripts/lib/social-handles.js` and `createTaggedContainer()`:

- **Only `confirmed` and `owner-confirmed` handles are ever returned.** An
  `unverified` entry in `config/social-handles.json` is research someone
  still has to eyeball, and a tag on a wrong handle publicly @s a stranger.
  The filter lives in the resolver, not in the callers, so a new caller
  can't forget it.
- **First match wins on a most-specific-first list.** "The Riot Comedy Club"
  is a substring of "The Riot Comedy Club — Conroe"; the config is ordered
  so Conroe never gets tagged with the Houston account.
- **The tag list is PRIORITY ORDERED and degrades from the end.** Meta
  doesn't reliably say which handle it rejected, so the old behaviour
  (drop `user_tags` entirely and retry) meant one stale venue handle
  silently cost the comedian tag. `createTaggedContainer` now drops the
  last tag and retries, down to none — the comedian goes first, so the
  venue is always sacrificed first and the post still publishes either way.
- **A missing or broken handle config is never fatal.** Worst case a post
  goes out untagged, exactly as it did before tagging existed.

**Carousel teasers** (`{slug}-teaser-1.png`) are taken by `refresh-live-creative.js` in the poster workflow, the week of the show, so the screenshot shows the post as it looks after three weeks of indexing rather than the day it was written. One 1080×1080 shot of the top of the post (hero + intro); a second mid-article shot gave away too much. The page is loaded with third-party requests (pixel, analytics, popups) blocked and the popup overlay hidden, waiting on the `load` event rather than network idle: waiting for idle on the full page timed out three times in a row on 2026-09-07. A `{slug}.live-refreshed` marker makes it run once per comedian. If the screenshot never happens the feed post falls back to the single designed image.

**Self-heal.** `ensure-comedian-graphics.js` runs first in the same step and rebuilds any missing square / portrait / story PNG for the current week from the manifest (name, venue, date, event image) using the shared template, so a deleted or never-rendered graphic cannot 404 the post. `--all` does every manifest (used once locally after the 2026-09-07 wipe).

#### Workflow 5b: Post Just-Announced Shows (`.github/workflows/post-announcements.yml`)

| Field | Value |
|-------|-------|
| **Schedule** | Daily: `37 15 * * *` UTC (10:37 AM CT), after the morning events refresh has landed new listings |
| **Manual trigger** | Yes (`dry_run`, `max`, `window_hours` inputs; a dry run uploads the rendered cards as an artifact and changes nothing) |
| **What it runs** | `post-announcements.js --render` then `--post` |
| **Gate** | `just-announced.js` flags "notable" listings via `lib/announce-rules.js` + `config/announce-venues.json`: the show must be ≥ 14 days out, the title must not look like a showcase / open mic / themed night, the same title must not repeat at that venue across 3+ weeks (series detection; a Thu–Sat headliner run is one week), and the venue must be a **big room** (arenas, stadiums, theaters, music halls) or a **headliner room** (Improv, Punch Line, Riot main room, MATCH), or an unlisted venue whose face-value floor `price_min` ≥ $45. `price_max` is never consulted (VIP tables inflated The Den's $19 showcases to $227 and flagged them, 2026-09-08). Every feed entry is re-scored on each events run. The 200-entry window never holds showcases, open mics or recurring house shows (`perennialReason`): they are marked seen and skipped at ingest, past-dated shows are dropped, and when the window is still full the oldest non-notable entries leave before any notable one (2026-12-03, after one StandUpTix refresh of 140 Riot house shows evicted 24 unposted notable names on 2026-11-24). Then gpt-5.6-terra answers: is this a headline show by a named, recognizable comedian? Only `qualifies` with confidence ≥ 0.75 goes out, at most `ANNOUNCE_MAX` (1) per day, never the same performer twice in 45 days. Skips are recorded in `config/announced-posted.json` so a listing is judged once. |
| **Creative** | `lib/announce-card.js` renders the branded card (show's own image) at 1080×1350 for the feed and 1080×1920 for the story. If `assets/music/` holds a track and ffmpeg is present, the story card becomes a 10 s Reel (slow push-in, faded audio) and is posted as `media_type: REELS` with `share_to_feed`; otherwise the feed gets the image. Assets live in `blog/announce/` (served via raw.githubusercontent, pruned after 14 days). |
| **Caption** | Model-written: a credential hook line plus venue/date, ending "Tickets on sale now. Link in bio." Venue tagged via `social-handles.json`. |
| **Secrets used** | `OPENAI_API_KEY`, `INSTAGRAM_ACCESS_TOKEN`, `INSTAGRAM_USER_ID` |
| **Commits** | `blog/announce/*`, `config/announced-posted.json` |

The local launchd job (`~/showList/growth-loop/daily-announce.sh`) still renders preview cards and notifies; it is no longer the posting path. It has no LLM gate, so it renders exactly what the rules flag; tighten `config/announce-venues.json` rather than the script if the previews drift.

#### Workflow 6: Delete Old Tonight Posts (`.github/workflows/delete-old-tonight-posts.yml`)

| Field | Value |
|-------|-------|
| **Schedule** | Daily: `0 17 * * *` UTC — 3 h before post-tonight and ~20 h after its last push, so the two never race the state commit |
| **Manual trigger** | Yes (`workflow_dispatch` with `dry_run` and `retention_days` inputs) |
| **What it runs** | `delete-tonight-posts.js` — deletes IG/FB posts recorded in the state's `posted` array once they age past `TONIGHT_RETENTION_DAYS` (default 1) |
| **Secrets used** | `INSTAGRAM_ACCESS_TOKEN`, `INSTAGRAM_USER_ID` |
| **Commits** | `blog/tonight/tonight-post-state.json` (entries removed as their posts are deleted) |
| **Cost** | Free (Graph API `DELETE /{id}`; deletes don't count against the IG publish quota) |

The daily lineup card is stale the morning after, so posts are taken down
after 1 day. The window is a *grid* decision, not a data decision: posts go
out at 20:00 UTC and cleanup runs at 17:00 UTC, so a post from N days ago is
N×24−3 hours old when cleanup sees it. At the old default of 3 that cleared
day −4 and older, leaving −1, −2, −3 plus tonight's — four near-identical
TONIGHT cards filling the profile a first-time visitor scrolls before
deciding whether to tap the bio link. At 1 the grid holds two (briefly one,
between cleanup and the 15:00 CT post) and each post still lives ~44 hours.
Design points:

- **Forward-only by decision**: only posts recorded in the `posted` array
  (i.e., made after this feature shipped) are ever deleted. The legacy
  single `last_results` state entry is discarded on migration, not deleted
  from Meta — the pre-existing backlog stays up.
- **Shares the `post-tonight` concurrency group** with Workflow 5 to
  serialize state-file pushes to main.
- Feed posts (IG media, FB photo/post) are the real targets. Stories
  auto-expire after 24 h, so story IDs are pruned with a warning on any
  delete error. "Object doesn't exist" errors count as success
  (`isObjectGoneError` in `meta-api.js` — deliberately narrower than
  `isContainerNotReadable`, since an Authorization Error on a delete is a
  real token problem that must retry).
- **IG feed media deletes need the `instagram_manage_contents` scope.**
  Meta added IG media deletion to the Graph API in Dec 2025, gated behind
  that permission (Instagram-API-with-Facebook-Login apps only, which is
  what this app is). A token without the scope gets OAuthException `(#10)
  Insufficient permissions` on every `DELETE /{ig-media-id}` — that was
  the state of things through at least 2026-07-27, because the stored
  Page token predates the scope. (An earlier note here claimed no
  permission unlocks IG deletes, verified 2026-07-21; that verification
  predated the scope being visible/grantable for this app and is
  superseded.) The script now checks the token's scopes at startup
  (`tokenHasManageContents` in `meta-api.js`): a `(#10)` with the scope
  MISSING keeps the ID in state and exits 1 so the notify email says
  exactly how to fix the token; a `(#10)` with the scope PRESENT means
  Meta genuinely refuses, so the ID is pruned with a warning (manual
  takedown if wanted) rather than keeping the workflow red forever. FB
  deletes work (`pages_manage_posts`) and still alert on real failures.
  **To enable IG deletes:** Graph API Explorer → select the app → add
  `instagram_manage_contents` to the granted permissions → generate a
  long-lived Page token → update the `INSTAGRAM_ACCESS_TOKEN` secret.
- A failed feed delete keeps its ID in state (tomorrow retries) and exits 1
  to fire the SMTP notifier; entries stuck > 14 days are dropped loudly so
  the workflow can't stay red forever. State is written BEFORE the exit
  code is chosen, and the commit step runs `if: always()`, so partial
  progress always lands.
- Rate limits follow the posting convention: `RATE_LIMITED` stops the run
  with exit 0 and the next cron picks up where it left off.

#### Workflow 7: Delete Old Comedian Posts (`.github/workflows/delete-old-comedian-posts.yml`)

| Field | Value |
|-------|-------|
| **Schedule** | Daily: `0 13 * * *` UTC (8 AM CT) — between post-to-instagram's 10:00 and 16:00 slots, so the shared concurrency group never queues a posting run behind a cleanup |
| **Manual trigger** | Yes (`workflow_dispatch` with `dry_run` and `retention_days` inputs) |
| **What it runs** | `delete-comedian-posts.js` — deletes IG/FB spotlights recorded in the state's `cleanup_queue` array once they age past `COMEDIAN_RETENTION_DAYS` (default 5) |
| **Secrets used** | `INSTAGRAM_ACCESS_TOKEN`, `INSTAGRAM_USER_ID` |
| **Commits** | `blog/comedians/ig-post-state.json` (entries removed as their posts are deleted) |
| **Cost** | Free (Graph API `DELETE /{id}`; deletes don't count against the IG publish quota) |

A spotlight sells one show on one date; once that date passes it is dead
weight on the grid. The **blog post** has its own lifecycle in
`delete-comedian-blog-posts.js` (same workflow, second step): it comes down
the day after the show week ends, along with its local files and graphics.

- **`cleanup_queue`, not `posted`.** `post-to-instagram.js` appends every
  published spotlight to BOTH arrays. `posted` is the this-week dedupe
  ledger and `getNextToPost()` wipes it whenever the manifest's
  `week_range` rolls over — reading it from the cleanup job would strand
  every media ID from the previous week and leave those spotlights up
  forever. `cleanup_queue` is never reset; entries leave it only when their
  posts are gone (or provably undeletable).
- **Shared delete rules.** The per-channel logic (scope-dependent `(#10)`
  handling, story pruning, rate-limit halt, force-drop horizon) lives in
  `scripts/lib/post-cleanup.js` and is shared verbatim with the Tonight
  cleanup — see Workflow 6 for the reasoning behind each rule. Only the
  retry horizon differs: 21 days here vs. 14, since spotlights are posted
  weekly rather than nightly.
- **Forward-only**, with one seeded exception: the two spotlights live when
  the feature shipped (Mark Normand, Josh Wolf — August 2026) were copied
  into `cleanup_queue` by hand so the first run would clear them. Anything
  older has no queue entry and is never touched.

---

### 6. GitHub Pages Hosting

- **Source:** `main` branch, root folder (`/`)
- **URL:** `https://sanjmanak.github.io/show_lister/`
- **What's still used:** `/blog/comedians/images/*.png` — the Instagram poster gives Meta these URLs for every spotlight feed image, story and carousel slide. Everything else that used to be served here (the listing, the blog mirrors) was retired in Sept 2026.
- The daily Tonight post and the weekly roundup fetch their images from raw.githubusercontent.com instead. Moving the spotlight images the same way would let Pages be switched off entirely; it needs one test post first because Meta is selective about image hosts.

---

## Data Flow Diagram

```
╔══════════════════════════════════════════════════════════════════════════╗
║                        TWICE DAILY (8 AM & 6 PM CT)                    ║
╠══════════════════════════════════════════════════════════════════════════╣
║                                                                        ║
║  ┌──────────────────┐    ┌──────────────────┐                          ║
║  │  Ticketmaster API │    │  Eventbrite API   │                         ║
║  │  (Discovery v2)   │    │  (v3)             │                         ║
║  └────────┬─────────┘    └────────┬─────────┘                          ║
║           │                       │                                     ║
║           └───────────┬───────────┘                                     ║
║                       ▼                                                 ║
║           ┌───────────────────────┐                                     ║
║           │  fetch-events.js      │                                     ║
║           │  • Normalize schemas  │                                     ║
║           │  • Deduplicate        │                                     ║
║           │  • Sort by date       │                                     ║
║           └─────────┬─────────────┘                                     ║
║                     │                                                   ║
║                     ▼                                                   ║
║              ┌─────────────┐                                            ║
║              │ events.json │                                            ║
║              └──────┬──────┘                                            ║
║                     ▼                                                   ║
║           ┌───────────────────┐                                         ║
║           │  git commit + push │                                        ║
║           └────────┬──────────┘                                         ║
║                    ▼                                                    ║
║           ┌────────────────────────┐                                    ║
║           │ raw.githubusercontent  │──── fetched by ──▶ WordPress plugin ║
║           │ (cache purged by CI)   │                    (comedyhouston) ║
║           └────────────────────────┘                                    ║
║                                                                        ║
╠══════════════════════════════════════════════════════════════════════════╣
║                     WEEKLY (Monday 9 AM CT)                            ║
╠══════════════════════════════════════════════════════════════════════════╣
║                                                                        ║
║    ┌─────────────┐                                                      ║
║    │ events.json │                                                      ║
║    └──────┬──────┘                                                      ║
║           ▼                                                             ║
║    ┌───────────────────────────┐     ┌──────────────────┐               ║
║    │  generate-blog-post.js   │────▶│  OpenAI API       │              ║
║    │  • Identify comedians    │◀────│  • Chat completion│              ║
║    │  • Research via web      │     │  • Web search     │              ║
║    │  • Write blog post       │     └──────────────────┘               ║
║    │  • Generate caption      │                                         ║
║    │  • Build hero HTML       │                                         ║
║    └───────────┬──────────────┘                                         ║
║                │                                                        ║
║    ┌───────────┴──────────────┐                                         ║
║    ▼              ▼            ▼                                         ║
║  blog/        blog/         blog/                                       ║
║  weekly-      weekly-       instagram-                                  ║
║  hero.html    hero.png      caption.txt                                 ║
║                             (Puppeteer                                  ║
║                              screenshot)                                ║
║                │                                                        ║
║                ▼                                                        ║
║    ┌───────────────────────┐                                            ║
║    │  Email (if SMTP set)  │──▶  Recipient posts to Instagram           ║
║    │  • Hero image attached│                                            ║
║    │  • Caption in body    │                                            ║
║    └───────────────────────┘                                            ║
║                                                                        ║
╚══════════════════════════════════════════════════════════════════════════╝
```

---

## Event Data Schema

Every event from both APIs is normalized to this structure:

```json
{
  "id": "a1b2c3d4e5f6g7h8",
  "name": "Ali Siddiq: The Domino Effect Tour",
  "venue": "Houston Improv",
  "venue_state": "TX",
  "venue_city": "Houston",
  "date": "2026-03-20",
  "time": "7:30 PM",
  "day_of_week": "Friday",
  "price_min": 25.00,
  "price_max": 45.00,
  "currency": "USD",
  "ticket_url": "https://www.ticketmaster.com/event/...",
  "image_url": "https://s1.ticketm.net/dam/a/...",
  "source": "ticketmaster",
  "age_restriction": "18+",
  "status": "on_sale",
  "description": "Ali Siddiq brings his raw storytelling...",
  "last_updated": "2026-03-17T14:00:00.000Z"
}
```

| Field | Type | Notes |
|-------|------|-------|
| `id` | string | 16-char SHA-256 of `name\|date\|venue` (lowercased) |
| `name` | string | Event title |
| `venue` | string | Venue name |
| `venue_state` | string | Always "TX" (post-filtered) |
| `venue_city` | string | City name |
| `date` | string | `YYYY-MM-DD` format |
| `time` | string | `HH:MM AM/PM` or null |
| `day_of_week` | string | "Monday" through "Sunday" |
| `price_min` | number | Lowest ticket price, or null |
| `price_max` | number | Highest ticket price, or null |
| `currency` | string | Usually "USD" |
| `ticket_url` | string | Direct link to buy tickets |
| `image_url` | string | Event/artist image, or null |
| `source` | string | `"ticketmaster"`, `"eventbrite"`, or `"standuptix"` |
| `age_restriction` | string | `"18+"`, `"21+"`, or null |
| `status` | string | `"on_sale"`, `"off_sale"`, `"cancelled"`, `"postponed"`, `"rescheduled"`, `"unknown"` |
| `description` | string | Event description, or null |
| `last_updated` | string | ISO 8601 timestamp |

---

## Secrets & Environment Variables

### Required for event fetching (twice daily):

| Secret | Purpose | Where to get it |
|--------|---------|-----------------|
| `TICKETMASTER_API_KEY` | Ticketmaster Discovery API consumer key | [developer.ticketmaster.com](https://developer.ticketmaster.com) (free) |
| `EVENTBRITE_TOKEN` | Eventbrite private API token | [eventbrite.com/platform](https://www.eventbrite.com/platform) (free) |

### Required for blog generation (weekly):

| Secret | Purpose | Where to get it |
|--------|---------|-----------------|
| `OPENAI_API_KEY` | OpenAI API key (chat + web search) | [platform.openai.com](https://platform.openai.com) (paid, ~$2–10/month for this usage) |

### Optional (for email delivery):

| Secret | Purpose |
|--------|---------|
| `SMTP_SERVER` | SMTP hostname (e.g., `smtp.gmail.com`) |
| `SMTP_PORT` | SMTP port (usually `587`) |
| `SMTP_USERNAME` | SMTP login username |
| `SMTP_PASSWORD` | SMTP login password or app password |
| `SMTP_FROM` | Sender email address |
| `NOTIFY_EMAIL` | Recipient email address |

### Optional (for Instagram auto-posting):

| Secret | Purpose | Where to get it |
|--------|---------|-----------------|
| `INSTAGRAM_ACCESS_TOKEN` | **Non-expiring** Page Access Token (see "Access token model" below — NOT a 60-day user token) | See Meta setup guide below |
| `INSTAGRAM_USER_ID` | Instagram Business account numeric ID | See Meta setup guide below |

All secrets are stored in **GitHub Repository Secrets** (Settings → Secrets and variables → Actions). They are never committed to the repo.

### Meta Developer Portal Setup (Instagram Auto-Posting)

The Instagram auto-poster uses Meta's **Content Publishing API** via a Facebook Page linked to an Instagram Business account. Here's the full setup:

#### Prerequisites
- An **Instagram Business** or **Creator** account (not Personal)
- A **Facebook Page** linked to that Instagram account
- Your personal Facebook account must be an **admin** of that Page

#### Step 1: Create a Meta App
1. Go to [developers.facebook.com](https://developers.facebook.com) → My Apps → Create App
2. Select **"Business"** as the app type
3. Name it (e.g., "Comedy Houston Poster")
4. Leave it in **Development mode** (no App Review needed for your own account)

#### Step 2: Add Use Cases & Permissions
1. Go to your app → **Use cases** → add the **"Instagram API"** use case
2. Under Use cases → Customize → **Permissions and features**, add these (click `+ Add` on each):
   - `instagram_business_basic`
   - `instagram_business_content_publish`
   - `pages_show_list`
   - `pages_read_engagement`
   - `business_management` ← **critical** — without this, `me/accounts` returns empty on newer API versions
3. Also add the **"Manage Pages"** use case and ensure `pages_show_list` and `pages_read_engagement` are active there too

#### Step 2b: Add Instagram Tester Role
1. In your app, go to **App Roles** → **Roles** (in the left sidebar or settings gear)
2. Find the **"Instagram Testers"** section and click **Add Instagram Testers**
3. Enter the Instagram username you want to post to (e.g., `comedyhoustontx`)
4. On your phone/browser, log into that Instagram account → Settings → Apps and Websites → **Tester Invitations** → **Accept** the invite
5. You do **NOT** need to generate a token from the "API setup with Instagram login" use case page — skip that entirely

#### Step 3: Generate Access Token
1. Go to [Graph API Explorer](https://developers.facebook.com/tools/explorer/)
2. Set the domain dropdown to **`graph.facebook.com`** (not `graph.instagram.com`)
3. Select your app in the "Meta App" dropdown
4. Set "User or Page" to **"User Token"**
5. Under Permissions, add: `business_management`, `instagram_basic`, `instagram_content_publish`, `instagram_manage_comments`, `instagram_manage_contents`, `pages_manage_posts`, `pages_read_engagement`, `pages_show_list` (`pages_manage_posts` lets the cleanup workflow delete FB page posts; `instagram_manage_contents` lets it delete IG media — see Workflow 6 notes)
6. Click **"Generate Access Token"** — in the authorization popup, **make sure you select your Facebook Page** on the Page selection screen

#### Step 4: Get Your Instagram User ID
Run this in Graph API Explorer:
```
me/accounts?fields=id,name,access_token,instagram_business_account&limit=50
```
Find your Page in the results. The `instagram_business_account.id` is your `INSTAGRAM_USER_ID`.

#### Step 5: Exchange for a NON-EXPIRING Page Token
The token you store must be a **Page** token that descends from a **long-lived User** token — that specific combination never expires. Two hops:

1. Exchange the short-lived **User** token (from Step 3) for a long-lived User token (~60 days):
   ```bash
   curl -s "https://graph.facebook.com/v25.0/oauth/access_token?grant_type=fb_exchange_token&client_id=YOUR_APP_ID&client_secret=YOUR_APP_SECRET&fb_exchange_token=SHORT_LIVED_USER_TOKEN" | jq .
   ```
2. Call `me/accounts` **with that long-lived User token** and copy the Page's `access_token`:
   ```bash
   curl -s "https://graph.facebook.com/v25.0/me/accounts?fields=name,access_token,instagram_business_account&access_token=LONG_LIVED_USER_TOKEN" | jq .
   ```
   Because it descends from a long-lived User token, this **Page token has no expiry.**

Verify before saving — this is the check that proves you did it right:
```bash
curl -s "https://graph.facebook.com/v25.0/debug_token?input_token=PAGE_TOKEN&access_token=PAGE_TOKEN" | jq .data
```
You want `"type": "PAGE"` and **`"expires_at": 0`** (0 = never). Also note `data_access_expires_at` — see below.

#### Step 6: Save to GitHub Secrets
- `INSTAGRAM_ACCESS_TOKEN` → the **Page** token from Step 5 (`type: PAGE`, `expires_at: 0`)
- `INSTAGRAM_USER_ID` → the numeric `instagram_business_account.id` from Step 4

#### Access token model — the nuance (don't relearn this the hard way)
This is the single thing that has wasted the most time on this project, so it's spelled out explicitly:

- **Long-lived USER token → expires in ~60 days.** The classic trap. If one of these ever lands in `INSTAGRAM_ACCESS_TOKEN`, posting silently dies ~60 days later with a `code 190`. The "60 vs 180 days" confusion: it's **60**, and only for *user* tokens. 180 is not a real Meta number; the other real number is **90** (below).
- **PAGE token derived from a long-lived USER token → `expires_at: 0` (never expires).** This is what we store. The script logs "Token has no expiry" when it sees this. Confirm with `debug_token`: `type: PAGE`, `expires_at: 0`.
- **`data_access_expires_at` (~90 days) is a SEPARATE clock.** Even a non-expiring token carries a 90-day "data access" window (Meta's data-use / inactivity policy). When it lapses, data-touching calls can begin failing even though `expires_at` is still `0`. Practical cadence: **re-run Step 5 roughly every ~90 days**, OR take the app through **App Review → Advanced Access / Live mode** to remove the window entirely (the permanent fix). Either way this is far better than the 60-day user-token treadmill.
- **The Meta app is intentionally in Development mode.** This is fine for posting to your own linked account and is **not** a cause of posting failures — posting (create + `media_publish`) works in Dev mode; verified in production. Dev mode mainly matters for the 90-day data-access window above.

Health check any time (needs only the token itself): run the `debug_token` call and expect `is_valid: true`, `type: PAGE`, `expires_at: 0`; read `data_access_expires_at` as your next refresh deadline.

---

## Posting reliability — known Meta quirks & a debugging runbook

`scripts/post-to-instagram.js` has accreted defenses against real, observed Meta behaviors. **Read this before "fixing" the poster** so you don't re-diagnose from scratch (we burned several cycles relearning the items below).

### Incident: container status reads break (May 2026)
Between **2026-05-18 and 2026-05-26**, `GET /{ig-container-id}?fields=status_code` started returning `GraphMethodException code 100 / subcode 33 ("Authorization Error")` on **every** call — for single-image, carousel child, *and* carousel parent containers. Everything else kept working with the same token: token validation, `debug_token`, `GET /me`, **creating** containers (`POST /media`), and **publishing** (`POST /media_publish`). The container *status* endpoint was the only broken piece.

What it was NOT (each ruled out the hard way):
- Not the token, permissions, image, or Dev mode — create + publish succeed with the same token.
- Not a transient read-after-write race (an early wrong guess) — it failed **10/10**, persistently, on every poll.
- Not carousel-child-specific (a second wrong guess) — the parent container's status read failed identically.

**Fix in code:** `waitForContainer()` stops polling after a few `100/33` rejections, waits a fixed buffer (~12s), and proceeds to publish. `publishWithRetry()` absorbs any `9007` "media not ready". It also queries only `status_code` (the `status` detail field was dropped in case that field was the trigger). **If Meta restores the status endpoint, the normal `status_code === "FINISHED"` path resumes automatically — no code change needed.** Verified working: all four channels (IG Feed, IG Story, FB Feed, FB Story) posted with this workaround.

> Future audit hook: re-test `GET /{container-id}?fields=status_code`. If it works again, the workaround simply stops mattering (the poll path is still there). If you want to optimize, you could shorten the fallthrough by skipping the poll entirely while the quirk persists.

### Other defenses already in the script (don't remove without cause)
- `user_tags` are rejected on the carousel **parent** (`subcode 2207065`) — tags are attached to child containers only, and only to slide 1.
- A bad/private/invalid comedian handle makes Meta reject the tagged create — the code retries the create **without** the tag so the post still goes out (the caption still @-mentions them).
- `media_publish` can return `9007` "media not ready" right after a container reports ready — `publishWithRetry()` retries with backoff.
- IG Stories get an extra buffer before publishing.
- IG Feed is the **anchor**: if it fails the run aborts and state is NOT advanced, so the next cron retries the same comedian. The other three channels are best-effort.

### Failure-notification architecture (why it's a separate job)
GitHub Actions downloads **every** action a job references during "Set up job", *before any step runs*. So a third-party action whose tag can't be downloaded aborts the **whole job at setup** — even a notify-on-failure step meant to run only on failure. This actually happened: a `dawidd6/action-send-mail@v3` tag became un-downloadable and killed posting for ~a week in 4-second job failures (which looked like a posting bug but wasn't). Mitigations now in place:
- The failure notifier lives in its **own** `notify-failure` job, so it can never gate posting.
- It sends email via **curl's built-in SMTP** (preinstalled on the runner) instead of a third-party action — nothing to download, nothing a moved upstream tag can break.
- General rule: keep fragile third-party actions **out** of the critical posting job; pin any action you do use to a full commit SHA.

### Runbook — if posting stops
1. **Actions → Post to Instagram → latest run.** Note which step/line failed and the error `code`.
2. **Job dies in seconds at "Set up job"** → an action failed to download. Check `uses:` refs (first-party `actions/*` are usually fine).
3. **`code 190`** at token validation → token expired/invalid → regenerate the non-expiring Page token (Step 5), update `INSTAGRAM_ACCESS_TOKEN`. (Rare now that the token is non-expiring — if you see it, someone likely stored a *user* token by mistake.)
4. **`code 100 / subcode 33` on `GET /{container-id}`** → the May-2026 status-read quirk; already tolerated, posting should still succeed. If the same code appears on **`media_publish`** instead, that's new — investigate app/account state (and Meta platform status).
5. **`code 36003`** → image not reachable → ensure images are on `main` and GitHub Pages has deployed.
6. **`code 4 / 17 / 32 / 613` or HTTP `429`** → rate limit (~25 IG publishes/day) → the run exits without advancing state; the next cron retries cleanly.

---

## File Map

```
show_lister/
│
├── .github/
│   └── workflows/
│       ├── update-events.yml            # Cron: fetch events 2x daily
│       ├── generate-blog-post.yml       # Cron: weekly blog + email
│       ├── generate-comedian-posts.yml  # Cron: weekly comedian pages + IG spotlight assets
│       ├── sync-month-pages.yml         # Cron: daily rolling month pages (/comedy-shows-houston-{month}-{year}/)
│       ├── post-to-instagram.yml       # Cron: staggered IG posting (every 6h)
│       ├── post-tonight.yml            # Cron: daily "Tonight in Houston" post (3 PM CT)
│       ├── post-announcements.yml      # Cron: daily LLM-gated "Just announced" post (10:37 AM CT)
│       ├── delete-old-tonight-posts.yml # Cron: delete Tonight posts older than 1 day
│       ├── delete-old-comedian-posts.yml # Cron: IG spotlight cleanup + content reaper (legacy posts, finished weeks, stale comedian pages)
│       ├── price-reminder.yml           # Cron: Monday email when a local price refresh is due
│       └── manage-pages.yml             # Manual: seed/overwrite evergreen WP pages from config
│
├── scripts/
│   ├── lib/
│   │   ├── openai.js                    # Shared OpenAI plumbing + model policy
│   │   ├── comedian-graphics.js         # Spotlight square/portrait/story HTML templates
│   │   ├── comedian-registry.js         # registry.json: one record per comedian (profile, dates, page, legacy slugs)
│   │   ├── comedian-page.js             # Builds + publishes /comedians/{slug}/ pages
│   │   ├── comedian-profile-writer.js   # Evergreen profile: write / fact-check / polish prompts
│   │   ├── announce-card.js             # Just-announced card template (portrait + story)
│   │   ├── image-utils.js               # URL-shape check + initials placeholder
│   │   ├── meta-api.js                  # Shared Meta Graph API plumbing (both posters)
│   │   ├── post-cleanup.js              # Shared aged-post delete rules (both cleanups)
│   │   ├── sanitize-html.js             # AI-output HTML sanitizer
│   │   └── tonight-state.js             # Shared tonight-post-state.json load/save/migrate
│   ├── fetch-events.js                  # Core fetcher (~550 lines, venue normalization + genre)
│   ├── generate-blog-post.js            # AI blog generator (~2,300 lines, 6-tile hero w/ event backfill)
│   ├── generate-comedian-post.js        # Comedian pages + weekly IG spotlight assets
│   ├── sync-month-pages.js              # Rolling dated month pages + evergreen this-month post
│   ├── delete-tonight-posts.js          # Deletes Tonight posts past retention (1 day)
│   ├── delete-comedian-posts.js         # Deletes comedian spotlights past retention (5 days)
│   ├── generate-tonight-post.js         # Daily lineup graphic + caption (no AI, ~$0)
│   ├── post-to-instagram.js             # Weekly comedian poster: IG carousel/story + FB feed/story
│   ├── post-tonight.js                  # Daily Tonight-in-Houston poster (4 channels)
│   ├── screenshot-comedian-graphics.js  # Puppeteer: spotlight HTML → PNG (Monday)
│   ├── ensure-comedian-graphics.js      # Puppeteer: rebuild missing spotlight PNGs (before posting)
│   ├── refresh-live-creative.js         # Puppeteer: week-of screenshot of the post (carousel slide 2)
│   └── screenshot-hero.js               # Puppeteer PNG screenshotter (weekly hero)
│
├── wordpress/
│   ├── comedy-houston.php               # Main plugin file (~900 lines) — includes click analytics dashboard
│   ├── comedy-houston-template.php      # Plugin HTML template
│   ├── comedy-houston.js                # Client-side filtering + GA4 tracking (~460 lines)
│   └── comedy-houston.css               # Plugin styles, 3 themes (~639 lines)
│
├── blog/
│   ├── weekly-hero.html                 # Hero creative (HTML source)
│   ├── weekly-hero.png                  # Hero creative (1080×1080 PNG)
│   ├── instagram-caption.txt            # Generated Instagram caption
│   └── comedians/                       # Per-comedian spotlight posts
│       ├── manifest-YYYY-MM-DD.json     # Post metadata per week (three weeks in flight)
│       ├── images/                      # Designed graphics + week-of teaser screenshots
│       ├── ig-post-state.json           # Tracks which comedians have been posted to IG
│
├── events.json                          # Generated event data
├── package.json                         # Project metadata (no dependencies)
├── README.md                            # Setup guide
├── CODE_SUMMARY.md                      # Technical summary
└── ARCHITECTURE.md                      # This file
```

---

## Making the Repo Private — Impact Assessment

**Short answer: Making this repo private WILL break things, but everything is fixable.**

### What breaks:

| Component | Impact | Severity | Fix |
|-----------|--------|----------|-----|
| **GitHub Pages** | Pages on free plans require public repos. The Instagram graphics at `sanjmanak.github.io/show_lister/blog/comedians/images/` would go offline and spotlight posts would fail. | **HIGH** | Upgrade to GitHub Pro ($4/month), or move the images to a public data repo / CDN (see ROADMAP). |
| **WordPress plugin** | The plugin fetches `events.json` from `raw.githubusercontent.com`. Private repos return 404 for unauthenticated requests. | **HIGH** | Option A: Add a GitHub personal access token (PAT) to the plugin's fetch logic. Option B: Serve `events.json` from a different public endpoint (e.g., a CDN, S3 bucket, or Cloudflare Worker). Option C: Keep the JSON file hosted elsewhere. |
| **GitHub Actions** | Workflows continue to work on private repos — no change. | **NONE** | N/A |
| **`events.json` as a public API** | Anyone currently consuming this URL will lose access. | **LOW** | Likely only your own WordPress plugin consumes this. |

### What doesn't break:

- GitHub Actions workflows (they run fine on private repos, secrets still work)
- The email pipeline (runs in Actions, doesn't depend on repo visibility)
- The fetch scripts themselves (they call external APIs, not GitHub)
- The WordPress plugin's core logic (only the data fetch URL needs updating)

### Recommended approach:

1. **Upgrade to GitHub Pro** ($4/month) — this is the simplest fix. Private repo + GitHub Pages just works.
2. **Or** move hosting to **Cloudflare Pages** (free tier, supports private repos, auto-deploys from GitHub).
3. For the WordPress plugin, `raw.githubusercontent.com` still works for private repos if you add a token to the fetch. Cleaner is a small public data repo that CI pushes `events.json` and the images to (see ROADMAP).

---

## Security Audit

### CRITICAL Issues

#### 1. Open Redirect Vulnerability — WordPress Plugin
**File:** `wordpress/comedy-houston.php` (redirect handler)
**Risk:** HIGH

The affiliate redirect feature (`?ch_go={base64_encoded_url}`) accepts any valid URL after base64-decoding. While it validates the URL format with `filter_var(..., FILTER_VALIDATE_URL)`, it does not restrict the URL scheme.

**What this means:** An attacker could craft a link like `yoursite.com/?ch_go=aHR0cHM6Ly9tYWxpY2lvdXMuY29tL3BoaXNoaW5n` that redirects visitors through your WordPress site to a phishing page. This abuses your domain's trust.

**Fix:** Add a scheme whitelist — only allow `http://` and `https://` URLs:
```php
if (!preg_match('~^https?://~i', $decoded)) {
    wp_safe_redirect(home_url('/'));
    exit;
}
```

Additionally, consider whitelisting only known ticket domains (ticketmaster.com, eventbrite.com).

#### 2. Prompt Injection via Event Data
**File:** `scripts/generate-blog-post.js`
**Risk:** MEDIUM-HIGH

Event names and descriptions from Ticketmaster/Eventbrite are embedded directly into OpenAI prompts without sanitization. If either API returned a malicious event (unlikely but possible), the injected text could manipulate the AI's output.

**Real-world risk:** Low, because Ticketmaster and Eventbrite are trusted sources. But if either platform were compromised, or if a venue operator intentionally crafted a malicious event title, it could affect your blog post output.

**Fix:** Strip or escape special prompt characters from event data before embedding in prompts, or use structured JSON input instead of string interpolation.

---

### MEDIUM Issues

#### 3. OpenAI API Cost Exposure
**File:** `scripts/generate-blog-post.js`, `.github/workflows/generate-blog-post.yml`
**Risk:** MEDIUM

The blog generation workflow can be triggered manually (`workflow_dispatch`). Each run makes 4–6 OpenAI API calls including web search, costing roughly $2–10 per run. If someone with repo write access (or a compromised GitHub token) triggered it repeatedly, they could run up your OpenAI bill.

**What this means for you specifically:** Since this is your personal repo and presumably only you have write access, the risk is low. But if you ever add collaborators or if your GitHub account were compromised, this is an attack vector.

**Mitigations already in place:** Only people with write access can trigger `workflow_dispatch`.

**Additional fixes:**
- Set a monthly spending limit on your OpenAI account (Settings → Billing → Usage limits)
- Set up billing alerts on OpenAI so you get emailed if spend exceeds a threshold
- Consider removing `workflow_dispatch` from the blog workflow if you don't need manual triggers

#### 4. SMTP Credentials in Third-Party Action
**File:** `.github/workflows/generate-blog-post.yml`
**Risk:** LOW-MEDIUM

SMTP password is passed to `dawidd6/action-send-mail@v3`, a third-party GitHub Action. If that action were ever compromised (supply chain attack), your email credentials could leak.

**Fix:** Pin the action to a specific commit SHA instead of `@v3`:
```yaml
uses: dawidd6/action-send-mail@abcdef1234567890  # pin to specific commit
```

#### 5. No `.gitignore` File
**Risk:** LOW-MEDIUM

There's no `.gitignore`, which means if you ever create a `.env` file for local development, it would be committed to the repo. This is a common way API keys get leaked.

**Fix:** Add a `.gitignore` (see recommendation below).

---

### LOW Issues

#### 6. API Keys Could Leak in Error Logs
**File:** `scripts/fetch-events.js`
**Risk:** LOW

The Ticketmaster API key is embedded in the URL as a query parameter. If the script throws an unhandled error that includes the full URL, the key could appear in GitHub Actions logs. GitHub does mask known secrets, but URL-embedded secrets can sometimes slip through.

**Current protection:** GitHub Actions automatically masks values that match known secrets. This likely catches it, but it's not guaranteed for URL-embedded values.

#### 7. XSS via AI-Generated Blog Content
**File:** `scripts/generate-blog-post.js`
**Risk:** LOW

The blog post HTML generated by OpenAI is embedded directly in the final HTML file. If the AI were somehow manipulated (via the prompt injection in item #2) to output `<script>` tags, they'd execute on visitors' browsers.

**Current protection:** OpenAI models generally don't output raw script tags, and the content is generated from trusted event data. But it's defense-in-depth worth noting.

---

### What's Already Done Well (Security Positives)

- **All API keys are in GitHub Secrets** — nothing hardcoded in the repo
- **No npm dependencies** — zero supply chain attack surface for the Node.js scripts
- **WordPress plugin hashes IPs** with `wp_hash()` before storing click logs
- **Eventbrite token uses Authorization header** (not URL parameter) — safer than URL embedding
- **The fetcher has retry logic with backoff** — won't hammer APIs on failure
- **WordPress plugin validates URLs** with `filter_var()` and uses `esc_url_raw()` for output
- **WordPress plugin uses nonces** for admin settings (CSRF protection)
- **WordPress plugin uses `$wpdb->prepare()`** for database queries (SQL injection protection)

---

## Cost & Billing Exposure

Here's what each API costs and how someone could theoretically abuse it:

| API | Cost | Your Usage | Abuse Scenario | Max Damage |
|-----|------|-----------|----------------|------------|
| **Ticketmaster** | Free (5,000 calls/day limit) | ~4 calls/day | Can't run up a bill — it's free. Worst case: rate limited. | $0 |
| **Eventbrite** | Free (1,000 calls/hour limit) | ~4 calls/day | Can't run up a bill — it's free. Worst case: rate limited. | $0 |
| **OpenAI** | Pay-per-use (~$0.01–0.03/1K tokens + web search) | ~$3–12/week (blog + comedian posts) | If `workflow_dispatch` triggered repeatedly: ~$10/run × N runs | **Potentially significant** — set a spend cap |
| **GitHub Actions** | Free (2,000 min/month for free tier) | ~5 min/day (fetch) + ~15 min/week (blog + comedian posts) | If workflows triggered excessively, you'd hit the free tier limit and they'd just stop. | $0 (just stops running) |
| **GitHub Pages** | Free | Serves Instagram graphics only | No billing risk. | $0 |
| **SMTP (email)** | Depends on provider | ~4 emails/month | If blog workflow triggered repeatedly, more emails sent. Most providers have daily limits. | Minimal |

### Bottom Line on Billing Risk

**The only real billing risk is OpenAI.** Everything else is either free or has hard limits that just stop working (no charges).

**Action item:** Go to [platform.openai.com/settings/organization/limits](https://platform.openai.com/settings/organization/limits) and set a monthly budget cap (e.g., $25/month). This guarantees nobody can ever run up your bill beyond that, even if your GitHub account were compromised.

---

## Quick Reference for Agents / AI Assistants

If you're an AI agent working on this codebase, here's what you need to know:

- **To update the event fetching logic:** Edit `scripts/fetch-events.js`. Test locally with `TICKETMASTER_API_KEY` and `EVENTBRITE_TOKEN` env vars set.
- **To change the listing appearance:** Edit the WordPress plugin in `wordpress/` (`comedy-houston.css` / `.js` / template) and deploy with `~/showList/.deploy/deploy-plugin.sh`. There is no static site anymore.
- **To modify the weekly blog generation:** Edit `scripts/generate-blog-post.js`. The OpenAI prompts are in functions like `buildPrompt()`, `generateInstagramCaption()`, `identifyTopComedians()`.
- **To modify per-comedian blog posts:** Edit `scripts/generate-comedian-post.js`. Key functions: `researchComedian()` (research prompt), `writeBlogPost()` (writing prompt with source links), `factCheckPost()` (editorial pass). The writing prompt includes banned phrase lists, source URL requirements, and the Comedy Houston footer.
- **To change the WordPress plugin:** Edit files in `wordpress/`. The PHP file handles server-side logic + admin click analytics dashboard; the JS file handles client-side filtering + GA4 event tracking; the CSS file has three theme variants.
- **To change the automation schedule:** Edit the `cron` lines in `.github/workflows/*.yml`. Times are in UTC. The comedian post workflow runs 1 hour after the weekly blog post.
- **GA4 tracking:** The JS fires `gtag('event', 'ticket_click', {...})` on every "Get Tickets" click. Requires Google Site Kit (or any gtag injection) on the WordPress site. Events appear in GA4 → Reports → Engagement → Events.
- **Click analytics dashboard:** The PHP admin page queries `wp_ch_clicks` for top 10 links clicked today and last 30 days. URL slugs are parsed into readable show names via `extract_link_label()`.
- **There are no tests.** This is a personal project. Changes are validated by running locally and checking the output.
- **There are no npm dependencies.** Don't add any unless absolutely necessary — the zero-dependency approach is intentional.
