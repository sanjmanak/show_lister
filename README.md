# Event Scraper

**Every event in a city. One place.**

This is an automated event aggregator that pulls comedy shows from Ticketmaster, Eventbrite and StandupTix venue sites, deduplicates them, and publishes `events.json`, which the comedyhouston.com WordPress plugin renders — updated twice daily. GitHub Pages stays enabled only to serve the Instagram graphics in `blog/comedians/images/`.

## Data Sources

- **Ticketmaster Discovery API** — Houston DMA comedy events (Houston Improv, Punch Line, arena shows, etc.)
- **Eventbrite API** — The Riot Comedy Club, The Secret Group, and other Houston comedy organizers

## How It Works

1. A GitHub Action runs at **8 AM and 6 PM Central** (and can be triggered manually)
2. `scripts/fetch-events.js` calls both APIs, normalizes events into a common schema, and deduplicates
3. The script writes `events.json`
4. The Action commits and pushes; the WordPress plugin fetches the new file from raw.githubusercontent.com and purges its cache

## Setup

### 1. Get API Keys

**Ticketmaster:**
1. Go to [developer.ticketmaster.com](https://developer.ticketmaster.com)
2. Create an account (free, instant approval)
3. Copy your **Consumer Key** (this is your API key)

**Eventbrite:**
1. Go to [eventbrite.com/platform](https://www.eventbrite.com/platform)
2. Log in or create an account
3. Go to **Account Settings > Developer Links > API Keys**
4. Copy your **Private Token**

### 2. Add Secrets to GitHub

1. Go to your repository on GitHub
2. Click **Settings** (tab at the top)
3. In the left sidebar, click **Secrets and variables > Actions**
4. Click **New repository secret**
5. Add `TICKETMASTER_API_KEY` with your Ticketmaster Consumer Key
6. Add `EVENTBRITE_TOKEN` with your Eventbrite Private Token

### 3. Enable GitHub Pages (images only)

Settings > Pages > deploy from `main` / root. Only `blog/comedians/images/` is served from it (the Instagram poster hands those URLs to Meta).

### 4. Run It

- Go to the **Actions** tab
- Click **Update Comedy Events** in the left sidebar
- Click **Run workflow** button
- Wait for it to finish (check the green checkmark)
- `events.json` on `main` is updated; comedyhouston.com picks it up within the hour

## Local Development

```bash
# Set environment variables
export TICKETMASTER_API_KEY="your-key-here"
export EVENTBRITE_TOKEN="your-token-here"

# Run the fetcher
node scripts/fetch-events.js

# Inspect the output
head -c 2000 events.json
```

## File Structure

```
├── .github/workflows/update-events.yml   # Scheduled GitHub Action
├── scripts/fetch-events.js               # API fetcher & normalizer
├── events.json                           # Generated event data (read by the WP plugin)
├── wordpress/
│   ├── comedy-houston.php                # WordPress plugin (v2.16.0)
│   ├── comedy-houston-template.php       # Plugin HTML template
│   ├── comedy-houston.js                 # Client-side filtering & sorting
│   └── comedy-houston.css                # Plugin styles (dark/light/auto)
├── package.json                          # Project metadata
└── README.md
```

## Prices

Ticketmaster's Discovery API returns no `priceRanges` for most Houston comedy
events (TicketWeb-fulfilled Houston Improv shows especially). The fetcher
backfills prices in three steps: a cross-run cache (`config/price-cache.json`),
the TM detail endpoint, and finally the event's own ticket page — parsing the
schema.org JSON-LD that ticketmaster.com/ticketweb.com embed. Page-scraped
prices **include fees**, so they carry `price_source: "page"` in `events.json`
and render as "From $X incl. fees"; API prices carry `price_source: "api"`.
Delete `config/price-cache.json` any time — it rebuilds over the next runs.

### Local price refresh (required for page-scraped prices)

Ticketmaster and TicketWeb **block page fetches from GitHub Actions'
datacenter IPs** (HTTP 403 from ticketmaster.com, HTTP 530 from
ticketweb.com), so the scheduled workflow's page-scrape step never succeeds
on its own — from GitHub, every Ticketmaster/Improv show stays "Price TBA".
The same fetches work fine from a residential connection, so prices are
refreshed by a short local run:

```bash
./update-prices.sh        # or: npm run prices:publish
```

One command does everything: pulls the latest `events.json`, scrapes the
missing prices from each event's ticket page (no API keys needed — the
`--prices-only` mode never calls the TM/EB APIs), and commits + pushes
`events.json` and `config/price-cache.json` back to `main`.
On a Mac, double-clicking `update-prices.command` in Finder does the same.
To refresh prices without publishing, run `npm run prices` and inspect the
diff yourself.

Once a week is enough: the scheduled Action reuses the pushed cache on every
run (and keeps stale entries as a fallback after the 7-day TTL, so prices
degrade gracefully rather than reverting to TBA). The
`price-reminder.yml` workflow checks coverage every Monday and emails a
reminder (via the same SMTP secrets as the failure alerts) only when a local
run is actually due.

## Comedian pages & month pages

Since October 2026 the Monday comedian run publishes one evergreen page per
comedian (`/comedians/{slug}/`, upcoming shows rendered live) instead of a
dated post per show, and `sync-month-pages.yml` keeps dated month pages
(`/comedy-shows-houston-november-2026/`) live for the next two months. The
full design, lifecycle and cleanup rules are in ARCHITECTURE.md §3c.

The Monday comedian run was turned off on 2026-12-28: no new comedian pages
are created, the existing ones stay live, and the workflow can still be run by
hand from the Actions tab.

## WordPress Page Caching (important)

The `[comedy_houston]` listings are **date-dependent** — `/tonight/` and
`/this-weekend/` (and the "Tonight"/"Tomorrow" headers everywhere) are computed
server-side at render time. The plugin sends a `Cache-Control` header that
expires cached copies at the next midnight America/Chicago, but full-page
caches that ignore response headers (some host caches, WP cache plugins with
fixed TTLs) **must exclude `/tonight/` and `/this-weekend/` from page caching**
(or honor the header). Otherwise crawlers and visitors get yesterday's shows
after midnight.

## Troubleshooting

| Problem | Fix |
|---------|-----|
| Action fails with 401 | API key expired or wrong — update the secret |
| Action fails with 429 | Rate limit hit — the script retries automatically, but if persistent, reduce call frequency |
| Site shows 0 events | Check Action logs; one or both APIs may be down |
| Site not updating | The plugin caches events.json; the update workflow purges it, and an hourly cron purges as a fallback |
| Events look stale | Trigger a manual workflow run from the Actions tab |

## Email list (plugin 2.19.0)

The site now collects email addresses in more places than the homepage popup. It does not send email to the list. The owner mails it by hand for now and will move it to an email service later.

- **Where people sign up:** a block after the first day of shows on listing pages, a compact block above the shows on venue pages, a block on comedian pages, a small prompt after someone clicks Get Tickets, and "tell me when this comedian is back" on comedian pages with no dates. Place it anywhere else with `[comedy_houston_signup]`. The timed Popup Maker popup (popup 555) makes the same offer; its words live in WordPress, not in this repo.
- **Wording history:** see "Signup wording history" below. Add a row every time the words or the placement change, including popup edits made in WordPress.
- **Where the addresses are:** WordPress admin, Leads, Email subscribers. One screen with every address (these forms plus the Popup Maker list), ready to copy into a BCC line or import into Mailchimp, and a table of who asked about which comedian and whether that comedian has dates on sale.
- **Removing someone:** trash their entry under Leads, or delete them in Popup Maker, Subscribers if they came from the popup.

### Signup wording history

Plugin boxes save a wording label with each signup (and send it to GA4 as `copy`). Popup signups carry no label, so compare them by date.

| Date | Where | Label | Headline | Change |
|---|---|---|---|---|
| 2026-12-30 | Listing pages | `best-5` | Dozens of shows this week. Which ones are good? | Box moved from under all shows to after the first day (2.20.2). |
| 2026-12-31 | After a ticket click | `free-tickets` | Want free tickets to last-minute comedy shows? | New wording on the slide-up prompt (2.20.4). Labels added (2.20.5). |
| 2027-01-01 | Venue pages | `free-tickets-venue` | Want free last-minute tickets to Houston's major comedy venues? | New compact box above the shows; the `best-5` box no longer shows on venue pages (2.20.7). |
| 2027-01-01 | Timed popup 555 | none | Want free last-minute tickets to Houston comedy shows? | Edited in WordPress. Was: kicker "Houston comedy, sorted", headline "Dozens of shows this week. Which ones are good?", body "Every Thursday we email you the 5 worth leaving the house for.", button "Send me the 5". Now: kicker "Free seats, last minute", body "When a club has seats to fill, it calls us. Free tickets go out Thursday with the week's 5 best shows.", button "Put me on the list". |
| unchanged | Comedian pages with no dates | `comedian-alert` | Want to know when (name) is back? | |

- **The Thursday draft:** `npm run email:preview` picks five acts for Thursday to Sunday from `events.json` and writes `blog/weekly-email/preview.html` and `preview.txt`. No model call, nothing sent. Open the HTML in a browser, copy all, paste into a Gmail draft.
- **Steering an issue:** optional `config/weekly-email.json` with `{"issue": "YYYY-MM-DD", "note": "...", "pin": ["name"], "skip": ["title"]}`. It only applies to the issue date it names.
- **Tracking:** GA4 events `email_signup_prompt` and `email_signup` (with `placement`). Ticket links in the draft go through `?ch_go=` so they land in the click log.

`npm run venues` prints shows listed and ticket clicks per venue for outreach (click counts need the WordPress credentials in the shell). Keep its output out of this repo.

`npm test` runs the checks for show dedupe, credential redaction and the email draft.
