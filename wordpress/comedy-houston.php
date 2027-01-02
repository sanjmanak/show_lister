<?php
/**
 * Plugin Name: Comedy Houston Shows
 * Description: Displays Houston comedy event listings with configurable theme and affiliate click tracking.
 * Version: 2.20.8
 * Author: Comedy Houston
 *
 * INSTALLATION:
 *   1. Upload this entire "comedy-houston" folder to /wp-content/plugins/
 *      (so the path is /wp-content/plugins/comedy-houston/comedy-houston.php)
 *   2. Activate the plugin in WordPress Admin → Plugins
 *   3. Go to Settings → Comedy Houston to configure theme and affiliate IDs
 *   4. On any page, add the shortcode: [comedy_houston]
 */

if (!defined('ABSPATH')) {
    exit;
}

require_once __DIR__ . '/ch-seo.php';

class Comedy_Houston_Plugin {

    const VERSION      = '2.20.8';
    const SHORTCODE    = 'comedy_houston';
    const OPTION_KEY   = 'comedy_houston_settings';
    const REDIRECT_VAR = 'ch_go';
    const CLICKS_TABLE = 'ch_clicks';

    // The evergreen current-month post. Dated month pages 301 here once
    // their month is current or past (see redirect_dated_weekly_posts()).
    const EVERGREEN_MONTH_SLUG = 'houston-comedy-shows-this-month';
    const COMEDIANS_HUB_SLUG   = 'comedians';
    // Month pages are created this many days before the month starts
    // (scripts/sync-month-pages.js uses 60; the nav uses one day less so it
    // never links a page the daily sync has not created yet).
    const MONTH_NAV_LEAD_DAYS  = 59;

    /** True while a server-only listing is being rendered (no listings JS). */
    private $static_render = false;
    /** Set when any static listing rendered: footer emits the click tracker. */
    private $needs_static_tracker = false;
    /** Set when a signup block or a ticket button rendered: footer emits the signup UI. */
    private $needs_signup_ui = false;
    private $weekend_styles_done = false;
    private $needs_link_patch = false;
    /** One automatic signup block per page, however many listings it embeds. */
    private $auto_signup_done = false;
    /** Per-request cache of the queried page's performer meta. */
    private $performer_cache = null;
    /** Per-request cache of the performer's upcoming events. */
    private $performer_events_cache = null;

    // Meta Pixel — deliberately the SAME pixel as sanjaycomedy.com and the
    // Eventbrite listings so purchase/visit signal pools into one audience
    // (per-property segmentation is done with URL rules in Ads Manager).
    // Emitted from wp_head by this plugin instead of a third-party pixel
    // module so the custom conversions (TicketClick, Lead) can fire from the
    // same code paths as the GA4 events. Empty string disables everything.
    const META_PIXEL_ID = '822551924791710';

    // Meta Business Manager domain verification for comedyhouston.com.
    // Meta rechecks this periodically — removing it un-verifies the domain.
    const META_DOMAIN_VERIFICATION = 'xce3s1kpqu8xg5242jx2qj5co2auht';

    private $defaults = [
        'github_user'         => 'sanjmanak',
        'repo'                => 'show_lister',
        'color_scheme'        => 'dark',
        'show_source_badges'  => '1',
        'tm_affiliate'        => '',
        'eb_affiliate'        => '',
        'track_clicks'        => '1',
        'org_name'            => 'Comedy Houston',
        'org_logo'            => '',
        // One URL per line — social profiles for Organization sameAs.
        'org_sameas'          => "https://www.facebook.com/comedyHouston\nhttps://www.instagram.com/comedyhoustontx/",
    ];

    public function __construct() {
        // Front-end
        add_shortcode(self::SHORTCODE, [$this, 'render_shortcode']);
        add_action('wp_enqueue_scripts', [$this, 'register_assets']);

        // 2.18.0: evergreen comedian pages + month pages (see MONTH PAGES &
        // COMEDIAN PAGES below). All three are server-rendered only: the
        // listings JS re-renders #chMain from events.json with its own
        // filter set and knows nothing about a month or a performer, so
        // these pages never enqueue it. Ticket clicks are still reported to
        // GA4/Meta by emit_static_click_tracker().
        add_shortcode('comedy_houston_performer', [$this, 'render_performer_shortcode']);
        add_shortcode('comedy_houston_months', [$this, 'render_months_shortcode']);
        add_shortcode('comedy_houston_comedians', [$this, 'render_comedians_shortcode']);
        add_action('rest_api_init', [$this, 'register_performer_field']);
        add_action('wp_footer', [$this, 'emit_static_click_tracker'], 30);

        // Admin settings page
        add_action('admin_menu', [$this, 'add_settings_page']);
        add_action('admin_init', [$this, 'register_settings']);

        // Click redirect endpoint
        add_action('init', [$this, 'register_redirect_endpoint']);
        add_action('init', [$this, 'register_lead_cpt']);
        add_action('template_redirect', [$this, 'handle_redirect']);
        // 640px card-image proxy (?ch_img=). Runs before listing cache
        // headers so image responses are cached as images, not HTML.
        add_action('template_redirect', [$this, 'serve_card_image'], 0);

        // Cache-Control for pages containing the shortcode: the listings are
        // date-dependent ("Tonight"/"Tomorrow" labels, today/weekend filters
        // computed server-side at render time), so any cached copy must
        // expire at midnight America/Chicago or crawlers see yesterday's
        // shows. Sent from template_redirect (before any output) rather than
        // the shortcode, where headers may already be gone.
        add_action('template_redirect', [$this, 'send_cache_headers'], 5);

        // 301 the retired dated weekly roundups (/houston-comedy-shows-this-
        // week-YYYY-MM-DD/) to the evergreen /this-week/ page. The generator
        // no longer publishes dated posts; this consolidates the ~20 existing
        // ones' signals onto the page that stays. Runs before send_cache_headers
        // so the redirect wins even while the old posts still exist in WP.
        add_action('template_redirect', [$this, 'redirect_dated_weekly_posts'], 4);
        // Retired spotlight slugs → comedian page. On `wp` (priority 1), not
        // template_redirect: Rank Math's "redirect 404s to the homepage"
        // answers on `wp`, which fires first, and LiteSpeed then cached its
        // 301 to / for every old spotlight URL (2026-10-15).
        add_action('wp', [$this, 'redirect_legacy_spotlight'], 1);

        // Cache invalidation. Cache-Control alone can't fix a full-page cache
        // (LiteSpeed) that serves HTML without ever running PHP — the twice-
        // daily data import was updating events.json while cached listing
        // pages kept rendering days-old shows under "Tonight". Two paths:
        //   1. REST POST /wp-json/comedy-houston/v1/refresh — fired by the
        //      update-events GitHub Action right after it pushes new data
        //      (authenticated with the same application password the other
        //      publishing scripts use). Refetches events.json and purges.
        //   2. Hourly WP-cron fallback — refetches, compares a content hash,
        //      and purges only when the data actually changed (covers the
        //      case where the webhook isn't configured or fails).
        add_action('rest_api_init', [$this, 'register_refresh_route']);
        add_action('init', [$this, 'maybe_schedule_refresh_cron']);
        add_action('comedy_houston_refresh_events', [$this, 'cron_refresh_events']);
        register_deactivation_hook(__FILE__, [$this, 'clear_refresh_cron']);

        // Corporate booking inquiry form ([comedy_houston_inquiry]) — an
        // actual fillable form for the clean-comedy page, replacing the
        // mailto: dead-end. Submissions are validated (token + honeypot +
        // per-IP rate limit) and emailed to the inquiry address; the client
        // fires a GA4 `corporate_inquiry` event on success.
        add_shortcode('comedy_houston_inquiry', [$this, 'render_inquiry_form']);
        add_action('rest_api_init', [$this, 'register_inquiry_routes']);

        // Per-post noindex. The comedian-post generator marks its posts
        // ch_noindex; ~90 near-template preview posts were a sitewide
        // quality drag (all impressions, zero clicks). Posts stay live for
        // Instagram and the event cards' "More info" links — they just stop
        // being indexable. Add a ch_allow_index custom field (value 1) in WP
        // admin to re-index a post that earns real clicks; it wins over
        // ch_noindex so the generator can't flip it back.
        add_action('rest_api_init', [$this, 'register_noindex_fields']);
        add_action('wp_head', [$this, 'emit_noindex_meta'], 0);

        // ?ch_go= redirect URLs are kept out of the index by the X-Robots-Tag
        // header in handle_redirect(). They are deliberately NOT disallowed in
        // robots.txt any more: a disallow stops Google from fetching the URL,
        // so it never sees the noindex and indexes the bare URL from anchor
        // text instead ("indexed, though blocked by robots.txt"). Search
        // Console showed /?ch_go= URLs earning impressions for "the den comedy
        // club" that belong to the venue page (2026-10-05). Removed in 2.16.3.

        // Comedian-post schema: receive via REST custom field, emit from wp_head.
        // Keeps the <script type="application/ld+json"> tag out of post_content
        // entirely so wp_kses_post can't strip it on publish and so content
        // edits in Gutenberg can't corrupt the JSON graph.
        add_action('rest_api_init', [$this, 'register_comedian_schema_field']);
        add_action('wp_head', [$this, 'emit_comedian_schema_head'], 20);

        // Site-wide Organization JSON-LD (skipped when an SEO plugin that
        // already emits Organization schema is active).
        add_action('wp_head', [$this, 'emit_organization_schema'], 5);

        // Per-page SEO title/description (set via REST by the landing-page
        // sync script; skipped when an SEO plugin is active).
        add_action('rest_api_init', [$this, 'register_page_seo_fields']);
        add_filter('pre_get_document_title', [$this, 'filter_document_title'], 20);
        add_action('wp_head', [$this, 'emit_meta_description'], 1);

        // Meta Pixel base code (PageView) — custom events fire from
        // comedy-houston.js (TicketClick, performer Lead) and the corporate
        // inquiry form (Lead).
        add_action('wp_head', [$this, 'emit_meta_pixel'], 7);

        // 2.17.0: email leads. Agents and comics who email creative@ never
        // touch a form, so GA4 saw nothing. This footer snippet reports
        // email_click (mailto: link clicked) and email_copy (address copied
        // or right-clicked) on every page; the events need no GA4 setup.
        add_action('wp_footer', [$this, 'emit_email_lead_tracker'], 20);

        // Live dates in titles/H1s ({weekend_range} etc — see
        // expand_date_tokens). The SEO-plugin filters below only ever fire
        // on sites running that plugin, and each is a no-op on a string
        // with no token, so registering all of them is free.
        add_filter('the_title', [$this, 'filter_entry_title'], 20, 2);

        // "This show has already happened" banner on dated event posts.
        add_filter('the_content', [$this, 'prepend_past_event_notice'], 20);
        add_filter('the_content', [$this, 'canonicalize_content_urls'], 21);
        add_filter('wpseo_title', [$this, 'filter_seo_plugin_title'], 20);
        add_filter('rank_math/frontend/title', [$this, 'filter_seo_plugin_title'], 20);
        add_filter('aioseo_title', [$this, 'filter_seo_plugin_title'], 20);
        add_filter('seopress_titles_title', [$this, 'filter_seo_plugin_title'], 20);
        add_filter('wpseo_metadesc', [$this, 'filter_seo_plugin_description'], 20);
        add_filter('rank_math/frontend/description', [$this, 'filter_seo_plugin_description'], 20);

        // Keep the SEO plugin's robots directives and XML sitemap in
        // agreement with our ch_noindex flag — see force_noindex_robots().
        add_filter('rank_math/frontend/robots', [$this, 'force_noindex_robots'], 20);
        add_filter('wpseo_robots_array', [$this, 'force_noindex_robots_list'], 20);
        add_filter('rank_math/sitemap/entry', [$this, 'exclude_noindexed_from_sitemap'], 20, 3);
        // Rank Math owns Organization JSON-LD and breadcrumbs on this site.
        // Normalize those graphs: canonical host, breadcrumb item @type,
        // and both social profiles in sameAs.
        add_filter('rank_math/json_ld', [$this, 'filter_rank_math_jsonld'], 99, 2);

        // Email list (2.19.0): signup block, after-ticket-click prompt, the
        // subscriber screen in WP admin and the click report. See EMAIL LIST.
        add_action('rest_api_init', [$this, 'register_signup_routes']);
        add_shortcode('comedy_houston_signup', [$this, 'render_signup_shortcode']);
        add_action('wp_footer', [$this, 'emit_signup_ui'], 25);
        add_action('wp_footer', [$this, 'emit_ticket_link_patch'], 26);
        add_action('admin_menu', [$this, 'add_subscribers_page']);
        // 2.19.1: form tokens were being served from LiteSpeed's cache.
        add_action('wp_loaded', [$this, 'purge_cache_on_upgrade']);

        // Create clicks table on activation
        register_activation_hook(__FILE__, [$this, 'create_clicks_table']);
    }

    // =========================================================================
    // OPTIONS HELPERS
    // =========================================================================

    public function get_options() {
        return wp_parse_args(get_option(self::OPTION_KEY, []), $this->defaults);
    }

    // =========================================================================
    // FRONT-END ASSETS
    // =========================================================================

    public function register_assets() {
        // Cache-buster = VERSION plus the file's mtime, so a JS/CSS file
        // replaced through hPanel's file manager (Hostinger's FTP rejects
        // text uploads over ~12 KB) is picked up without a PHP redeploy.
        $dir = plugin_dir_path(__FILE__);
        wp_register_style(
            'comedy-houston-style',
            plugin_dir_url(__FILE__) . 'comedy-houston.css',
            [],
            self::VERSION . '.' . (int) @filemtime($dir . 'comedy-houston.css')
        );

        wp_register_script(
            'comedy-houston-app',
            plugin_dir_url(__FILE__) . 'comedy-houston.js',
            [],
            self::VERSION . '.' . (int) @filemtime($dir . 'comedy-houston.js'),
            true
        );
    }

    // =========================================================================
    // SHORTCODE
    // =========================================================================

    /**
     * 2.20.8: compact "Follow us for weekly picks" row with Instagram and
     * Facebook buttons. Styles live at the end of comedy-houston.css.
     */
    private function follow_row_html() {
        $ig_icon = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false"><path fill="currentColor" d="M12 2.16c3.2 0 3.58.01 4.85.07 3.25.15 4.77 1.69 4.92 4.92.06 1.27.07 1.65.07 4.85s-.01 3.58-.07 4.85c-.15 3.23-1.66 4.77-4.92 4.92-1.27.06-1.64.07-4.85.07s-3.58-.01-4.85-.07c-3.26-.15-4.77-1.7-4.92-4.92-.06-1.27-.07-1.64-.07-4.85s.01-3.58.07-4.85C2.38 3.92 3.9 2.38 7.15 2.23 8.42 2.17 8.8 2.16 12 2.16zm0 3.68a6.16 6.16 0 1 0 0 12.32 6.16 6.16 0 0 0 0-12.32zm0 10.16a4 4 0 1 1 0-8 4 4 0 0 1 0 8zm6.4-11.85a1.44 1.44 0 1 0 0 2.88 1.44 1.44 0 0 0 0-2.88z"/></svg>';
        $fb_icon = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false"><path fill="currentColor" d="M24 12.07C24 5.4 18.63 0 12 0S0 5.4 0 12.07C0 18.1 4.39 23.09 10.13 24v-8.44H7.08v-3.49h3.05V9.41c0-3.02 1.79-4.7 4.53-4.7 1.31 0 2.68.24 2.68.24v2.97h-1.51c-1.49 0-1.96.93-1.96 1.89v2.26h3.33l-.53 3.49h-2.8V24C19.61 23.09 24 18.1 24 12.07z"/></svg>';
        return '<div class="ch-follow" role="navigation" aria-label="Follow Comedy Houston on social media">'
            . '<span class="ch-follow-label">Follow us for weekly picks</span>'
            . '<a class="ch-follow-btn ch-follow-ig" href="https://www.instagram.com/comedyhoustontx/" target="_blank" rel="noopener" aria-label="Comedy Houston on Instagram (opens in a new tab)">'
            . $ig_icon . '<span>Instagram</span></a>'
            . '<a class="ch-follow-btn ch-follow-fb" href="https://www.facebook.com/comedyHouston" target="_blank" rel="noopener" aria-label="Comedy Houston on Facebook (opens in a new tab)">'
            . $fb_icon . '<span>Facebook</span></a>'
            . '</div>';
    }

    public function render_shortcode($atts) {
        $opts = $this->get_options();

        $atts = shortcode_atts([
            'theme'         => '',
            'filter'        => 'all',
            'max_price'     => '',
            'venue'         => '',
            'source'        => '',
            'title'         => '',
            'show_hero'         => 'true',
            'show_controls'     => 'true',
            'show_footer'       => 'true',
            'show_venue_filter' => 'true',
            'show_sort'         => 'true',
            'show_open_mic'     => 'true',
            'type'              => '',
            // Curated tag filter (config/show-tags.json → events.json tags[]),
            // e.g. [comedy_houston tag="black-comedy"].
            'tag'               => '',
            // Initial render window in days for the unfiltered ("all") view.
            // The full list (hundreds of events through +90 days) is only
            // rendered after the visitor clicks "Show all". 0 disables.
            'initial_days'      => '14',
            // Dated month page: month="2026-11" lists that calendar month
            // only (future dates), server-rendered, no listings JS. With
            // show_summary="true" a count + "Headliners this month" block
            // is prepended. See scripts/sync-month-pages.js.
            // 2.20.0: show_summary="true" also works with filter="weekend"
            // (the /this-weekend/ page): a count line and "Headliners this
            // weekend" above the listings, a day-by-day rundown below them.
            'month'             => '',
            'show_summary'      => 'false',
        ], $atts, self::SHORTCODE);

        $month_filter = preg_match('/^\d{4}-\d{2}$/', (string) $atts['month']) ? $atts['month'] : '';
        $atts['month'] = $month_filter;
        $static_render = $month_filter !== '';

        $scheme = !empty($atts['theme']) ? $atts['theme'] : $opts['color_scheme'];

        wp_enqueue_style('comedy-houston-style');
        if (!$static_render) {
            wp_enqueue_script('comedy-houston-app');
        } else {
            $this->static_render = true;
            $this->needs_static_tracker = true;
        }

        // Build redirect base URL for affiliate click tracking
        $redirect_base = home_url('/') . '?' . self::REDIRECT_VAR . '=';

        // Shortcode filter params passed to JS
        $shortcode_params = [
            'filter'   => sanitize_text_field($atts['filter']),
            'maxPrice' => $atts['max_price'] !== '' ? floatval($atts['max_price']) : null,
            'venue'    => sanitize_text_field($atts['venue']),
            'source'   => sanitize_text_field($atts['source']),
            'showOpenMic' => strtolower($atts['show_open_mic']) !== 'false',
            'type' => sanitize_text_field($atts['type']),
            'tag' => sanitize_text_field($atts['tag']),
            'initialDays' => max(0, intval($atts['initial_days'])),
        ];

        // Fetch the manifest once so we can (a) pass a slug-lookup map into
        // the JS config for client-side rendering, and (b) pass the raw posts
        // array into the SSR renderer for Googlebot. Missing/404 manifest is
        // fine — both render paths fall back to the old "Get Tickets only" UI.
        $manifest_posts = $this->fetch_manifest_data();

        // Build a compact lookup structure for JS: array of { date, comedian,
        // wpLink } tuples. Keeping it small so the inline script stays under
        // a few KB even with ~20 posts on disk.
        $js_comedian_posts = [];
        foreach ($manifest_posts as $p) {
            if (empty($p['date']) || empty($p['comedianName']) || empty($p['wpLink'])) continue;
            $js_comedian_posts[] = [
                'date' => $p['date'],
                'comedian' => $p['comedianName'],
                'wpLink' => $p['wpLink'],
            ];
        }

        // Use wp_add_inline_script for proper type handling (null, bool, numbers)
        $js_config = [
            'jsonUrl'         => sprintf(
                'https://raw.githubusercontent.com/%s/%s/main/events.json',
                sanitize_text_field($opts['github_user']),
                sanitize_text_field($opts['repo'])
            ),
            'colorScheme'     => sanitize_text_field($scheme),
            'trackClicks'      => (bool) $opts['track_clicks'],
            'showSourceBadges' => (bool) $opts['show_source_badges'],
            'redirectBase'     => esc_url($redirect_base),
            // 2.19.3: see emit_ticket_link_patch().
            'linkPatch'        => ($this->needs_link_patch = (bool) $opts['track_clicks']),
            'shortcodeParams'  => $shortcode_params,
            'comedianPosts'    => $js_comedian_posts,
            'venuePages'       => $this->build_venue_pages_map(),
            // Performer-booking MVP endpoints (PERFORMER_REQUESTS.md).
            'performerEndpoint' => esc_url_raw(rest_url('comedy-houston/v1/performer-interest')),
            'performerTokenUrl' => esc_url_raw($this->token_url('performer-token')),
        ];

        wp_add_inline_script(
            'comedy-houston-app',
            'window.ComedyHoustonConfig = ' . wp_json_encode($js_config) . ';',
            'before'
        );

        // Server-side render events for SEO (content visible to Googlebot without JS)
        $events_data = $this->fetch_events_data();
        $ch_ssr_html = '';
        $ch_ssr_jsonld = '';
        $ch_ssr_count = 0;
        $ch_ssr_updated_at = '';
        // 2.20.0: weekend summary blocks. Printed OUTSIDE #ch-app because
        // the listings JS rebuilds everything inside it.
        $ch_before_app = '';
        $ch_after_app = '';

        if ($events_data && !empty($events_data['events'])) {
            $filtered = $this->filter_events($events_data['events'], $atts);
            $ch_ssr_count = count($filtered);

            // Cap the initial "all" render to the next N days; the tail is
            // revealed by the "Show all" button (JS). JSON-LD below still
            // covers the full filtered list so schema is not affected.
            $initial_days = max(0, intval($atts['initial_days']));
            $ssr_events = $filtered;
            if ($initial_days > 0 && $atts['filter'] === 'all' && !$static_render) {
                $cutoff = $this->houston_date('Y-m-d', '+' . $initial_days . ' days');
                $windowed = array_values(array_filter($filtered, function ($ev) use ($cutoff) {
                    return ($ev['date'] ?? '') <= $cutoff;
                }));
                // Don't window down to an empty page (e.g. a quiet fortnight).
                if (!empty($windowed) && count($windowed) < count($filtered)) {
                    $ssr_events = $windowed;
                }
            }

            $ch_ssr_html = $this->render_ssr_html($ssr_events, $opts, $redirect_base, $manifest_posts);
            if (count($ssr_events) < $ch_ssr_count) {
                $ch_ssr_html .= '<div class="ch-show-all-wrap"><button type="button" class="ch-show-all-btn">'
                    . 'Show all ' . (int) $ch_ssr_count . ' upcoming shows</button></div>';
            }
            if ($static_render && strtolower($atts['show_summary']) === 'true') {
                $ch_ssr_html = $this->render_month_summary($filtered, $month_filter) . $ch_ssr_html;
            }
            if (!$static_render && $atts['filter'] === 'weekend' && strtolower($atts['show_summary']) === 'true') {
                $ch_before_app = $this->render_weekend_summary($filtered);
                $ch_after_app = $this->render_weekend_days($filtered);
            }
            $ch_ssr_jsonld = $this->render_jsonld($filtered);
            if (!empty($events_data['last_updated'])) {
                $ts = strtotime($events_data['last_updated']);
                if ($ts) {
                    $ch_ssr_updated_at = $this->houston_date_from_ts('M j, g:i A', $ts);
                }
            }
        }

        // Template visibility flags (available in the included template file)
        $ch_show_hero         = strtolower($atts['show_hero']) !== 'false';
        $ch_show_controls     = strtolower($atts['show_controls']) !== 'false';
        $ch_show_footer       = strtolower($atts['show_footer']) !== 'false';
        $ch_show_venue_filter = strtolower($atts['show_venue_filter']) !== 'false';
        $ch_show_sort         = strtolower($atts['show_sort']) !== 'false';
        $ch_hero_title        = sanitize_text_field($atts['title']);

        if ($static_render && $ch_ssr_html === '') {
            // No listings JS to fill the box, so say so instead of a spinner.
            $ch_ssr_html = '<div class="empty-state"><h2>No shows listed yet for ' . esc_html($this->month_label($month_filter)) . '</h2>'
                . '<p>Venues announce most dates two to six weeks out. Check <a href="' . esc_url(home_url('/this-weekend/')) . '">this weekend</a> '
                . 'or <a href="' . esc_url(home_url('/comedians/')) . '">every comedian coming to Houston</a>.</p></div>';
        }

        ob_start();
        // 2.20.8: "Follow us for weekly picks" row with Instagram and Facebook
        // buttons, printed above the listings (and above the weekend summary).
        // Skipped on venue pages, where the listings sit far below the article.
        if (trim((string) $atts['venue']) === '') {
            echo $this->follow_row_html();
        }
        echo $ch_before_app;
        // 2.20.7: a venue page gets a compact box above its shows, straight
        // under the "Upcoming shows at ..." heading, with the free-tickets
        // offer. It stays put (the script only moves listing/month_page).
        $venue_signup = (!$static_render && trim((string) $atts['venue']) !== '');
        if ($venue_signup) echo $this->auto_signup_block('venue_page', '', 'venue');
        // Output the theme class on the wrapper so CSS can switch palettes
        echo '<div id="ch-app" class="ch-theme-' . esc_attr($scheme) . ($static_render ? ' ch-static' : '') . '">';
        include plugin_dir_path(__FILE__) . 'comedy-houston-template.php';
        echo '</div>';
        echo $this->auto_signup_block($static_render ? 'month_page' : 'listing');
        echo $ch_after_app;
        $this->static_render = false;
        return ob_get_clean();
    }


    // =========================================================================
    // MONTH PAGES & COMEDIAN PAGES (2.18.0)
    // =========================================================================
    //
    // Three server-rendered shortcodes plus the live title tokens that make
    // an evergreen comedian page always say the right thing:
    //
    //   [comedy_houston_performer name=".." match="a|b" slug=".."]
    //       this comedian's UPCOMING Houston shows (cards + Event JSON-LD),
    //       an empty state when none, and an "Also coming to Houston" strip.
    //   [comedy_houston_months]
    //       navigation: the evergreen current-month post + each dated month
    //       page inside the lead window, with live show counts.
    //   [comedy_houston_comedians]
    //       the /comedians/ hub: every comedian with a page and a date on
    //       sale, sorted by date, then the month's other headliners.
    //
    // Comedians come from blog/comedians/comedians-index.json (written by
    // the generator and the reaper, fetched with a one-hour transient like
    // the spotlight index). Matching is a normalized-substring test on the
    // event title — the same normalization as scripts/lib/comedian-registry
    // .js normalizeName(), which both sides must keep in sync.

    /** Lowercase, accents stripped, punctuation → space, collapsed. */
    private function normalize_match_text($str) {
        $s = remove_accents((string) $str);
        $s = strtolower($s);
        $s = preg_replace('/[^a-z0-9]+/', ' ', $s);
        return trim(preg_replace('/\s+/', ' ', $s));
    }

    /** Ticketmaster venue strings end in " - TX"; readers don't need it. */
    private function pretty_venue($venue) {
        return trim(preg_replace('/\s+[-–—]\s+TX$/u', '', (string) $venue));
    }

    private function month_number($name) {
        $months = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
        $i = array_search($name, $months, true);
        return $i === false ? 0 : $i + 1;
    }

    /** "2026-11" → "November 2026". */
    private function month_label($ym) {
        $ts = strtotime($ym . '-01 12:00:00');
        return $ts ? date('F Y', $ts) : $ym;
    }

    /**
     * Dated month pages inside the lead window, newest last:
     * [ ['ym' => '2026-11', 'label' => 'November 2026', 'url' => ...], ... ]
     * Same rule as scripts/sync-month-pages.js targetMonths(), one day
     * stricter (MONTH_NAV_LEAD_DAYS) so the nav trails the sync.
     */
    private function month_nav_records() {
        $today = $this->houston_date('Y-m-d');
        $today_ts = strtotime($today . ' 12:00:00');
        $out = [];
        for ($k = 1; $k <= 4; $k++) {
            $first = new DateTime($today, new DateTimeZone('America/Chicago'));
            $first->modify('first day of +' . $k . ' month');
            $first_ts = strtotime($first->format('Y-m-d') . ' 12:00:00');
            $days = (int) round(($first_ts - $today_ts) / 86400);
            if ($days > self::MONTH_NAV_LEAD_DAYS) break;
            // Only link a page the daily sync has actually created (cheap:
            // get_page_by_path() is object-cached). A month that entered
            // the window today, or a failed sync, must not produce a 404.
            $slug = 'comedy-shows-houston-' . strtolower($first->format('F')) . '-' . $first->format('Y');
            $page = get_page_by_path($slug, OBJECT, 'page');
            if (!$page || $page->post_status !== 'publish') continue;
            $ym = $first->format('Y-m');
            $out[] = [
                'ym'    => $ym,
                'label' => $first->format('F Y'),
                'url'   => home_url('/comedy-shows-houston-' . strtolower($first->format('F')) . '-' . $first->format('Y') . '/'),
            ];
        }
        return $out;
    }

    /** Per-request cache of upcoming_events() (hub + nav + strip share it). */
    private $upcoming_cache = null;

    /** Upcoming, not cancelled, sorted — the base set for all three shortcodes. */
    private function upcoming_events() {
        if ($this->upcoming_cache !== null) return $this->upcoming_cache;
        $data = $this->fetch_events_data();
        if (!$data || empty($data['events'])) return $this->upcoming_cache = [];
        $today = $this->houston_date('Y-m-d');
        $out = [];
        foreach ($data['events'] as $ev) {
            $date = $ev['date'] ?? '';
            if ($date === '' || $date < $today) continue;
            if (($ev['status'] ?? '') === 'cancelled') continue;
            // Normalized title once per request, not once per comedian per
            // event (the hub matches every index comedian against every
            // upcoming event).
            $ev['_norm'] = ' ' . $this->normalize_match_text($ev['name'] ?? '') . ' ';
            $out[] = $ev;
        }
        usort($out, function ($a, $b) {
            $dc = strcmp($a['date'] ?? '', $b['date'] ?? '');
            return $dc !== 0 ? $dc : strcmp($a['time'] ?? '', $b['time'] ?? '');
        });
        return $this->upcoming_cache = $out;
    }

    /**
     * Events whose normalized title contains any of the (normalized) terms
     * as whole words: "mo amer" is in "mehdi & mo amer in houston", not in
     * "promo america". Mirrors containsTerm() in lib/comedian-registry.js.
     */
    private function events_matching_terms($events, $terms) {
        $norm_terms = [];
        foreach ((array) $terms as $t) {
            $n = $this->normalize_match_text($t);
            if ($n !== '' && strlen($n) >= 3) $norm_terms[] = ' ' . $n . ' ';
        }
        if (empty($norm_terms)) return [];
        $out = [];
        foreach ($events as $ev) {
            $name = $ev['_norm'] ?? (' ' . $this->normalize_match_text($ev['name'] ?? '') . ' ');
            foreach ($norm_terms as $t) {
                if (strpos($name, $t) !== false) { $out[] = $ev; break; }
            }
        }
        return $out;
    }

    /**
     * blog/comedians/comedians-index.json from GitHub, one-hour transient.
     * Returns ['comedians' => [...], 'archived_legacy_slugs' => [...]].
     */
    public function fetch_comedians_index() {
        $opts = $this->get_options();
        $cache_key = 'ch_comidx_' . md5($opts['github_user'] . '_' . $opts['repo']);
        $cached = get_transient($cache_key);
        if ($cached !== false) return $cached;

        $url = sprintf(
            'https://raw.githubusercontent.com/%s/%s/main/blog/comedians/comedians-index.json',
            sanitize_text_field($opts['github_user']),
            sanitize_text_field($opts['repo'])
        );
        $empty = ['comedians' => [], 'archived_legacy_slugs' => []];
        $response = wp_remote_get($url, ['timeout' => 10]);
        if (is_wp_error($response) || wp_remote_retrieve_response_code($response) !== 200) {
            set_transient($cache_key, $empty, 5 * MINUTE_IN_SECONDS);
            return $empty;
        }
        $data = json_decode(wp_remote_retrieve_body($response), true);
        if (!is_array($data) || !isset($data['comedians']) || !is_array($data['comedians'])) {
            set_transient($cache_key, $empty, 5 * MINUTE_IN_SECONDS);
            return $empty;
        }
        $out = [
            'comedians'            => array_values(array_filter($data['comedians'], function ($c) {
                return is_array($c) && !empty($c['name']) && !empty($c['wpLink']) && !empty($c['slug']);
            })),
            'archived_legacy_slugs' => isset($data['archived_legacy_slugs']) && is_array($data['archived_legacy_slugs'])
                ? $data['archived_legacy_slugs'] : [],
        ];
        set_transient($cache_key, $out, HOUR_IN_SECONDS);
        return $out;
    }

    /** Drop any cached response for every retired spotlight URL in the index. */
    private function purge_legacy_spotlight_urls() {
        $idx = $this->fetch_comedians_index();
        $slugs = $idx['archived_legacy_slugs'];
        foreach ($idx['comedians'] as $c) {
            $slugs = array_merge($slugs, (array) ($c['legacy_slugs'] ?? []));
        }
        foreach (array_unique($slugs) as $slug) {
            if (!is_string($slug) || $slug === '') continue;
            do_action('litespeed_purge_url', home_url('/' . $slug . '/'));
        }
        return count($slugs);
    }

    /** 301 target for a retired spotlight slug, or '' when unknown. */
    private function legacy_spotlight_target($slug) {
        $idx = $this->fetch_comedians_index();
        foreach ($idx['comedians'] as $c) {
            if (in_array($slug, (array) ($c['legacy_slugs'] ?? []), true)) {
                // Built here rather than trusting the stored wpLink, so a
                // www/non-www change can never make wp_safe_redirect()
                // bounce the visitor to wp-admin.
                return home_url('/' . self::COMEDIANS_HUB_SLUG . '/' . sanitize_title($c['slug']) . '/');
            }
        }
        if (in_array($slug, $idx['archived_legacy_slugs'], true)) {
            return home_url('/' . self::COMEDIANS_HUB_SLUG . '/');
        }
        return '';
    }

    /**
     * Group upcoming events by who is performing. A comedian from the index
     * owns every event their match terms hit (linked to their page); other
     * events flagged `headliner` at ingest (config/announce-venues.json via
     * scripts/fetch-events.js) are grouped by extracted performer name +
     * venue (unlinked). Returns groups sorted by first date:
     *   ['label', 'url', 'slug', 'venue', 'dates' => [...], 'matched' => bool]
     */
    private function headliner_groups($events, $index_comedians, $only_matched = false) {
        $groups = [];
        $claimed = [];
        foreach ($index_comedians as $c) {
            $hits = $this->events_matching_terms($events, $c['match'] ?? [$c['name']]);
            if (empty($hits)) continue;
            $g = ['label' => $c['name'], 'url' => $c['wpLink'], 'slug' => $c['slug'], 'venue' => '', 'dates' => [], 'venues' => [], 'matched' => true];
            foreach ($hits as $ev) {
                $claimed[$ev['id'] ?? ($ev['name'] . $ev['date'])] = true;
                $g['dates'][] = $ev['date'];
                $g['venues'][$this->pretty_venue($ev['venue'] ?? '')] = true;
            }
            $g['dates'] = array_values(array_unique($g['dates']));
            sort($g['dates']);
            $g['venue'] = implode(', ', array_slice(array_keys($g['venues']), 0, 2));
            $groups['c:' . $c['slug']] = $g;
        }
        if (!$only_matched) {
            foreach ($events as $ev) {
                $key_id = $ev['id'] ?? ($ev['name'] . $ev['date']);
                if (isset($claimed[$key_id]) || empty($ev['headliner'])) continue;
                $venue = $this->pretty_venue($ev['venue'] ?? '');
                $label = $this->headliner_label($ev['name'] ?? '', $venue);
                if ($label === '') continue;
                $key = 'e:' . $this->normalize_match_text($label) . '@' . $this->normalize_match_text($venue);
                if (!isset($groups[$key])) {
                    $groups[$key] = ['label' => $label, 'url' => '', 'slug' => '', 'venue' => $venue, 'dates' => [], 'venues' => [$venue => true], 'matched' => false];
                }
                $groups[$key]['dates'][] = $ev['date'];
            }
        }
        foreach ($groups as &$g) {
            $g['dates'] = array_values(array_unique($g['dates']));
            sort($g['dates']);
        }
        unset($g);
        $list = array_values($groups);
        usort($list, function ($a, $b) {
            $dc = strcmp($a['dates'][0] ?? '', $b['dates'][0] ?? '');
            return $dc !== 0 ? $dc : strcmp($a['label'], $b['label']);
        });
        return $list;
    }

    /**
     * Display label for an unlinked headliner event. The venue's own
     * framing is stripped first ("The Riot Comedy Club presents Headliner
     * Will Abeles" → "Will Abeles", "Comedian Shane Torres" → "Shane
     * Torres"), then extract_performer_name() trims tour subtitles; when
     * that rejects the name (a show title like "Group Therapy") the cleaned
     * title itself is used. '' when nothing usable is left.
     */
    private function headliner_label($event_name, $venue = '') {
        $n = trim((string) $event_name);
        if ($n === '') return '';
        if (preg_match('/\bpresents\b\s*:?\s*(.+)$/iu', $n, $m)) {
            $n = trim($m[1]);
        }
        // Twice on purpose: "presents Headliner Comedian X" stacks two.
        $n = preg_replace('/^(?:comedian|headliner|comic)\s+/iu', '', $n);
        $n = preg_replace('/^(?:comedian|headliner|comic)\s+/iu', '', $n);
        $n = trim($n, " \t\"'“”");
        if ($n === '') return '';
        $person = $this->extract_performer_name($n);
        $label = $person !== '' ? $person : $n;
        // extract_performer_name() cuts at subtitle separators and can
        // leave an opening quote behind ('Franco Escamilla "El Juicio').
        if (substr_count($label, '"') % 2 === 1) $label = str_replace('"', '', $label);
        if ($venue !== '' && $this->normalize_match_text($label) === $this->normalize_match_text($venue)) return '';
        return mb_strlen($label) > 70 ? mb_substr($label, 0, 67) . '…' : $label;
    }

    /** "Sat, Nov 7" or "Nov 7–9" style date summary for a group. */
    private function group_dates_label($dates) {
        $n = count($dates);
        if ($n === 0) return '';
        $first = strtotime($dates[0] . ' 12:00:00');
        if ($n === 1) return date('D, M j', $first);
        $last = strtotime($dates[$n - 1] . ' 12:00:00');
        if (date('M', $first) === date('M', $last)) {
            return date('M j', $first) . '–' . date('j', $last) . ' (' . $n . ' shows)';
        }
        return date('M j', $first) . '–' . date('M j', $last) . ' (' . $n . ' shows)';
    }

    private function render_group_item($g) {
        $name = $g['url']
            ? '<a href="' . esc_url($g['url']) . '"><strong>' . esc_html($g['label']) . '</strong></a>'
            : '<strong>' . esc_html($g['label']) . '</strong>';
        $venue_html = '';
        if ($g['venue'] !== '') {
            $venue_page = $this->venue_page_url($g['venue']);
            $venue_html = $venue_page
                ? '<a href="' . esc_url($venue_page) . '">' . esc_html($g['venue']) . '</a>'
                : esc_html($g['venue']);
        }
        return '<li>' . $name . ($venue_html ? ' at ' . $venue_html : '') . ' <span class="ch-dates">' . esc_html($this->group_dates_label($g['dates'])) . '</span></li>';
    }

    /**
     * Count line + "Headliners in {Month}" for a month page, prepended to
     * the server-rendered cards.
     */
    private function render_month_summary($events, $ym) {
        if (empty($events)) return '';
        $venues = [];
        $free = 0;
        $mics = 0;
        $min_price = null;
        foreach ($events as $ev) {
            $venues[$this->pretty_venue($ev['venue'] ?? '')] = true;
            $pm = $ev['price_min'] ?? null;
            if ($pm !== null && floatval($pm) == 0) $free++;
            if (!empty($ev['is_open_mic'])) $mics++;
            if ($pm !== null && floatval($pm) > 0 && ($min_price === null || floatval($pm) < $min_price)) $min_price = floatval($pm);
        }
        $n = count($events);
        $label = $this->month_label($ym);
        $html = '<div class="ch-month-summary">';
        $html .= '<p class="ch-month-count"><strong>' . $n . ' show' . ($n !== 1 ? 's' : '') . '</strong> at <strong>' . count($venues) . ' venue' . (count($venues) !== 1 ? 's' : '') . '</strong> in ' . esc_html($label);
        if ($min_price !== null) $html .= ', from $' . number_format($min_price, 0);
        if ($free > 0) $html .= ' &middot; ' . $free . ' free';
        if ($mics > 0) $html .= ' &middot; ' . $mics . ' open mic' . ($mics !== 1 ? 's' : '');
        $html .= '. Updated twice daily.</p>';

        $idx = $this->fetch_comedians_index();
        $groups = array_slice($this->headliner_groups($events, $idx['comedians']), 0, 25);
        if (!empty($groups)) {
            $html .= '<h2 class="ch-month-headliners-title">Headliners in ' . esc_html(date('F', strtotime($ym . '-01 12:00:00'))) . '</h2><ul class="ch-headliners">';
            foreach ($groups as $g) $html .= $this->render_group_item($g);
            $html .= '</ul>';
        }
        $html .= '</div>';
        return $html;
    }

    // --- /this-weekend/ summary (2.20.0) ---------------------------------------

    /** Inline styles for the weekend blocks, printed once per page. */
    private function weekend_styles() {
        if ($this->weekend_styles_done) return '';
        $this->weekend_styles_done = true;
        return '<style>.ch-weekend-summary{margin:0 0 1.25rem}.ch-weekend-summary p{margin:0 0 .5rem}'
            . '.ch-weekend-summary h2,.ch-weekend-days h2{font-size:1.25rem;margin:1rem 0 .4rem}'
            . '.ch-weekend-days{margin:2rem 0 1rem}.ch-weekend-days h3{font-size:1.05rem;margin:1.1rem 0 .25rem}.ch-weekend-days p{margin:0 0 .5rem;line-height:1.6}'
            . '.ch-weekend-summary .ch-headliners{margin:0 0 .5rem 1.25rem;padding:0;line-height:1.75}'
            . '.ch-weekend-summary .ch-dates{opacity:.72;font-size:.9em;white-space:nowrap}</style>';
    }

    /** Count, venue count, lowest price, free and open mic counts for a set of events. */
    private function event_set_facts($events) {
        $venues = [];
        $free = 0;
        $mics = 0;
        $min_price = null;
        foreach ($events as $ev) {
            $venues[$this->pretty_venue($ev['venue'] ?? '')] = true;
            $pm = $ev['price_min'] ?? null;
            if ($pm !== null && floatval($pm) == 0) $free++;
            if (!empty($ev['is_open_mic'])) $mics++;
            if ($pm !== null && floatval($pm) > 0 && ($min_price === null || floatval($pm) < $min_price)) $min_price = floatval($pm);
        }
        return ['n' => count($events), 'venues' => count($venues), 'free' => $free, 'mics' => $mics, 'min_price' => $min_price];
    }

    /**
     * Above the weekend listings: one count line and "Headliners in Houston
     * this weekend" (each name linked to the comedian's page where there is
     * one, each venue to its venue page). Short on purpose: the cards under
     * it are what earn the ticket clicks.
     */
    private function render_weekend_summary($events) {
        if (empty($events)) return '';
        $f = $this->event_set_facts($events);
        $html = $this->weekend_styles() . '<div class="ch-weekend-summary">';
        $html .= '<p class="ch-month-count"><strong>' . $f['n'] . ' show' . ($f['n'] !== 1 ? 's' : '') . '</strong> at <strong>'
            . $f['venues'] . ' venue' . ($f['venues'] !== 1 ? 's' : '') . '</strong> in Houston this weekend';
        if ($f['min_price'] !== null) $html .= ', from $' . number_format($f['min_price'], 0);
        if ($f['free'] > 0) $html .= ' &middot; ' . $f['free'] . ' free';
        if ($f['mics'] > 0) $html .= ' &middot; ' . $f['mics'] . ' open mic' . ($f['mics'] !== 1 ? 's' : '');
        $html .= '. Updated twice daily.</p>';

        $idx = $this->fetch_comedians_index();
        $groups = array_slice($this->headliner_groups($events, $idx['comedians']), 0, 10);
        if (!empty($groups)) {
            $html .= '<h2>Headliners in Houston this weekend</h2><ul class="ch-headliners">';
            foreach ($groups as $g) $html .= $this->render_group_item($g);
            $html .= '</ul>';
        }
        return $html . '</div>';
    }

    /**
     * Below the weekend listings: a short paragraph per day (Friday,
     * Saturday, Sunday) with how many shows, when the first and last start,
     * the lowest price and that night's headliners. Plain text for readers
     * who want one night, and for search engines a dated, day-structured
     * summary the card list alone does not give them.
     */
    private function render_weekend_days($events) {
        if (empty($events)) return '';
        $by_day = [];
        foreach ($events as $ev) {
            $d = $ev['date'] ?? '';
            if ($d !== '') $by_day[$d][] = $ev;
        }
        if (empty($by_day)) return '';
        ksort($by_day);
        $idx = $this->fetch_comedians_index();
        $html = $this->weekend_styles() . '<div class="ch-weekend-days"><h2>Houston comedy this weekend, day by day</h2>';
        foreach ($by_day as $date => $evs) {
            $ts = strtotime($date . ' 12:00:00');
            $f = $this->event_set_facts($evs);
            $html .= '<h3>' . esc_html(date('l, F j', $ts)) . '</h3><p>';
            $html .= $f['n'] . ' show' . ($f['n'] !== 1 ? 's' : '') . ' at ' . $f['venues'] . ' venue' . ($f['venues'] !== 1 ? 's' : '');

            // First and last start time, when the listings carry times.
            $starts = [];
            foreach ($evs as $ev) {
                $t = isset($ev['time']) ? strtotime('2000-01-01 ' . $ev['time']) : false;
                if ($t !== false && !empty($ev['time'])) $starts[$t] = $ev['time'];
            }
            if (count($starts) > 1) {
                ksort($starts);
                $times = array_values($starts);
                $html .= ', the first at ' . esc_html($times[0]) . ' and the last at ' . esc_html($times[count($times) - 1]);
            } elseif (count($starts) === 1) {
                $html .= ', at ' . esc_html(array_values($starts)[0]);
            }
            if ($f['min_price'] !== null) $html .= '. Tickets from $' . number_format($f['min_price'], 0);
            $html .= '.';

            $groups = $this->headliner_groups($evs, $idx['comedians']);
            if (!empty($groups)) {
                $names = [];
                foreach (array_slice($groups, 0, 6) as $g) {
                    $name = $g['url']
                        ? '<a href="' . esc_url($g['url']) . '">' . esc_html($g['label']) . '</a>'
                        : esc_html($g['label']);
                    $names[] = $name . ($g['venue'] !== '' ? ' at ' . esc_html($g['venue']) : '');
                }
                $more = count($groups) - count($names);
                $html .= (count($groups) === 1 ? ' Headliner: ' : ' Headliners: ') . implode(', ', $names) . ($more > 0 ? ', and ' . $more . ' more' : '') . '.';
            }
            $extras = [];
            if ($f['free'] > 0) $extras[] = $f['free'] . ' free show' . ($f['free'] !== 1 ? 's' : '');
            if ($f['mics'] > 0) $extras[] = $f['mics'] . ' open mic' . ($f['mics'] !== 1 ? 's' : '');
            if (!empty($extras)) $html .= ' Also ' . implode(' and ', $extras) . '.';
            $html .= '</p>';
        }
        return $html . '</div>';
    }

    // --- [comedy_houston_performer] -----------------------------------------

    /** The queried page's performer meta (set by the generator), or null. */
    private function current_performer() {
        if ($this->performer_cache !== null) return $this->performer_cache ?: null;
        // Before the main query is set up (a theme calling a title filter
        // early) nothing is known yet; don't cache that as "no performer".
        if (!did_action('wp')) return null;
        $this->performer_cache = false;
        if (!is_singular(['page', 'post'])) return null;
        $post = get_queried_object();
        if (!$post || empty($post->ID)) return null;
        $raw = get_post_meta($post->ID, '_ch_performer', true);
        if (!is_string($raw) || $raw === '') return null;
        $decoded = json_decode($raw, true);
        if (!is_array($decoded) || empty($decoded['name'])) return null;
        $this->performer_cache = [
            'name'  => (string) $decoded['name'],
            'match' => !empty($decoded['match']) && is_array($decoded['match']) ? $decoded['match'] : [$decoded['name']],
            'slug'  => (string) ($decoded['slug'] ?? ''),
        ];
        return $this->performer_cache;
    }

    private function current_performer_events() {
        if ($this->performer_events_cache !== null) return $this->performer_events_cache;
        $perf = $this->current_performer();
        $this->performer_events_cache = $perf ? $this->events_matching_terms($this->upcoming_events(), $perf['match']) : [];
        return $this->performer_events_cache;
    }

    /**
     * Live tokens for comedian pages (see scripts/lib/comedian-page.js):
     *   {performer_next_short}    "Oct 28 at Toyota Center"   | "Shows, Tickets and Dates"
     *   {performer_next_h1}       "Wednesday, October 28 at Toyota Center" | same fallback
     *   {performer_next_sentence} "Dave Chappelle plays Toyota Center in Houston on Wednesday, October 28, 2026."
     *                             | "No Houston dates on sale right now for Dave Chappelle."
     * Always defined so a stray token never renders literally.
     */
    private function performer_tokens() {
        $fallback = 'Shows, Tickets and Dates';
        $perf = $this->current_performer();
        if (!$perf) {
            return [
                '{performer_next_sentence}' => '',
                '{performer_next_short}'    => $fallback,
                '{performer_next_h1}'       => $fallback,
            ];
        }
        $events = $this->current_performer_events();
        if (empty($events)) {
            return [
                '{performer_next_sentence}' => 'No Houston dates on sale right now for ' . $perf['name'] . '.',
                '{performer_next_short}'    => $fallback,
                '{performer_next_h1}'       => $fallback,
            ];
        }
        $first = $events[0];
        $ts = strtotime($first['date'] . ' 12:00:00');
        $venue = $this->pretty_venue($first['venue'] ?? 'Houston');
        $n = count($events);
        return [
            '{performer_next_sentence}' => $perf['name'] . ' plays ' . $venue . ' in Houston on ' . date('l, F j, Y', $ts)
                . ($n > 1 ? ' (' . $n . ' shows)' : '') . '.',
            '{performer_next_short}'    => date('M j', $ts) . ' at ' . $venue,
            '{performer_next_h1}'       => date('l, F j', $ts) . ' at ' . $venue,
        ];
    }

    public function render_performer_shortcode($atts) {
        $atts = shortcode_atts(['name' => '', 'match' => '', 'slug' => ''], $atts, 'comedy_houston_performer');
        $name = sanitize_text_field($atts['name']);
        if ($name === '') return '';
        $terms = array_filter(array_map('trim', explode('|', (string) $atts['match'])));
        if (empty($terms)) $terms = [$name];
        $opts = $this->get_options();
        $scheme = $opts['color_scheme'];

        wp_enqueue_style('comedy-houston-style');
        $this->static_render = true;
        $this->needs_static_tracker = true;

        $redirect_base = home_url('/') . '?' . self::REDIRECT_VAR . '=';
        $events = $this->events_matching_terms($this->upcoming_events(), $terms);

        $html = '<div id="ch-app" class="ch-theme-' . esc_attr($scheme) . ' ch-static ch-performer">';
        $html .= '<main class="ch-main">';
        if (!empty($events)) {
            $html .= $this->render_ssr_html($events, $opts, $redirect_base, []);
            $html .= $this->render_jsonld($events);
        } else {
            $html .= '<div class="empty-state"><h2>No upcoming Houston dates</h2>'
                . '<p>No ' . esc_html($name) . ' shows are on sale in Houston right now. This page updates the day a date is announced. '
                . 'Meanwhile: <a href="' . esc_url(home_url('/this-weekend/')) . '">this weekend\'s shows</a> or '
                . '<a href="' . esc_url(home_url('/' . self::COMEDIANS_HUB_SLUG . '/')) . '">every comedian coming to Houston</a>.</p></div>';
        }
        $html .= '</main>';
        $html .= $this->render_also_coming(sanitize_text_field($atts['slug']));
        $html .= '</div>';
        // No dates: offer the "tell me when they are back" alert. Dates on
        // sale: the regular Thursday-list block under the cards.
        $html .= empty($events)
            ? $this->auto_signup_block('comedian_alert', $name)
            : $this->auto_signup_block('comedian_page');
        $this->static_render = false;
        return $html;
    }

    /** Up to six other comedians with a date on sale, soonest first. */
    private function render_also_coming($exclude_slug) {
        $idx = $this->fetch_comedians_index();
        if (empty($idx['comedians'])) return '';
        $groups = $this->headliner_groups($this->upcoming_events(), $idx['comedians'], true);
        $items = [];
        foreach ($groups as $g) {
            if ($g['slug'] === $exclude_slug) continue;
            $items[] = '<a href="' . esc_url($g['url']) . '">' . esc_html($g['label']) . '</a> <span class="ch-dates">(' . esc_html($this->group_dates_label($g['dates'])) . ')</span>';
            if (count($items) >= 6) break;
        }
        if (empty($items)) return '';
        return '<p class="ch-also-coming"><strong>Also coming to Houston:</strong> ' . implode(' &middot; ', $items)
            . ' &middot; <a href="' . esc_url(home_url('/' . self::COMEDIANS_HUB_SLUG . '/')) . '">all comedians</a></p>';
    }

    // --- [comedy_houston_months] --------------------------------------------

    public function render_months_shortcode() {
        $events = $this->upcoming_events();
        $this_ym = $this->houston_date('Y-m');
        $counts = [];
        foreach ($events as $ev) {
            $ym = substr($ev['date'] ?? '', 0, 7);
            $counts[$ym] = ($counts[$ym] ?? 0) + 1;
        }
        $items = [];
        $current = get_queried_object();
        $current_slug = ($current && !empty($current->post_name)) ? $current->post_name : '';
        $this_label = 'This month (' . date('F', strtotime($this_ym . '-01 12:00:00')) . ')';
        $this_count = $counts[$this_ym] ?? 0;
        $items[] = $current_slug === self::EVERGREEN_MONTH_SLUG
            ? '<li class="current">' . esc_html($this_label) . ($this_count ? ' <span class="ch-dates">' . $this_count . ' shows</span>' : '') . '</li>'
            : '<li><a href="' . esc_url(home_url('/' . self::EVERGREEN_MONTH_SLUG . '/')) . '">' . esc_html($this_label) . '</a>'
                . ($this_count ? ' <span class="ch-dates">' . $this_count . ' shows</span>' : '') . '</li>';
        foreach ($this->month_nav_records() as $rec) {
            $count = $counts[$rec['ym']] ?? 0;
            $is_current = $current_slug !== '' && strpos($rec['url'], '/' . $current_slug . '/') !== false;
            $items[] = $is_current
                ? '<li class="current">' . esc_html($rec['label']) . ($count ? ' <span class="ch-dates">' . $count . ' shows</span>' : '') . '</li>'
                : '<li><a href="' . esc_url($rec['url']) . '">' . esc_html($rec['label']) . '</a>' . ($count ? ' <span class="ch-dates">' . $count . ' shows</span>' : '') . '</li>';
        }
        return '<nav class="ch-months" aria-label="Comedy shows by month"><strong>By month:</strong><ul>' . implode('', $items) . '</ul></nav>';
    }

    // --- [comedy_houston_comedians] -----------------------------------------

    public function render_comedians_shortcode() {
        $events = $this->upcoming_events();
        $idx = $this->fetch_comedians_index();
        $groups = $this->headliner_groups($events, $idx['comedians']);
        $matched = array_values(array_filter($groups, function ($g) { return $g['matched']; }));
        $others  = array_values(array_filter($groups, function ($g) { return !$g['matched']; }));

        $html = '<div class="ch-comedians-hub">';
        if (!empty($matched)) {
            $html .= '<h2>On sale now, soonest first</h2><ul class="ch-headliners ch-headliners-linked">';
            foreach ($matched as $g) $html .= $this->render_group_item($g);
            $html .= '</ul>';
        }
        if (!empty($others)) {
            $html .= '<h2>More headliners and shows on sale</h2><ul class="ch-headliners">';
            foreach (array_slice($others, 0, 60) as $g) $html .= $this->render_group_item($g);
            $html .= '</ul>';
        }
        if (empty($matched) && empty($others)) {
            $html .= '<p>No headliner dates are on sale right now. See <a href="' . esc_url(home_url('/this-weekend/')) . '">this weekend\'s shows</a>.</p>';
        }
        $html .= $this->render_months_shortcode();
        $html .= '</div>';
        return $html;
    }

    // --- REST field: _ch_performer -------------------------------------------

    /**
     * `ch_performer` on pages and posts: a JSON string {name, match[], slug}
     * written by scripts/lib/comedian-page.js. It is what makes a page a
     * comedian page: the {performer_next_*} title tokens and the performer
     * shortcode's "also coming" strip read it.
     */
    public function register_performer_field() {
        register_rest_field(['page', 'post'], 'ch_performer', [
            'schema' => [
                'description' => 'Comedian page descriptor (JSON: name, match terms, slug).',
                'type'        => 'string',
                'context'     => ['view', 'edit'],
            ],
            'get_callback' => function ($post_arr) {
                $val = get_post_meta($post_arr['id'], '_ch_performer', true);
                return is_string($val) ? $val : '';
            },
            'update_callback' => function ($value, $post) {
                if (!is_string($value)) {
                    return new WP_Error('ch_performer_invalid_type', 'ch_performer must be a JSON-encoded string.', ['status' => 400]);
                }
                if ($value === '') {
                    delete_post_meta($post->ID, '_ch_performer');
                    return true;
                }
                $decoded = json_decode($value, true);
                if (!is_array($decoded) || empty($decoded['name']) || !is_string($decoded['name'])) {
                    return new WP_Error('ch_performer_invalid', 'ch_performer must be JSON with a "name".', ['status' => 400]);
                }
                $clean = [
                    'name'  => sanitize_text_field($decoded['name']),
                    'match' => array_values(array_filter(array_map('sanitize_text_field', (array) ($decoded['match'] ?? [])))),
                    'slug'  => sanitize_title((string) ($decoded['slug'] ?? '')),
                ];
                update_post_meta($post->ID, '_ch_performer', wp_json_encode($clean, JSON_UNESCAPED_UNICODE));
                return true;
            },
        ]);
    }

    // --- Click tracking without the listings JS -------------------------------

    /**
     * Server-rendered listings (month pages, comedian pages) do not load
     * comedy-houston.js, which is where ticket_click / TicketClick fire.
     * This footer snippet reports the same events with the same parameters
     * (keep in sync with trackTicketClick() in comedy-houston.js) so the
     * GA4 reports don't go blind on the new page types.
     */
    public function emit_static_click_tracker() {
        if (!$this->needs_static_tracker || is_admin()) return;
        // Styles for the 2.18.0 markup ride along inline: comedy-houston.css
        // cannot be deployed over Hostinger's FTP (450 on text files above
        // ~12 KB) and must not be a prerequisite for these pages to look
        // right. Small enough to live here.
        ?>
<style>
.ch-months{margin:0 0 1.5rem}.ch-months ul{list-style:none;padding:0;margin:.35em 0 0;display:flex;flex-wrap:wrap;gap:.4em 1.4em}.ch-months li.current{font-weight:700}
.ch-dates{opacity:.72;font-size:.9em;white-space:nowrap}
.ch-headliners{margin:0 0 1.25rem 1.25rem;padding:0;line-height:1.75}
#ch-app .ch-month-summary{padding:.25rem 0 1.5rem}#ch-app .ch-month-summary p{margin:0 0 .5rem}#ch-app .ch-month-summary h2{font-size:1.2rem;margin:1rem 0 .4rem}
#ch-app .ch-also-coming{padding:1.25rem 0 .25rem;font-size:.95rem;line-height:1.7}#ch-app .ch-also-coming a{text-decoration:underline}
#ch-app.ch-performer .ch-main{padding-top:0}
</style>
<script>
(function(){
  function dest(h){try{var u=new URL(h,location.href);var p=u.searchParams.get('<?php echo esc_js(self::REDIRECT_VAR); ?>');if(!p)return h;p=p.replace(/-/g,'+').replace(/_/g,'/');while(p.length%4)p+='=';return atob(p);}catch(e){return h;}}
  document.addEventListener('click',function(e){
    var a=e.target&&e.target.closest?e.target.closest('#ch-app.ch-static a.card-cta[href]'):null;if(!a)return;
    var card=a.closest('.event-card');function t(s){var el=card?card.querySelector(s):null;return el?el.textContent.trim():'';}
    var name=t('.card-name'),venue=t('.card-venue'),price=t('.card-price'),d=dest(a.href),vd='';
    try{vd=new URL(d).hostname.replace(/^www\./,'');}catch(_){}
    if(typeof gtag==='function')gtag('event','ticket_click',{event_category:'engagement',event_label:name,comedian_name:name,venue_name:venue,price_info:price,outbound_url:d,vendor_domain:vd});
    if(typeof fbq==='function')fbq('trackCustom','TicketClick',{content_name:name,venue_name:venue,price_info:price});
  },true);
})();
</script>
        <?php
    }

    // =========================================================================
    // EMAIL LIST (2.19.0)
    //
    // The site sent people to buy tickets on someone else's site and kept
    // nothing. This collects addresses, PHP only (Hostinger's FTP rejects
    // the JS and CSS files, so everything here ships inline):
    //
    //   - a signup block under every listing and on comedian pages
    //   - a small prompt after a ticket click (the ticket page opens in a new
    //     tab, so the visitor is still here and has just shown intent)
    //   - "email me when {comedian} is back" on comedian pages with no dates
    //   - subscribers stored as private Leads (type "subscriber")
    //   - Leads, Email subscribers in WP admin: every address (these forms
    //     plus the Popup Maker list) ready to copy into a BCC line or import
    //     into Mailchimp, and who asked to hear about which comedian
    //   - GET /click-report, ticket clicks by vendor and show, for the venue
    //     conversations (scripts/venue-report.js)
    //
    // This plugin does NOT send email to the list. The owner mails it by
    // hand for now and will move it to an email service later (decided
    // 2026-12-28). To remove someone, trash their Lead (or delete them in
    // Popup Maker, Subscribers, if they came from the popup).
    //
    // GA4 events: email_signup_prompt, email_signup (params: placement,
    // interest, copy, page_path). Mark email_signup as a key event in GA4.
    // =========================================================================

    const SIGNUP_MIN_TOKEN_AGE = 3;

    /** Anyone who can edit others' posts (Editor and up) may run the list. */
    public function can_manage_list() {
        return current_user_can('edit_others_posts');
    }

    public function register_signup_routes() {
        register_rest_route('comedy-houston/v1', '/subscribe-token', [
            'methods'  => 'GET',
            'callback' => function () {
                return $this->token_response('ch-subscribe');
            },
            'permission_callback' => '__return_true',
        ]);
        register_rest_route('comedy-houston/v1', '/subscribe', [
            'methods'  => 'POST',
            'callback' => [$this, 'handle_subscribe'],
            'permission_callback' => '__return_true',
        ]);
        register_rest_route('comedy-houston/v1', '/subscribers', [
            'methods'  => 'GET',
            'callback' => function () {
                $list = $this->active_subscribers();
                return rest_ensure_response(['count' => count($list), 'subscribers' => array_values($list)]);
            },
            'permission_callback' => [$this, 'can_manage_list'],
        ]);
        register_rest_route('comedy-houston/v1', '/click-report', [
            'methods'  => 'GET',
            'callback' => [$this, 'handle_click_report'],
            'permission_callback' => [$this, 'can_manage_list'],
        ]);
    }

    private function find_subscriber_post($email) {
        $ids = get_posts([
            'post_type'      => 'ch_lead',
            'post_status'    => 'private',
            'posts_per_page' => 1,
            'fields'         => 'ids',
            'no_found_rows'  => true,
            'meta_query'     => [
                ['key' => '_ch_lead_type', 'value' => 'subscriber'],
                ['key' => '_ch_lead_email', 'value' => strtolower($email)],
            ],
        ]);
        return $ids ? (int) $ids[0] : 0;
    }

    public function handle_subscribe($request) {
        // Honeypot: silently accept so bots don't learn they were caught.
        if (trim((string) $request->get_param('website')) !== '') {
            return rest_ensure_response(['ok' => true]);
        }
        if (!$this->verify_inquiry_token($request->get_param('ch_token'), 'ch-subscribe', self::SIGNUP_MIN_TOKEN_AGE)) {
            return new WP_Error('ch_sub_token', 'That took too long. Please reload the page and try again.', ['status' => 403]);
        }
        $ip = isset($_SERVER['REMOTE_ADDR']) ? sanitize_text_field(wp_unslash($_SERVER['REMOTE_ADDR'])) : '';
        $rate_key = 'ch_sub_' . md5($ip);
        $count = (int) get_transient($rate_key);
        if ($count >= 5) {
            return new WP_Error('ch_sub_rate', 'Too many tries. Please try again later.', ['status' => 429]);
        }
        set_transient($rate_key, $count + 1, HOUR_IN_SECONDS);

        $email = strtolower(sanitize_email((string) $request->get_param('email')));
        if (!is_email($email)) {
            return new WP_Error('ch_sub_fields', 'Please enter a valid email address.', ['status' => 400]);
        }
        $placement = mb_substr(sanitize_key((string) $request->get_param('placement')), 0, 40);
        $interest  = mb_substr(sanitize_text_field((string) $request->get_param('interest')), 0, 80);
        $page      = mb_substr(sanitize_text_field((string) $request->get_param('page')), 0, 200);
        $copy      = mb_substr(sanitize_key((string) $request->get_param('copy')), 0, 40);

        $post_id = $this->find_subscriber_post($email);
        $is_new  = !$post_id;
        if ($is_new) {
            $lines = [
                'New email subscriber from comedyhouston.com',
                '',
                'Email:     ' . $email,
                'Placement: ' . ($placement !== '' ? $placement : '-'),
                'Page:      ' . ($page !== '' ? $page : '-'),
                'Wording:   ' . ($copy !== '' ? $copy : '-'),
                'Wants:     ' . ($interest !== '' ? 'alert for ' . $interest : 'the Thursday list'),
                'Consent:   typed their address into the signup form, ' . gmdate('Y-m-d H:i') . ' UTC',
            ];
            $post_id = $this->store_lead('subscriber', 'Subscriber: ' . $email, implode("\n", $lines), [
                'email' => $email, 'placement' => $placement, 'page' => $page, 'copy' => $copy,
            ]);
            if (!$post_id) {
                // The address was NOT saved. Say so: the form shows this
                // message and does not count a signup, so the visitor can
                // try again instead of believing they are on the list. The
                // owner still gets the address, flagged, so it is not lost.
                $lines[0] = 'A signup from comedyhouston.com could NOT be saved to the subscriber list.';
                array_splice($lines, 1, 0, ['The visitor was told it failed and asked to try again. If they do not, add them by hand.']);
                wp_mail($this->inquiry_email(), 'Signup NOT saved: ' . $email, implode("\n", $lines));
                return new WP_Error('ch_sub_store', 'We could not save that just now. Please try again in a minute.', ['status' => 500]);
            }
            // A notification that fails must never fail the signup.
            wp_mail($this->inquiry_email(), 'New subscriber: ' . $email, implode("\n", $lines));
        }
        if ($post_id && $interest !== '') {
            $key = $this->normalize_match_text($interest);
            if ($key !== '' && !in_array($key, (array) get_post_meta($post_id, '_ch_lead_interest'), true)) {
                add_post_meta($post_id, '_ch_lead_interest', $key);
            }
        }
        return rest_ensure_response(['ok' => true, 'new' => $is_new]);
    }

    /**
     * Everyone on the list, keyed by address: our own subscriber Leads plus
     * the Popup Maker list (the homepage popup has been collecting
     * addresses since May 2026).
     */
    private function active_subscribers() {
        global $wpdb;
        $out = [];
        $ids = get_posts([
            'post_type'      => 'ch_lead',
            'post_status'    => 'private',
            'posts_per_page' => 2000,
            'fields'         => 'ids',
            'no_found_rows'  => true,
            'meta_query'     => [['key' => '_ch_lead_type', 'value' => 'subscriber']],
        ]);
        foreach ($ids as $id) {
            $email = strtolower((string) get_post_meta($id, '_ch_lead_email', true));
            if (!is_email($email)) continue;
            $out[$email] = [
                'email'     => $email,
                'source'    => (string) get_post_meta($id, '_ch_lead_placement', true),
                'copy'      => (string) get_post_meta($id, '_ch_lead_copy', true),
                'since'     => get_post_time('Y-m-d', true, $id),
                'interests' => array_values(array_filter((array) get_post_meta($id, '_ch_lead_interest'))),
                'post_id'   => (int) $id,
            ];
        }
        $pum = $wpdb->prefix . 'pum_subscribers';
        if ($wpdb->get_var($wpdb->prepare('SHOW TABLES LIKE %s', $pum)) === $pum) {
            $suppress = $wpdb->suppress_errors(true);
            $rows = $wpdb->get_results("SELECT email, created FROM {$pum} WHERE email <> '' LIMIT 5000");
            $wpdb->suppress_errors($suppress);
            foreach ((array) $rows as $row) {
                $email = strtolower(trim((string) $row->email));
                if (!is_email($email) || isset($out[$email])) continue;
                $out[$email] = [
                    'email'     => $email,
                    'source'    => 'popup',
                    'copy'      => '',
                    'since'     => substr((string) $row->created, 0, 10),
                    'interests' => [],
                    'post_id'   => 0,
                ];
            }
        }
        return $out;
    }

    public function add_subscribers_page() {
        add_submenu_page(
            'edit.php?post_type=ch_lead',
            'Email subscribers',
            'Email subscribers',
            'edit_others_posts',
            'ch-subscribers',
            [$this, 'render_subscribers_page']
        );
    }

    /** Leads, Email subscribers: the whole list, ready to copy. */
    public function render_subscribers_page() {
        if (!$this->can_manage_list()) return;
        $subs   = $this->active_subscribers();
        $emails = array_keys($subs);
        sort($emails);

        // Who asked to hear about which comedian, and whether that comedian
        // has a Houston date on sale right now.
        $asked = [];
        foreach ($subs as $s) {
            foreach ((array) $s['interests'] as $interest) $asked[$interest][] = $s['email'];
        }
        ksort($asked);
        $upcoming = $asked ? $this->upcoming_events() : [];

        echo '<div class="wrap"><h1>Email subscribers (' . count($emails) . ')</h1>';
        echo '<p>Everyone who signed up through the site forms or the homepage popup. This site does not email them. Copy the list below.</p>';

        echo '<h2>For a BCC line</h2>';
        echo '<textarea readonly rows="5" class="large-text code" onclick="this.select()">' . esc_textarea(implode(', ', $emails)) . '</textarea>';
        echo '<h2>One per line (for a Mailchimp or Constant Contact import)</h2>';
        echo '<textarea readonly rows="8" class="large-text code" onclick="this.select()">' . esc_textarea(implode("\n", $emails)) . '</textarea>';

        echo '<h2>Asked to hear about a comedian</h2>';
        if (!$asked) {
            echo '<p>Nobody yet. These come from comedian pages with no Houston dates.</p>';
        } else {
            echo '<table class="widefat striped" style="max-width:900px"><thead><tr><th>Comedian</th><th>Houston dates on sale now</th><th>Who asked</th></tr></thead><tbody>';
            foreach ($asked as $interest => $who) {
                $dates = count($this->events_matching_terms($upcoming, [$interest]));
                echo '<tr><td>' . esc_html(ucwords($interest)) . '</td><td>'
                    . ($dates ? '<strong>Yes, ' . (int) $dates . '</strong>. Tell them.' : 'No')
                    . '</td><td>' . esc_html(implode(', ', $who)) . '</td></tr>';
            }
            echo '</tbody></table>';
        }

        echo '<h2>Everyone</h2>';
        echo '<table class="widefat striped" style="max-width:900px"><thead><tr><th>Email</th><th>Signed up via</th><th>Wording</th><th>Since</th></tr></thead><tbody>';
        foreach ($emails as $email) {
            $s = $subs[$email];
            echo '<tr><td>' . esc_html($email) . '</td><td>' . esc_html($s['source'] !== '' ? $s['source'] : 'site form') . '</td><td>' . esc_html($s['copy'] !== '' ? $s['copy'] : '-') . '</td><td>' . esc_html($s['since']) . '</td></tr>';
        }
        if (!$emails) echo '<tr><td colspan="4">No subscribers yet.</td></tr>';
        echo '</tbody></table>';
        echo '<p>To remove someone: trash their entry under Leads, or delete them under Popup Maker, Subscribers if they signed up via the popup.</p></div>';
    }

    /** Ticket clicks through ?ch_go= for the last N days, by destination URL. */
    public function handle_click_report($request) {
        global $wpdb;
        $days  = max(1, min(365, (int) ($request->get_param('days') ?: 28)));
        $table = $wpdb->prefix . self::CLICKS_TABLE;
        if ($wpdb->get_var($wpdb->prepare('SHOW TABLES LIKE %s', $table)) !== $table) {
            return rest_ensure_response(['days' => $days, 'total' => 0, 'rows' => [], 'note' => 'clicks table missing']);
        }
        $since = gmdate('Y-m-d H:i:s', current_time('timestamp') - $days * DAY_IN_SECONDS);
        $rows = $wpdb->get_results($wpdb->prepare(
            "SELECT original_url AS url, COUNT(*) AS clicks, COUNT(DISTINCT user_ip) AS visitors, MAX(clicked_at) AS last_click
             FROM {$table} WHERE clicked_at >= %s GROUP BY original_url ORDER BY clicks DESC LIMIT 2000",
            $since
        ));
        $total = 0;
        $out = [];
        foreach ((array) $rows as $row) {
            $total += (int) $row->clicks;
            $out[] = [
                'url'        => $row->url,
                'host'       => preg_replace('/^www\./', '', strtolower((string) parse_url($row->url, PHP_URL_HOST))),
                'clicks'     => (int) $row->clicks,
                'visitors'   => (int) $row->visitors,
                'last_click' => $row->last_click,
            ];
        }
        return rest_ensure_response(['days' => $days, 'since' => $since, 'total' => $total, 'rows' => $out]);
    }

    /**
     * The signup block. $interest is a comedian name on a comedian page
     * with no dates ("email me when she is back"); empty everywhere else.
     */
    private function render_signup_block($placement, $interest = '', $variant = 'list') {
        $this->needs_signup_ui = true;
        // $copy names the wording. It is saved with each signup (and sent to
        // GA4 as "copy"), so give it a NEW name whenever the words below
        // change; that is how one headline is compared with the next.
        if ($interest !== '') {
            $copy   = 'comedian-alert';
            $kicker = 'No Houston dates yet';
            $head   = 'Want to know when ' . esc_html($interest) . ' is back?';
            $body   = 'We will email you when a Houston date goes on sale. You also get our Thursday list of the 5 shows worth leaving the house for.';
            $button = 'Tell me';
        } elseif ($variant === 'venue') {
            $copy   = 'free-tickets-venue';
            $kicker = 'Free seats, last minute';
            // Same care as below: free tickets arrive only when a club hands
            // some over; the Thursday 5 is what always arrives.
            $head   = 'Want free last-minute tickets to Houston\'s major comedy venues?';
            $body   = 'When a club has seats to fill, it calls us. You would be surprised who has room, and what is free. It goes out Thursday with the week\'s 5 best shows.';
            $button = 'Put me on the list';
        } elseif ($variant === 'after_click') {
            $copy   = 'free-tickets';
            $kicker = 'Your tickets opened in a new tab';
            // Free tickets are promised only for weeks a club hands us some
            // ("When they hand us..."); the weekly 5 is what always arrives.
            $head   = 'Want free tickets to last-minute comedy shows?';
            $body   = 'Clubs would rather fill a seat than leave it empty. When they hand us free tickets, they go out in our Thursday email with the week\'s 5 best shows.';
            $button = 'Put me on the list';
        } else {
            $copy   = 'best-5';
            $kicker = 'Houston comedy, sorted';
            $head   = 'Dozens of shows this week. Which ones are good?';
            $body   = 'Every Thursday we email you the 5 worth leaving the house for.';
            $button = 'Send me the 5';
        }
        $privacy = function_exists('get_privacy_policy_url') ? get_privacy_policy_url() : '';
        $id = 'ch-su-' . wp_unique_id();
        return '<div class="ch-signup' . ($variant === 'venue' ? ' is-compact' : '') . '" data-placement="' . esc_attr($placement) . '" data-interest="' . esc_attr($interest) . '" data-copy="' . esc_attr($copy) . '">'
            . '<p class="ch-signup-k">' . esc_html($kicker) . '</p>'
            . '<p class="ch-signup-h">' . $head . '</p>'
            . '<p class="ch-signup-p">' . esc_html($body) . '</p>'
            . '<form class="ch-signup-form" novalidate>'
            . '<label class="ch-signup-sr" for="' . esc_attr($id) . '">Email address</label>'
            . '<input id="' . esc_attr($id) . '" type="email" name="email" required autocomplete="email" inputmode="email" placeholder="Your email">'
            . '<input type="text" name="website" class="ch-signup-hp" tabindex="-1" autocomplete="off" aria-hidden="true">'
            . '<button type="submit">' . esc_html($button) . '</button>'
            . '</form>'
            . '<p class="ch-signup-msg" role="status" aria-live="polite"></p>'
            . '<p class="ch-signup-s">Free. One email a week. Unsubscribe anytime.'
            . ($privacy ? ' <a href="' . esc_url($privacy) . '">Privacy</a>' : '') . '</p>'
            . '</div>';
    }

    /**
     * The block the listing and comedian shortcodes add on their own: at
     * most one per page, and never on a page that carries the corporate
     * booking form (that page has one job). Filter
     * comedy_houston_auto_signup to switch it off anywhere else.
     */
    private function auto_signup_block($placement, $interest = '', $variant = 'list') {
        if ($this->auto_signup_done) return '';
        $post = get_post();
        if ($post && has_shortcode((string) $post->post_content, 'comedy_houston_inquiry')) return '';
        if (!apply_filters('comedy_houston_auto_signup', true, $placement, $post)) return '';
        $this->auto_signup_done = true;
        return $this->render_signup_block($placement, $interest, $variant);
    }

    /** [comedy_houston_signup] for placing the block by hand on any page. */
    public function render_signup_shortcode($atts) {
        $atts = shortcode_atts(['placement' => 'shortcode'], $atts, 'comedy_houston_signup');
        return $this->render_signup_block(sanitize_key($atts['placement']));
    }

    /** Footer: styles, the after-click prompt and the submit handler. */
    public function emit_signup_ui() {
        if (!$this->needs_signup_ui || is_admin()) return;
        $api = esc_url_raw(rest_url('comedy-houston/v1/'));
        ?>
<style>
.ch-signup{box-sizing:border-box;max-width:560px;margin:2rem auto;padding:22px 22px 16px;background:#fff;color:#1a1a2e;border:1px solid #dcdce4;border-radius:14px;text-align:center;font-family:inherit}
.ch-signup *{box-sizing:border-box}
.ch-signup p{margin:0}
.ch-signup .ch-signup-k{color:#b01a3a;font-weight:800;font-size:13px;letter-spacing:.06em;text-transform:uppercase;margin:0 0 8px;line-height:1.3}
.ch-signup .ch-signup-h{font-size:23px;line-height:1.2;font-weight:800;margin:0 0 8px;color:#1a1a2e}
.ch-signup .ch-signup-p{font-size:16px;line-height:1.45;margin:0 0 14px;color:#3a3a4a}
.ch-signup-form{display:flex;gap:8px;flex-wrap:wrap}
.ch-signup-form input[type=email]{flex:1 1 220px;min-width:0;font-size:16px;line-height:1.2;padding:13px 14px;border:2px solid #8d8d9c;border-radius:9px;background:#fff;color:#1a1a2e}
.ch-signup-form input[type=email]:focus-visible,.ch-signup-form button:focus-visible,.ch-signup-x:focus-visible{outline:3px solid #1a1a2e;outline-offset:2px}
.ch-signup-form button{flex:0 0 auto;font-size:16px;font-weight:800;padding:13px 18px;min-height:48px;border:0;border-radius:9px;background:#b01a3a;color:#fff;cursor:pointer}
.ch-signup-form button[disabled]{opacity:.6;cursor:default}
.ch-signup .ch-signup-s{font-size:13px;line-height:1.4;color:#5c5c6b;margin:10px 0 0}
.ch-signup .ch-signup-s a{color:#5c5c6b;text-decoration:underline}
.ch-signup .ch-signup-msg{font-size:15px;line-height:1.4;font-weight:700;margin:10px 0 0;min-height:0}
.ch-signup .ch-signup-msg.is-error{color:#a3122f}
.ch-signup.is-done .ch-signup-form,.ch-signup.is-done .ch-signup-s,.ch-signup.is-done .ch-signup-p{display:none}
.ch-signup-hp,.ch-signup-sr{position:absolute!important;left:-9999px!important;width:1px;height:1px;overflow:hidden}
#ch-signup-sheet{position:fixed;left:0;right:0;bottom:0;z-index:99990;padding:0 12px calc(12px + env(safe-area-inset-bottom));pointer-events:none;transform:translateY(110%);transition:transform .28s ease}
#ch-signup-sheet.is-open{transform:none}
#ch-signup-sheet .ch-signup{position:relative;margin:0 auto;max-width:460px;pointer-events:auto;box-shadow:0 10px 40px rgba(0,0,0,.35);padding-top:26px}
.ch-signup-x{position:absolute;top:4px;right:4px;width:44px;height:44px;border:0;background:transparent;color:#3a3a4a;font-size:24px;line-height:1;cursor:pointer;border-radius:8px}
.ch-signup.is-compact{margin:0 auto 1.5rem;padding:16px 18px 12px}
.ch-signup.is-compact .ch-signup-k{margin:0 0 6px}
.ch-signup.is-compact .ch-signup-h{font-size:20px;margin:0 0 6px}
.ch-signup.is-compact .ch-signup-p{font-size:15px;margin:0 0 12px}
@media(max-width:480px){.ch-signup .ch-signup-h{font-size:20px}.ch-signup.is-compact .ch-signup-h{font-size:18px}.ch-signup-form button{flex:1 1 100%}}
@media(prefers-reduced-motion:reduce){#ch-signup-sheet{transition:none}}
/* Inside the listing, "#ch-app *" zeroes margin and padding: put them back. */
#chMain .ch-signup{margin:2rem auto 2.5rem;padding:22px 22px 16px}
#chMain .ch-signup .ch-signup-k,#chMain .ch-signup .ch-signup-h{margin:0 0 8px}
#chMain .ch-signup .ch-signup-p{margin:0 0 14px}
#chMain .ch-signup .ch-signup-s,#chMain .ch-signup .ch-signup-msg{margin:10px 0 0}
#chMain .ch-signup input[type=email]{padding:13px 14px}
#chMain .ch-signup button{padding:13px 18px}
</style>
<template id="ch-signup-sheet-tpl"><?php echo $this->render_signup_block('after_ticket_click', '', 'after_click'); ?></template>
<script>
(function(){
  var API=<?php echo wp_json_encode($api); ?>,KEY='ch_signup',MIN_AGE=<?php echo (int) self::SIGNUP_MIN_TOKEN_AGE; ?>*1000+500,SNOOZE=14*864e5;
  var token=null,tokenAt=0,tokenReq=null;
  function getToken(){
    if(token&&Date.now()-tokenAt<5*36e5)return Promise.resolve(token);
    if(tokenReq)return tokenReq;
    tokenReq=fetch(API+'subscribe-token?nc=1&t='+Date.now(),{credentials:'omit',cache:'no-store'}).then(function(r){return r.json();}).then(function(d){token=d.token;tokenAt=Date.now();tokenReq=null;return token;},function(){tokenReq=null;return null;});
    return tokenReq;
  }
  function warm(){getToken();}
  ['pointerdown','keydown','touchstart'].forEach(function(n){document.addEventListener(n,warm,{once:true,passive:true,capture:true});});
  function state(){try{return JSON.parse(localStorage.getItem(KEY)||'{}')||{};}catch(e){return {};}}
  function save(o){try{localStorage.setItem(KEY,JSON.stringify(o));}catch(e){}}
  // 2.20.3: Popup Maker popup 555 makes the same offer on a timer. It looks
  // for its cookie at the moment it would open, so leaving that cookie here
  // stops it asking someone who has just seen, or taken, this offer.
  function quietPopup(days){document.cookie='pum-555=true;path=/;max-age='+days*86400+';SameSite=Lax';}
  // And the other way round: signed up in popup 555, no ticket-click prompt.
  document.addEventListener('DOMContentLoaded',function(){
    if(window.PUM&&PUM.hooks&&PUM.hooks.addAction)PUM.hooks.addAction('pum.integration.form.success',function(f,a){
      if(!a||a.formProvider!=='pumsubform')return;
      var st=state();st.done=1;save(st);quietPopup(365);
    });
  });
  function track(name,box){
    var p={placement:box.getAttribute('data-placement')||'',interest:box.getAttribute('data-interest')||'',copy:box.getAttribute('data-copy')||'',page_path:location.pathname};
    if(typeof gtag==='function')gtag('event',name,p);
    if(name==='email_signup'&&typeof fbq==='function')fbq('trackCustom','EmailSignup',{placement:p.placement});
  }
  function closeSheet(snooze){
    var s=document.getElementById('ch-signup-sheet');if(!s)return;
    s.classList.remove('is-open');
    if(snooze){var st=state();st.snooze=Date.now();save(st);}
    setTimeout(function(){if(s.parentNode)s.parentNode.removeChild(s);},350);
  }
  function openSheet(){
    var tpl=document.getElementById('ch-signup-sheet-tpl');
    if(!tpl||!tpl.content||document.getElementById('ch-signup-sheet'))return;
    var s=document.createElement('div');s.id='ch-signup-sheet';s.setAttribute('role','region');s.setAttribute('aria-label','Email signup');
    s.appendChild(tpl.content.cloneNode(true));
    var box=s.querySelector('.ch-signup');if(!box)return;
    var input=box.querySelector('input[type=email]'),label=box.querySelector('label');
    if(input){input.id='ch-su-sheet';if(label)label.setAttribute('for','ch-su-sheet');}
    var x=document.createElement('button');x.type='button';x.className='ch-signup-x';x.setAttribute('aria-label','Close');x.textContent='\u00d7';
    x.addEventListener('click',function(){closeSheet(true);});
    box.insertBefore(x,box.firstChild);
    document.body.appendChild(s);
    requestAnimationFrame(function(){requestAnimationFrame(function(){s.classList.add('is-open');});});
    quietPopup(14);
    track('email_signup_prompt',box);
  }
  document.addEventListener('keydown',function(e){if(e.key==='Escape'&&document.getElementById('ch-signup-sheet'))closeSheet(true);});
  document.addEventListener('click',function(e){
    var a=e.target&&e.target.closest?e.target.closest('#ch-app a.card-cta[href]'):null;if(!a)return;
    var st=state();if(st.done||(st.snooze&&Date.now()-st.snooze<SNOOZE))return;
    warm();setTimeout(openSheet,800);
  },true);
  // 2.20.2: the listing's signup block sits right after the first day's
  // shows instead of under all of them. comedy-houston.js rebuilds #chMain on
  // every filter or sort, so the same node goes back in after each rebuild
  // (a half-typed address survives). No shows left: back below the listing.
  (function(){
    var app=document.getElementById('ch-app'),main=document.getElementById('chMain');
    var box=document.querySelector('.ch-signup[data-placement="listing"],.ch-signup[data-placement="month_page"]');
    if(!app||!main||!box)return;
    function place(){
      var day=main.querySelector('.date-group');
      if(day){if(day.nextElementSibling!==box)day.parentNode.insertBefore(box,day.nextSibling);}
      else if(app.nextElementSibling!==box)app.parentNode.insertBefore(box,app.nextSibling);
    }
    place();
    if(window.MutationObserver)new MutationObserver(place).observe(main,{childList:true});
  })();
  function show(box,text,isError){var m=box.querySelector('.ch-signup-msg');if(!m)return;m.textContent=text;m.className='ch-signup-msg'+(isError?' is-error':'');}
  document.addEventListener('submit',function(e){
    var form=e.target&&e.target.closest?e.target.closest('.ch-signup-form'):null;if(!form)return;
    e.preventDefault();
    var box=form.closest('.ch-signup'),input=form.querySelector('input[type=email]'),btn=form.querySelector('button[type=submit]');
    var email=(input.value||'').trim();
    if(!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)){show(box,'That email address does not look right. Check it and try again.',true);input.focus();return;}
    btn.disabled=true;show(box,'Sending\u2026',false);
    getToken().then(function(t){
      if(!t)throw new Error('token');
      var wait=Math.max(0,MIN_AGE-(Date.now()-tokenAt));
      return new Promise(function(res){setTimeout(function(){res(t);},wait);});
    }).then(function(t){
      return fetch(API+'subscribe',{method:'POST',credentials:'omit',headers:{'Content-Type':'application/json'},body:JSON.stringify({
        email:email,website:form.querySelector('[name=website]').value,ch_token:t,
        placement:box.getAttribute('data-placement')||'',interest:box.getAttribute('data-interest')||'',copy:box.getAttribute('data-copy')||'',page:location.pathname})});
    }).then(function(r){return r.json().then(function(d){return {ok:r.ok,d:d};});}).then(function(res){
      if(!res.ok)throw new Error(res.d&&res.d.message||'');
      box.classList.add('is-done');
      show(box,box.getAttribute('data-interest')?'Got it. We will email you when a date goes on sale.':'You are in. First email lands Thursday.',false);
      var st=state();st.done=1;save(st);quietPopup(365);
      track('email_signup',box);
      if(box.closest('#ch-signup-sheet'))setTimeout(function(){closeSheet(false);},3500);
    }).catch(function(err){
      btn.disabled=false;token=null;
      show(box,(err&&err.message&&err.message!=='token'?err.message:'That did not go through. Please try again.'),true);
    });
  });
})();
</script>
        <?php
    }

    /**
     * 2.19.3: route Riot and Don't Tell ticket links through the click log.
     *
     * comedy-houston.js rebuilds every card in the browser with its own
     * host allowlist, and the copy on the server predates those hosts (the
     * file is too big for Hostinger's FTP, so it only changes by hand in
     * hPanel). Result: the server-rendered link was tracked, then the
     * script swapped in a direct link and 41% of ticket links went
     * unlogged. This rewrites such a link to the tracked form the moment
     * someone presses, taps, focuses or right-clicks it. Harmless once the
     * script is updated: links that already carry ch_go are left alone.
     */
    public function emit_ticket_link_patch() {
        if (!$this->needs_link_patch || is_admin()) return;
        $base = home_url('/') . '?' . self::REDIRECT_VAR . '=';
        ?>
<script>
(function(){
  var H=/(^|\.)(theriothtx\.com|riotconroe\.com|donttellcomedy\.com)$/i,B=<?php echo wp_json_encode($base); ?>;
  function fix(e){
    var a=e.target&&e.target.closest?e.target.closest('#ch-app a[href]'):null;if(!a)return;
    try{
      var u=new URL(a.href);
      if((u.protocol!=='https:'&&u.protocol!=='http:')||!H.test(u.hostname))return;
      a.href=B+btoa(u.href).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
    }catch(_){}
  }
  ['pointerdown','mousedown','touchstart','focusin','click','auxclick','contextmenu'].forEach(function(t){document.addEventListener(t,fix,true);});
})();
</script>
        <?php
    }

    // =========================================================================
    // CLICK REDIRECT & TRACKING
    // =========================================================================

    public function register_redirect_endpoint() {
        // No rewrite rules needed — we use a query param ?ch_go=BASE64
    }

    /**
     * Cache-Control for event-listing pages, expiring at the next midnight
     * in America/Chicago. Applies to any singular page/post whose content
     * contains the [comedy_houston] shortcode. NOTE: host/plugin full-page
     * caches that ignore Cache-Control must exclude /tonight/ and
     * /this-weekend/ manually — see the README.
     */
    public function send_cache_headers() {
        if (headers_sent() || is_admin() || !is_singular()) {
            return;
        }
        $post = get_queried_object();
        if (!$post || empty($post->post_content) || !$this->has_listing_shortcode($post->post_content)) {
            return;
        }
        try {
            $tz = new DateTimeZone('America/Chicago');
            $now = new DateTime('now', $tz);
            $midnight = new DateTime('tomorrow midnight', $tz);
        } catch (Exception $e) {
            return;
        }
        // Expire at the next Central midnight (the "Tonight"/"Tomorrow"
        // labels roll over then), capped at 6 hours as a staleness safety
        // net: the data import lands twice daily, so even if the purge
        // webhook and cron both fail, no cache may outlive the next import
        // by more than a few hours.
        $max_age = max(60, $midnight->getTimestamp() - $now->getTimestamp());
        $max_age = min($max_age, 6 * HOUR_IN_SECONDS);
        header('Cache-Control: public, max-age=' . $max_age . ', s-maxage=' . $max_age);
    }

    /**
     * 301 the retired dated weekly roundup posts to the evergreen
     * /this-week/ page. The weekly generator no longer creates dated posts
     * (each one duplicated /this-week/ for its seven days of relevance, then
     * became permanent thin-content cannibalizing the evergreen URL); this
     * consolidates the existing archive's signals without touching WP admin.
     * The old posts can be deleted at leisure — the redirect fires before
     * WordPress resolves the request either way.
     */
    public function redirect_dated_weekly_posts() {
        if (is_admin() || empty($_SERVER['REQUEST_URI'])) {
            return;
        }
        $path = wp_parse_url(wp_unslash($_SERVER['REQUEST_URI']), PHP_URL_PATH);
        if (!$path) {
            return;
        }

        if (preg_match('#^/houston-comedy-shows-this-week-\d{4}-\d{2}-\d{2}/?$#', $path)) {
            wp_safe_redirect(home_url('/this-week/'), 301);
            exit;
        }

        // Dated month pages (/comedy-shows-houston-november-2026/) exist
        // only while the month is in the future. Once it is the current
        // month, or past, the URL hands its signals to the evergreen
        // current-month post. The rule fires even if the sync has not
        // trashed the page yet, so there is never a window with two live
        // URLs for one month. See scripts/sync-month-pages.js.
        if (preg_match('#^/comedy-shows-houston-([a-z]+)-(\d{4})/?$#i', $path, $m)) {
            $month_num = $this->month_number(strtolower($m[1]));
            if ($month_num > 0) {
                $ym = $m[2] . '-' . str_pad((string) $month_num, 2, '0', STR_PAD_LEFT);
                if ($ym <= $this->houston_date('Y-m')) {
                    wp_safe_redirect(home_url('/' . self::EVERGREEN_MONTH_SLUG . '/'), 301);
                    exit;
                }
            }
        }

        // Legacy spotlight slugs are handled earlier, on `wp` — see
        // redirect_legacy_spotlight(). Called again here as a backstop for
        // a host that short-circuits the `wp` action.
        $this->redirect_legacy_spotlight();

        // Legacy open-mic URLs → the canonical /open-mic-comedy-houston/
        // page. Three open-mic URLs were briefly live simultaneously (the
        // original /open-mics/ landing page, the old blog post, and the new
        // canonical page), splitting internal links and rankings three ways.
        // The redirect wins even while the old page/post still exist in WP —
        // they can be trashed at leisure.
        $legacy = [
            '/open-mics'                   => '/open-mic-comedy-houston/',
            '/every-open-mic-night-houston' => '/open-mic-comedy-houston/',
            // Straight duplicate of /this-weekend/: same 31-event ItemList,
            // both self-canonical, both indexable. Two URLs don't stack the
            // keyword — Google picks one per site and flips between them,
            // splitting whatever links either earns. /this-weekend/ wins on
            // internal links (it's in the nav; nothing links to this post,
            // not even the post itself) and now carries the dated title that
            // was this URL's only real advantage.
            '/houston-comedy-shows-this-weekend' => '/this-weekend/',
        ];
        $trimmed = rtrim($path, '/');
        if (isset($legacy[$trimmed])) {
            wp_safe_redirect(home_url($legacy[$trimmed]), 301);
            exit;
        }
    }

    /**
     * Retired per-show spotlight posts (/{name}-{venue}-YYYY-MM-DD/) → the
     * comedian's evergreen page. Only consulted on a 404 (or an orphaned
     * attachment page) with a dated slug, so the comedians index is never
     * fetched for an ordinary page view.
     */
    public function redirect_legacy_spotlight() {
        // is_attachment() too: the hero image uploaded for the old spotlight
        // post shares its slug, and once the post is force-deleted WP serves
        // that orphaned attachment page at the old URL instead of a 404 (Rank
        // Math then 301s it to the homepage, on `wp` priority 10). The reaper
        // deletes those attachments, but the redirect must not depend on it.
        if (is_admin() || !(is_404() || is_attachment()) || empty($_SERVER['REQUEST_URI'])) {
            return;
        }
        $path = wp_parse_url(wp_unslash($_SERVER['REQUEST_URI']), PHP_URL_PATH);
        if (!$path || !preg_match('#^/([a-z0-9-]+-\d{4}-\d{2}-\d{2})/?$#', $path, $m)) {
            return;
        }
        $target = $this->legacy_spotlight_target($m[1]);
        if ($target) {
            wp_safe_redirect($target, 301);
            exit;
        }
    }

    public function handle_redirect() {
        if (empty($_GET[self::REDIRECT_VAR])) {
            return;
        }

        // Every ?ch_go= URL is a tracking redirect — it must never be indexed
        // (each base64 payload is a unique URL). This header is the only
        // thing keeping them out: do not add a robots.txt disallow for them,
        // because a blocked URL is never fetched and the noindex never seen.
        if (!headers_sent()) {
            header('X-Robots-Tag: noindex, nofollow', true);
        }

        $payload = sanitize_text_field(wp_unslash($_GET[self::REDIRECT_VAR]));
        // Tolerant decode. Links are generated URL-safe (- and _ instead of
        // + and /), but older cached pages still carry standard base64 where
        // a literal "+" arrives here as a space after query-string parsing —
        // that single character used to fail the strict decode and bounce
        // the visitor back to the homepage instead of the ticket page.
        $payload = str_replace(' ', '+', $payload);
        $payload = strtr($payload, '-_', '+/');
        $pad = strlen($payload) % 4;
        if ($pad) {
            $payload .= str_repeat('=', 4 - $pad);
        }
        $decoded = base64_decode($payload, true);

        if ($decoded === false || !filter_var($decoded, FILTER_VALIDATE_URL)) {
            wp_safe_redirect(home_url('/'));
            exit;
        }

        // Scheme allowlist: only http/https. FILTER_VALIDATE_URL alone accepts
        // javascript:, data:, file:, etc. — any of which would turn this
        // endpoint into an open redirect / XSS vector.
        if (!preg_match('~^https?://~i', $decoded)) {
            wp_safe_redirect(home_url('/'));
            exit;
        }

        // Host allowlist: only redirect to known ticket vendors. Anything
        // else could be abused to launder phishing links through our
        // domain's reputation.
        if (!$this->is_allowed_ticket_url($decoded)) {
            wp_safe_redirect(home_url('/'));
            exit;
        }

        $target_url = $decoded;
        $opts = $this->get_options();

        // Append affiliate parameters based on source domain
        if (!empty($opts['tm_affiliate']) && strpos($target_url, 'ticketmaster.com') !== false) {
            $target_url = add_query_arg('at_aid', $opts['tm_affiliate'], $target_url);
        }
        if (!empty($opts['eb_affiliate']) && strpos($target_url, 'eventbrite.com') !== false) {
            $target_url = add_query_arg('aff', $opts['eb_affiliate'], $target_url);
        }

        // Log the click. Rate-limited per client: this is an unauthenticated
        // endpoint doing a DB INSERT per hit, so an abuser could flood the
        // clicks table. Past the cap the redirect still works — we just stop
        // recording.
        if ($opts['track_clicks'] && !$this->click_rate_limited()) {
            $this->log_click($decoded, $target_url);
        }

        // Redirect — use wp_redirect since it's an external URL
        wp_redirect(esc_url_raw($target_url), 302);
        exit;
    }

    /**
     * Ticket vendors the ?ch_go= redirect will forward to. Subdomain-safe
     * match (ends-with check after a literal dot so "notticketmaster.com"
     * does not pass). Keep in sync with ALLOWED_TICKET_HOSTS in
     * comedy-houston.js — any vendor missing from this list gets a direct
     * link at render time instead of a tracked redirect, so clicks never
     * dead-end on the homepage.
     */
    private function is_allowed_ticket_url($url) {
        if (!preg_match('~^https?://~i', $url)) {
            return false;
        }
        $host = strtolower((string) parse_url($url, PHP_URL_HOST));
        $allowed_hosts = [
            'ticketmaster.com',
            'ticketmaster.ca',
            'livenation.com',
            'eventbrite.com',
            'eventbrite.ca',
            'ticketweb.com',
            'universe.com',
            // 2.19.0: the venues' own checkout sites. These were 41% of all
            // ticket links and bypassed the click log entirely, which left
            // The Riot (the top click destination) out of every report.
            'theriothtx.com',
            'riotconroe.com',
            'donttellcomedy.com',
        ];
        foreach ($allowed_hosts as $allowed) {
            if ($host === $allowed) {
                return true;
            }
            $suffix = '.' . $allowed;
            if (strlen($host) > strlen($suffix) && substr($host, -strlen($suffix)) === $suffix) {
                return true;
            }
        }
        return false;
    }

    /**
     * True when this client (hashed IP) has already logged 30 clicks inside
     * the current 60-second window. A real visitor clicks a handful of
     * ticket links per session; 30/min is only reachable by a script.
     */
    private function click_rate_limited() {
        $key = 'ch_clkrl_' . substr($this->get_hashed_ip(), 0, 24);
        $count = (int) get_transient($key);
        if ($count >= 30) {
            return true;
        }
        set_transient($key, $count + 1, MINUTE_IN_SECONDS);
        return false;
    }

    private function log_click($original_url, $final_url) {
        global $wpdb;
        $table = $wpdb->prefix . self::CLICKS_TABLE;

        // Only log if table exists
        if ($wpdb->get_var($wpdb->prepare("SHOW TABLES LIKE %s", $table)) !== $table) {
            return;
        }

        $wpdb->insert($table, [
            'clicked_at'   => current_time('mysql'),
            'original_url' => $original_url,
            'final_url'    => $final_url,
            'user_ip'      => $this->get_hashed_ip(),
            'user_agent'   => isset($_SERVER['HTTP_USER_AGENT']) ? sanitize_text_field(wp_unslash($_SERVER['HTTP_USER_AGENT'])) : '',
            'referer'      => isset($_SERVER['HTTP_REFERER']) ? esc_url_raw(wp_unslash($_SERVER['HTTP_REFERER'])) : '',
        ], ['%s', '%s', '%s', '%s', '%s', '%s']);
    }

    private function get_hashed_ip() {
        $ip = '';
        if (!empty($_SERVER['HTTP_X_FORWARDED_FOR'])) {
            $ip = sanitize_text_field(wp_unslash($_SERVER['HTTP_X_FORWARDED_FOR']));
            $ip = explode(',', $ip)[0];
        } elseif (!empty($_SERVER['REMOTE_ADDR'])) {
            $ip = sanitize_text_field(wp_unslash($_SERVER['REMOTE_ADDR']));
        }
        // Hash the IP for privacy
        return wp_hash(trim($ip));
    }

    // =========================================================================
    // COMEDIAN POST SCHEMA (REST field + wp_head emitter)
    // =========================================================================

    /**
     * Register a writable REST field `ch_schema_graph` on posts. The per-comedian
     * blog generator POSTs the schema.org @graph as a JSON-encoded string on
     * this field when it creates/updates a comedy-shows post; we store it in
     * post meta and emit it from wp_head on the front-end.
     *
     * Why this exists: the prior architecture prepended a <script type="application/ld+json">
     * tag to post_content. That tag was silently stripped by wp_kses_post() on
     * the WordPress REST write path unless the API user held the unfiltered_html
     * capability (Administrator on single-site WP). Routing schema through
     * post meta removes the capability dependency entirely — any role that
     * can create/edit the post can set the field, and the raw <script> tag
     * never touches post_content so it can't be stripped or corrupted by
     * later Gutenberg saves.
     *
     * WP core already enforces edit_post at the post level for REST writes,
     * so we don't need a separate permission_callback here — if the caller
     * can PATCH/POST the post, they can set this field.
     */
    public function register_comedian_schema_field() {
        // Registered for posts (comedian/roundup schema) AND pages (venue
        // pages carry LocalBusiness schema through the same field).
        register_rest_field(['post', 'page'], 'ch_schema_graph', [
            'schema' => [
                'description' => 'Schema.org @graph JSON for this comedian post (JSON-encoded string).',
                'type'        => 'string',
                'context'     => ['view', 'edit'],
            ],
            'get_callback' => function ($post_arr) {
                $val = get_post_meta($post_arr['id'], '_ch_schema_graph', true);
                return is_string($val) ? $val : '';
            },
            'update_callback' => function ($value, $post) {
                if (!is_string($value)) {
                    return new WP_Error(
                        'ch_schema_invalid_type',
                        'ch_schema_graph must be a JSON-encoded string.',
                        ['status' => 400]
                    );
                }
                // Hard cap at 64KB. A realistic ComedyEvent @graph is ~2KB;
                // 64KB is ~30× headroom and prevents a runaway writer from
                // ballooning post_meta.
                if (strlen($value) > 65536) {
                    return new WP_Error(
                        'ch_schema_too_large',
                        'ch_schema_graph exceeds the 64KB limit.',
                        ['status' => 400]
                    );
                }
                // Validate it actually parses as JSON — refuse to save
                // garbage that would produce broken JSON-LD in <head>.
                $decoded = json_decode($value, true);
                if ($decoded === null && json_last_error() !== JSON_ERROR_NONE) {
                    return new WP_Error(
                        'ch_schema_invalid_json',
                        'ch_schema_graph is not valid JSON: ' . json_last_error_msg(),
                        ['status' => 400]
                    );
                }
                update_post_meta($post->ID, '_ch_schema_graph', $value);
                return true;
            },
        ]);
    }

    /**
     * Emit the stored schema.org @graph for comedian posts on the front-end.
     * Fires on wp_head for singular `post` views in the comedy-shows category
     * and echoes a <script type="application/ld+json"> block using the JSON
     * stashed in post meta by the REST update_callback above.
     *
     * Posts without the meta set (legacy posts predating this refactor, or
     * non-comedy-shows posts that happen to be in the loop) produce zero
     * output — the emitter stays silent rather than emitting an empty tag.
     * During the belt-and-suspenders transition, those legacy posts still
     * carry schema via the in-body prepend from the generator, so coverage
     * never drops below the current baseline.
     */
    // -------------------------------------------------------------------------
    // PAST-EVENT HANDLING
    // -------------------------------------------------------------------------

    /**
     * schema.org node types this plugin treats as events.
     */
    private static $event_types = ['Event', 'ComedyEvent', 'TheaterEvent'];

    private function is_event_node($node) {
        if (!is_array($node) || empty($node['@type'])) return false;
        $types = (array) $node['@type'];
        foreach ($types as $t) {
            if (in_array($t, self::$event_types, true)) return true;
        }
        return false;
    }

    /** Unix time of a node's start, or null when unparseable. */
    private function event_start_ts($node) {
        if (!is_array($node) || empty($node['startDate'])) return null;
        $ts = strtotime((string) $node['startDate']);
        return $ts === false ? null : $ts;
    }

    /**
     * Has the show begun? Governs `offers`: once doors are open, tickets are
     * not "InStock", and an Offer with availability InStock on a past
     * startDate is the exact condition Google Search Console reports as an
     * error. Left unfixed it doesn't just flag the one URL — repeated
     * invalid event markup is how a domain's event data stops being trusted.
     */
    private function event_has_started($node) {
        $ts = $this->event_start_ts($node);
        return $ts !== null && $ts < time();
    }

    /**
     * Has the show finished? A separate, later threshold from
     * event_has_started() on purpose: at 8:05pm on the night, tickets are
     * genuinely gone but "This show has already happened" would be a lie to
     * a reader standing outside the venue. Offers go at the start; the
     * banner waits for the end.
     */
    private function event_has_finished($node) {
        $start = $this->event_start_ts($node);
        if ($start === null) return false;
        $end = !empty($node['endDate']) ? strtotime((string) $node['endDate']) : false;
        if ($end === false) {
            $end = $start + (3 * HOUR_IN_SECONDS);
        }
        return $end < time();
    }

    /**
     * Remove `offers` from every event node whose start time has passed.
     *
     * This runs at render time rather than in generate-comedian-post.js
     * deliberately. The generator writes the graph once, at publish, when
     * the offers are accurate — a fix there would only protect posts made
     * from that day forward and would leave every already-published post
     * emitting InStock forever, needing a backfill over the whole archive.
     * Guarding on output fixes the entire back catalogue at once and keeps
     * working as each future show ages out, with no scheduled job to fail.
     *
     * `eventStatus` is deliberately left as EventScheduled: the show was
     * scheduled and it happened. EventCancelled/EventPostponed would be a
     * factual claim about a show that went ahead.
     */
    private function strip_past_event_offers($graph) {
        if (!is_array($graph)) return $graph;

        if (isset($graph['@graph']) && is_array($graph['@graph'])) {
            foreach ($graph['@graph'] as $i => $node) {
                if ($this->is_event_node($node) && $this->event_has_started($node)) {
                    unset($graph['@graph'][$i]['offers']);
                }
            }
            // Re-index: json_encode turns an array with gaps into an object,
            // which would silently change @graph from a list to a map.
            $graph['@graph'] = array_values($graph['@graph']);
            return $graph;
        }

        if ($this->is_event_node($graph) && $this->event_has_started($graph)) {
            unset($graph['offers']);
        }
        return $graph;
    }

    /**
     * The event node of the currently queried post, if it has one.
     */
    private function post_event_node($post_id) {
        $json = get_post_meta($post_id, '_ch_schema_graph', true);
        if (!is_string($json) || $json === '') return null;
        $decoded = json_decode($json, true);
        if (!is_array($decoded)) return null;
        $nodes = isset($decoded['@graph']) && is_array($decoded['@graph'])
            ? $decoded['@graph']
            : [$decoded];
        foreach ($nodes as $node) {
            if ($this->is_event_node($node)) return $node;
        }
        return null;
    }

    /**
     * Prepend a "this show has passed" banner to a dated event post whose
     * show is over.
     *
     * Without it these posts stay in the present tense — "This August, he
     * brings his sharp, observational humor to the Houston Improv" — for a
     * show that happened last week, which reads as an abandoned site to a
     * visitor and to a quality rater. The banner also turns each dead end
     * into a link to /tonight/, which is the page we actually want ranking.
     */
    public function prepend_past_event_notice($content) {
        if (is_admin() || !is_singular('post') || !in_the_loop() || !is_main_query()) {
            return $content;
        }
        $post_id = get_the_ID();
        if (!$post_id) return $content;

        $node = $this->post_event_node($post_id);
        if (!$node || !$this->event_has_finished($node)) {
            return $content;
        }

        $start = $this->event_start_ts($node);
        $when  = $start ? $this->houston_date_from_ts('l, F j, Y', $start) : '';

        // Inline styles rather than a class: the plugin stylesheet is only
        // enqueued on pages carrying the shortcode, and these posts don't.
        // Colours are explicit so the banner reads on any theme.
        $notice =
            '<div style="border-left:4px solid #ff5e62;background:#fff5f5;color:#1a1a1a;'
            . 'padding:16px 20px;margin:0 0 24px;border-radius:4px;font-size:16px;line-height:1.5;">'
            . '<strong>This show has already happened.</strong>'
            . ($when ? ' <span style="color:#555;">It was on ' . esc_html($when) . '.</span>' : '')
            . '<br><a href="' . esc_url(home_url('/tonight/')) . '" style="color:#c0392b;font-weight:600;">'
            . 'See every comedy show in Houston tonight →</a>'
            . '</div>';

        return $notice . $content;
    }

    public function emit_comedian_schema_head() {
        if (!is_singular(['post', 'page'])) {
            return;
        }
        $post = get_queried_object();
        if (!$post || empty($post->ID)) {
            return;
        }
        // Posts: scope to the comedy-shows category so we don't pollute the
        // schema graph of unrelated posts that might end up with this meta
        // set. Pages (venue pages) have no categories — the meta itself is
        // the opt-in.
        if ($post->post_type === 'post' && !has_category('comedy-shows', $post)) {
            return;
        }
        $json = get_post_meta($post->ID, '_ch_schema_graph', true);
        if (!is_string($json) || $json === '') {
            return;
        }
        // Re-decode / re-encode to guarantee well-formed JSON and strip any
        // stray whitespace or BOM. If decode fails (should be impossible — we
        // validated on write — but defense in depth) stay silent.
        $decoded = json_decode($json, true);
        if ($decoded === null && json_last_error() !== JSON_ERROR_NONE) {
            return;
        }
        // The graph was frozen into post meta when the post was generated,
        // when the show was still in the future and its offers were true.
        // Time passes; the meta doesn't. Strip offers at RENDER time so a
        // past show never advertises availability — see
        // strip_past_event_offers() for why this can't live in the generator.
        $decoded = $this->strip_past_event_offers($decoded);
        // Stored comedian graphs were written with WP_SITE_URL, which has
        // been the www host. Rewrite at render so live pages pick up the
        // canonical domain without a republish, and repair breadcrumb /
        // ProfilePage @id collisions with Rank Math.
        $decoded = ch_normalize_jsonld($decoded);
        // JSON_HEX_TAG: encode < and > as </> so a "</script>" inside
        // any string value can't terminate the script block (XSS breakout).
        $clean = wp_json_encode($decoded, JSON_UNESCAPED_SLASHES | JSON_HEX_TAG);
        if (!is_string($clean) || $clean === '') {
            return;
        }
        echo "\n<script type=\"application/ld+json\">" . $clean . "</script>\n";
    }

    // =========================================================================
    // PER-PAGE SEO TITLE / META DESCRIPTION
    // =========================================================================

    /**
     * REST fields `ch_meta_title` and `ch_meta_description` on pages and
     * posts. The landing-page sync script (scripts/manage-wp-pages.js) sets
     * these when it creates /tonight/, /this-weekend/, /free/,
     * /open-mic-comedy-houston/ and the venue pages. Stored in post meta;
     * emitted below when no SEO
     * plugin is active (an active SEO plugin owns titles/descriptions).
     */
    public function register_page_seo_fields() {
        $fields = [
            'ch_meta_title'       => '_ch_meta_title',
            'ch_meta_description' => '_ch_meta_description',
            // Dynamic H1 override — see expand_date_tokens(). Kept separate
            // from post_title so the stored title stays clean in nav menus,
            // breadcrumbs and the admin list while the rendered H1 carries
            // live dates.
            'ch_h1'               => '_ch_h1',
        ];
        foreach ($fields as $field => $meta_key) {
            register_rest_field(['page', 'post'], $field, [
                'schema' => [
                    'description' => 'SEO ' . str_replace('ch_meta_', '', $field) . ' for this page.',
                    'type'        => 'string',
                    'context'     => ['view', 'edit'],
                ],
                'get_callback' => function ($post_arr) use ($meta_key) {
                    $val = get_post_meta($post_arr['id'], $meta_key, true);
                    return is_string($val) ? $val : '';
                },
                'update_callback' => function ($value, $post) use ($meta_key) {
                    if (!is_string($value)) {
                        return new WP_Error('ch_meta_invalid_type', 'Value must be a string.', ['status' => 400]);
                    }
                    update_post_meta($post->ID, $meta_key, sanitize_text_field($value));
                    return true;
                },
            ]);
        }
    }

    // -------------------------------------------------------------------------
    // DYNAMIC DATE TOKENS
    // -------------------------------------------------------------------------

    /**
     * Live date values for titles, descriptions and H1s.
     *
     * A listing page's real selling point in a SERP snippet is that it is
     * CURRENT — "Houston Comedy Shows This Weekend — Friday, August 14 –
     * Sunday, August 16, 2026" tells a searcher the page knows what weekend
     * it is; "Comedy Shows in Houston This Weekend" does not. Rather than
     * mint a dated URL per week (which splits authority across URLs that go
     * stale — see the /this-weekend/ vs /houston-comedy-shows-this-weekend/
     * consolidation), the evergreen URL renders live dates at request time.
     *
     * Windows are computed with houston_date() for the same reason
     * filter_events() does: these are Houston events and the market
     * timezone is a constant, not a WP admin setting.
     */
    private function date_tokens() {
        list($fri, $sat, $sun) = $this->weekend_window();

        $fri_ts = strtotime($fri . ' 12:00:00');
        $sun_ts = strtotime($sun . ' 12:00:00');

        // "Friday, August 14 – Sunday, August 16, 2026", collapsing the year
        // to the end. Across a month boundary both months are named; across
        // a year boundary (Dec 31 – Jan 2) both years are, or the range
        // would claim the wrong year for the Friday.
        $same_year = date('Y', $fri_ts) === date('Y', $sun_ts);
        $weekend_range = $same_year
            ? date('l, F j', $fri_ts) . ' – ' . date('l, F j, Y', $sun_ts)
            : date('l, F j, Y', $fri_ts) . ' – ' . date('l, F j, Y', $sun_ts);

        $dow          = (int) $this->houston_date('w');
        $week_end_ts  = strtotime($this->houston_date('Y-m-d', '+' . (7 - $dow) . ' days') . ' 12:00:00');
        $today_ts     = strtotime($this->houston_date('Y-m-d') . ' 12:00:00');
        $week_range   = date('Y', $today_ts) === date('Y', $week_end_ts)
            ? date('F j', $today_ts) . ' – ' . date('F j, Y', $week_end_ts)
            : date('F j, Y', $today_ts) . ' – ' . date('F j, Y', $week_end_ts);

        // Short forms exist because Google truncates a SERP title around 60
        // characters: "Friday, August 14 – Sunday, August 16, 2026" alone is
        // 43 of them and would push the actual keyword out of the snippet.
        // Use the short token in <title>, the long one in the H1, where
        // there is no length budget and the fuller phrasing reads better.
        $weekend_short = date('M j', $fri_ts)
            . '–'
            . (date('M', $fri_ts) === date('M', $sun_ts) ? date('j', $sun_ts) : date('M j', $sun_ts))
            . ', ' . date('Y', $sun_ts);

        return [
            // Longest keys first: strtr() is greedy but matches longest-first
            // only within equal-length keys, so {weekend_range_short} must
            // not be shadowed by {weekend_range}. PHP's strtr() with an array
            // does try longest keys first, but ordering it here makes the
            // intent explicit for anyone adding tokens later.
            '{weekend_range_short}' => $weekend_short,
            '{weekend_range}'       => $weekend_range,
            '{week_range}'          => $week_range,
            '{today_long}'          => date('l, F j, Y', $today_ts),
            '{today_short}'         => date('D, M j', $today_ts),
            '{today}'               => date('l, F j', $today_ts),
            '{month_year}'          => date('F Y', $today_ts),
            '{year}'                => date('Y', $today_ts),
        ] + $this->performer_tokens();
    }

    /**
     * Replace {weekend_range} and friends. Strings with no token are
     * returned untouched, which is what makes this opt-in: a page gets
     * live dates only if whoever wrote its title asked for them.
     */
    public function expand_date_tokens($str) {
        if (!is_string($str) || $str === '' || strpos($str, '{') === false) {
            return $str;
        }
        $tokens = $this->date_tokens();
        return strtr($str, $tokens);
    }

    public function filter_document_title($title) {
        if ($this->seo_plugin_handles_schema() || !is_singular(['page', 'post'])) {
            return $title;
        }
        $post = get_queried_object();
        if (!$post || empty($post->ID)) {
            return $title;
        }
        $custom = get_post_meta($post->ID, '_ch_meta_title', true);
        if ((!is_string($custom) || $custom === '') && $this->is_front_page_query()) {
            $custom = self::HOME_META_TITLE;
        }
        return (is_string($custom) && $custom !== '')
            ? $this->expand_date_tokens($custom)
            : $title;
    }

    /**
     * Title, when an SEO plugin owns the <title> tag.
     *
     * filter_document_title() bails out whenever Yoast/Rank Math/AIOSEO/
     * SEOPress is active, because those plugins own titles. That left
     * `_ch_meta_title` — the string the landing-page sync writes from
     * config/landing-pages.json — completely unused on this site, which
     * runs Rank Math. The visible symptom was H1s carrying live dates while
     * the SERP-visible <title> stayed frozen: the H1 comes from our own
     * `_ch_h1` meta, the title came from Rank Math's stored value, and only
     * one of the two had tokens in it. Expanding tokens on the SEO plugin's
     * output isn't enough — its string never contained a token to expand.
     *
     * So: when `_ch_meta_title` is set for this page, it wins, expanded.
     * When it isn't, the SEO plugin's own title passes through (still token-
     * expanded, in case someone typed a token into the Rank Math UI).
     *
     * Consequence worth knowing: for the pages listed in landing-pages.json,
     * editing the title in Rank Math's UI will have no visible effect —
     * landing-pages.json is the source of truth for those, and the sync
     * workflow is how you change them.
     */
    public function filter_seo_plugin_title($title) {
        $custom = $this->queried_post_meta('_ch_meta_title');
        if ($custom === '' && $this->is_front_page_query()) {
            $custom = self::HOME_META_TITLE;
        }
        return $this->expand_date_tokens($custom !== '' ? $custom : $title);
    }

    /** Same arrangement for the meta description. */
    public function filter_seo_plugin_description($desc) {
        $custom = $this->queried_post_meta('_ch_meta_description');
        if ($custom === '' && $this->is_front_page_query()) {
            $custom = self::HOME_META_DESCRIPTION;
        }
        return $this->expand_date_tokens($custom !== '' ? $custom : $desc);
    }

    /** Homepage is WordPress page 7 (slug home). */
    const HOME_META_TITLE = 'Comedy Shows in Houston: Every Show, Every Venue | Comedy Houston';
    const HOME_META_DESCRIPTION = 'Every comedy show in Houston tonight, this weekend and this month: headliners, free shows and open mics at the Improv, Punch Line, The Riot and Secret Group. Updated daily.';

    private function is_front_page_query() {
        if (function_exists('is_front_page') && is_front_page()) {
            return true;
        }
        $post = get_queried_object();
        return $post && !empty($post->ID) && (int) $post->ID === 7;
    }

    /** Post meta of the currently queried singular page/post, or ''. */
    private function queried_post_meta($key) {
        if (!is_singular(['page', 'post'])) return '';
        $post = get_queried_object();
        if (!$post || empty($post->ID)) return '';
        $val = get_post_meta($post->ID, $key, true);
        return is_string($val) ? $val : '';
    }

    // -------------------------------------------------------------------------
    // NOINDEX ↔ SEO PLUGIN RECONCILIATION
    // -------------------------------------------------------------------------

    /**
     * Should the currently queried post be noindexed?
     * (`_ch_allow_index` is the operator's per-post override.)
     */
    private function post_is_noindexed($post_id) {
        return (bool) get_post_meta($post_id, '_ch_noindex', true)
            && !get_post_meta($post_id, '_ch_allow_index', true);
    }

    /**
     * Force an SEO plugin's robots directives to noindex on posts we've
     * flagged.
     *
     * Emitting our own `<meta name="robots" content="noindex, follow">`
     * alongside Rank Math's `index, follow` put two contradictory robots
     * tags on the same page — Google resolves that conflict by taking the
     * most restrictive, so the pages were noindexed, but the SEO plugin
     * still believed they were indexable and kept listing all 15 in its
     * sitemap. A sitemap that advertises noindexed URLs is a Search Console
     * error in its own right and burns crawl budget on pages we've decided
     * shouldn't rank.
     *
     * Telling the SEO plugin instead of shouting over it fixes both halves:
     * one robots tag, and the sitemap filter below can then agree with it.
     */
    public function force_noindex_robots($robots) {
        if (!is_singular(['post', 'page'])) return $robots;
        $post = get_queried_object();
        if (!$post || empty($post->ID) || !$this->post_is_noindexed($post->ID)) {
            return $robots;
        }
        if (!is_array($robots)) $robots = [];
        $robots['index']  = 'noindex';
        $robots['follow'] = 'follow';
        return $robots;
    }

    /** Yoast passes a flat list rather than a keyed map. */
    public function force_noindex_robots_list($robots) {
        $keyed = $this->force_noindex_robots(is_array($robots) ? $robots : []);
        return $keyed;
    }

    /**
     * Drop noindexed posts from Rank Math's XML sitemap. Without this the
     * sitemap and the robots tag contradict each other on 15 URLs.
     */
    public function exclude_noindexed_from_sitemap($url, $type = '', $object = null) {
        $loc = '';
        if (is_array($url) && !empty($url['loc'])) {
            $loc = (string) $url['loc'];
        } elseif (is_string($url)) {
            $loc = $url;
        }
        if ($loc !== '') {
            $path = wp_parse_url($loc, PHP_URL_PATH);
            if (is_string($path) && ch_sitemap_path_redirects($path, $this->houston_date('Y-m'))) {
                return false;
            }
        }
        if (!is_object($object) || empty($object->ID)) {
            return $url;
        }
        if (!in_array($type, ['post', 'page'], true)) {
            return $url;
        }
        return $this->post_is_noindexed($object->ID) ? false : $url;
    }

    /**
     * Rank Math JSON-LD: canonical host, valid breadcrumb items, both
     * social profiles. Rank Math suppresses this plugin's Organization
     * block, so this filter is what actually reaches Search Console.
     */
    public function filter_rank_math_jsonld($data, $jsonld = null) {
        if (!is_array($data)) {
            return $data;
        }
        return ch_normalize_jsonld($data);
    }

    /**
     * Dynamic H1, read from the `_ch_h1` meta rather than post_title.
     *
     * the_title() also runs for nav menus, breadcrumbs, related-post lists
     * and the admin list table, so this is fenced to the single main-loop
     * render of the queried page. Anywhere else, the clean stored title is
     * what the reader should see.
     */
    public function filter_entry_title($title, $post_id = 0) {
        if (is_admin() || !$post_id || !is_singular() || !in_the_loop() || !is_main_query()) {
            return $title;
        }
        if ((int) $post_id !== (int) get_queried_object_id()) {
            return $title;
        }
        $h1 = get_post_meta($post_id, '_ch_h1', true);
        if (!is_string($h1) || $h1 === '') {
            return $title;
        }
        return $this->expand_date_tokens($h1);
    }

    /**
     * Inline email-lead tracker (all front-end pages). Sends GA4 events via
     * the Site Kit gtag when present, mirrors to the Meta Pixel "Contact"
     * standard event. Parameters: email_address, page_path, method.
     */
    public function emit_email_lead_tracker() {
        if (is_admin()) {
            return;
        }
        ?>
<script>
(function(){
  function send(name, addr, method){
    var p = {email_address: addr, page_path: location.pathname, method: method};
    if (typeof gtag === "function") { gtag("event", name, p); }
    if (name === "email_click" && typeof fbq === "function") { fbq("track", "Contact", {content_name: addr}); }
  }
  function mailtoOf(el){
    var a = el && el.closest ? el.closest('a[href^="mailto:"]') : null;
    return a ? a.getAttribute("href").replace(/^mailto:/i, "").split("?")[0] : "";
  }
  document.addEventListener("click", function(e){ var m = mailtoOf(e.target); if (m) send("email_click", m, "click"); }, true);
  document.addEventListener("contextmenu", function(e){ var m = mailtoOf(e.target); if (m) send("email_copy", m, "context_menu"); }, true);
  document.addEventListener("copy", function(){
    var t = String(window.getSelection && window.getSelection() || "");
    var m = /[A-Za-z0-9._%+-]+@comedyhouston\.com/i.exec(t);
    if (m) send("email_copy", m[0].toLowerCase(), "copy");
  }, true);
})();
</script>
        <?php
    }

    /** Meta Pixel base snippet + domain verification. Guarded so fbq is never double-defined. */
    public function emit_meta_pixel() {
        if (self::META_DOMAIN_VERIFICATION) {
            printf(
                '<meta name="facebook-domain-verification" content="%s" />' . "\n",
                esc_attr(self::META_DOMAIN_VERIFICATION)
            );
        }
        if (!self::META_PIXEL_ID) {
            return;
        }
        ?>
<!-- Meta Pixel Code -->
<script>
!function(f,b,e,v,n,t,s)
{if(f.fbq)return;n=f.fbq=function(){n.callMethod?
n.callMethod.apply(n,arguments):n.queue.push(arguments)};
if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';
n.queue=[];t=b.createElement(e);t.async=!0;
t.src=v;s=b.getElementsByTagName(e)[0];
s.parentNode.insertBefore(t,s)}(window, document,'script',
'https://connect.facebook.net/en_US/fbevents.js');
fbq('init', '<?php echo esc_js(self::META_PIXEL_ID); ?>');
fbq('track', 'PageView');
</script>
<noscript><img height="1" width="1" style="display:none"
src="https://www.facebook.com/tr?id=<?php echo esc_attr(self::META_PIXEL_ID); ?>&ev=PageView&noscript=1"
/></noscript>
<!-- End Meta Pixel Code -->
        <?php
    }

    public function emit_meta_description() {
        if ($this->seo_plugin_handles_schema() || !is_singular(['page', 'post'])) {
            return;
        }
        $post = get_queried_object();
        if (!$post || empty($post->ID)) {
            return;
        }
        $desc = get_post_meta($post->ID, '_ch_meta_description', true);
        if ((!is_string($desc) || $desc === '') && $this->is_front_page_query()) {
            $desc = self::HOME_META_DESCRIPTION;
        }
        if (is_string($desc) && $desc !== '') {
            echo '<meta name="description" content="' . esc_attr($this->expand_date_tokens($desc)) . '">' . "\n";
        }
    }

    // =========================================================================
    // ORGANIZATION SCHEMA (site-wide)
    // =========================================================================

    /**
     * True when an active SEO plugin already emits Organization/BlogPosting
     * schema — in that case we stay silent to avoid duplicate entities.
     * (Google Site Kit is NOT in this list: it handles analytics/search
     * console, not schema markup.)
     */
    private function seo_plugin_handles_schema() {
        return defined('WPSEO_VERSION')      // Yoast SEO
            || class_exists('RankMath')      // Rank Math
            || defined('AIOSEO_VERSION')     // All in One SEO
            || defined('SEOPRESS_VERSION');  // SEOPress
    }

    /**
     * Emit Organization JSON-LD on every front-end page. Name, logo, and
     * sameAs profiles are configurable at Settings → Comedy Houston, so the
     * markup stays config-driven rather than hardcoded.
     */
    public function emit_organization_schema() {
        if (is_admin() || $this->seo_plugin_handles_schema()) {
            return;
        }
        $opts = $this->get_options();

        $org = [
            '@context' => 'https://schema.org',
            '@type'    => 'Organization',
            '@id'      => home_url('/') . '#organization',
            'name'     => !empty($opts['org_name']) ? $opts['org_name'] : get_bloginfo('name'),
            'url'      => home_url('/'),
        ];

        $logo = !empty($opts['org_logo']) ? $opts['org_logo'] : get_site_icon_url(512);
        if (!empty($logo)) {
            $org['logo'] = $logo;
        }

        // sameAs: one URL per line in settings; only http(s) URLs are kept.
        $same_as = [];
        foreach (preg_split('/\r\n|\r|\n/', (string) ($opts['org_sameas'] ?? '')) as $line) {
            $line = trim($line);
            if ($line !== '' && preg_match('~^https?://~i', $line)) {
                $same_as[] = esc_url_raw($line);
            }
        }
        foreach (['https://www.facebook.com/comedyHouston', 'https://www.instagram.com/comedyhoustontx/'] as $required) {
            $found = false;
            foreach ($same_as as $existing) {
                if (strcasecmp(rtrim($existing, '/'), rtrim($required, '/')) === 0) {
                    $found = true;
                    break;
                }
            }
            if (!$found) {
                $same_as[] = $required;
            }
        }
        if (!empty($same_as)) {
            $org['sameAs'] = array_values($same_as);
        }

        echo "\n<script type=\"application/ld+json\">"
            . wp_json_encode($org, JSON_UNESCAPED_SLASHES | JSON_HEX_TAG)
            . "</script>\n";
    }

    // =========================================================================
    // DATABASE
    // =========================================================================

    public function create_clicks_table() {
        global $wpdb;
        $table   = $wpdb->prefix . self::CLICKS_TABLE;
        $charset = $wpdb->get_charset_collate();

        $sql = "CREATE TABLE $table (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            clicked_at DATETIME NOT NULL,
            original_url TEXT NOT NULL,
            final_url TEXT NOT NULL,
            user_ip VARCHAR(128) DEFAULT '',
            user_agent TEXT DEFAULT '',
            referer TEXT DEFAULT '',
            PRIMARY KEY (id),
            KEY clicked_at (clicked_at)
        ) $charset;";

        require_once ABSPATH . 'wp-admin/includes/upgrade.php';
        dbDelta($sql);
    }

    // =========================================================================
    // SERVER-SIDE RENDERING (SEO)
    // =========================================================================

    /**
     * Fetch events.json from GitHub with WordPress transient caching.
     * Returns the decoded JSON array or null on failure.
     */
    public function fetch_events_data() {
        $cache_key = $this->events_transient_key();

        $cached = get_transient($cache_key);
        if ($cached !== false) {
            return $cached;
        }

        $fetched = $this->fetch_events_from_github();
        if (!$fetched) {
            return null;
        }

        // NOTE: this passive path deliberately does NOT update the
        // ch_events_hash option — only refresh_events_and_purge() may mark a
        // payload as "seen", otherwise an uncached page render could swallow
        // a data change and the cron fallback would never purge the pages
        // LiteSpeed rendered from the older payload.
        set_transient($cache_key, $fetched['data'], HOUR_IN_SECONDS);
        return $fetched['data'];
    }

    private function events_transient_key() {
        $opts = $this->get_options();
        return 'ch_events_' . md5($opts['github_user'] . '_' . $opts['repo']);
    }

    /**
     * Fetch events.json from GitHub raw, bypassing the transient. $ref may be
     * a branch or a commit SHA — the update-events workflow passes the SHA it
     * just pushed, because raw.githubusercontent.com caches branch URLs for
     * ~5 minutes while commit-SHA URLs are immutable and always fresh.
     * Returns ['data' => array, 'hash' => md5-of-body] or null.
     */
    private function fetch_events_from_github($ref = 'main') {
        $opts = $this->get_options();
        $url = sprintf(
            'https://raw.githubusercontent.com/%s/%s/%s/events.json',
            sanitize_text_field($opts['github_user']),
            sanitize_text_field($opts['repo']),
            rawurlencode($ref)
        );

        $response = wp_remote_get($url, ['timeout' => 10]);
        if (is_wp_error($response) || wp_remote_retrieve_response_code($response) !== 200) {
            return null;
        }

        $body = wp_remote_retrieve_body($response);
        $data = json_decode($body, true);
        if (!$data || empty($data['events'])) {
            return null;
        }

        return ['data' => $data, 'hash' => md5($body)];
    }

    // =========================================================================
    // CACHE INVALIDATION (LiteSpeed purge on data change)
    // =========================================================================

    /**
     * POST /wp-json/comedy-houston/v1/refresh — called by the update-events
     * GitHub Action after it pushes fresh events.json. Authenticated via
     * application password (same WP_APP_USER/WP_APP_PASSWORD the publishing
     * scripts already use). Optional body param `sha` pins the fetch to the
     * just-pushed commit so the raw CDN's ~5-minute branch cache can't serve
     * the previous payload back to us.
     */
    public function register_refresh_route() {
        register_rest_route('comedy-houston/v1', '/refresh', [
            'methods'  => 'POST',
            'callback' => [$this, 'handle_refresh_request'],
            'permission_callback' => function () {
                return current_user_can('edit_posts');
            },
        ]);
    }

    public function handle_refresh_request($request) {
        $sha = sanitize_text_field((string) $request->get_param('sha'));
        if ($sha !== '' && !preg_match('/^[0-9a-f]{7,40}$/i', $sha)) {
            return new WP_Error('ch_bad_sha', 'sha must be a hex commit id.', ['status' => 400]);
        }
        // Explicit webhook call = a data push just happened; always purge.
        $result = $this->refresh_events_and_purge($sha !== '' ? $sha : null, true);
        if (!$result['refreshed']) {
            return new WP_Error('ch_fetch_failed', 'Could not fetch events.json from GitHub.', ['status' => 502]);
        }
        return rest_ensure_response($result);
    }

    /**
     * Hourly WP-cron fallback: refetch, and purge only when the payload hash
     * actually changed. Covers the twice-daily import when the REST webhook
     * isn't configured (or its call failed) — without this, LiteSpeed keeps
     * serving pages rendered from days-old data because a fully cached page
     * never runs PHP, so the transient alone can never fix staleness.
     */
    public function maybe_schedule_refresh_cron() {
        if (!wp_next_scheduled('comedy_houston_refresh_events')) {
            wp_schedule_event(time() + HOUR_IN_SECONDS, 'hourly', 'comedy_houston_refresh_events');
        }
    }

    public function clear_refresh_cron() {
        wp_clear_scheduled_hook('comedy_houston_refresh_events');
    }

    public function cron_refresh_events() {
        $this->refresh_events_and_purge(null, false);
    }

    /**
     * Refetch events.json (optionally at a specific commit), refresh the
     * transient, and purge the LiteSpeed page cache for every listing page
     * when the data changed ($force purges unconditionally).
     */
    public function refresh_events_and_purge($sha = null, $force = false) {
        $fetched = $this->fetch_events_from_github($sha !== null ? $sha : 'main');
        if (!$fetched) {
            return ['refreshed' => false, 'changed' => false, 'purged' => 0];
        }

        $changed = get_option('ch_events_hash') !== $fetched['hash'];
        set_transient($this->events_transient_key(), $fetched['data'], HOUR_IN_SECONDS);
        update_option('ch_events_hash', $fetched['hash'], false);

        $purged = [];
        $bumped = 0;
        if ($changed || $force) {
            $purged = $this->purge_listing_cache();
        }
        // Retired spotlight URLs, every refresh: LiteSpeed cached Rank Math's
        // 404→home 301 (and before that the old posts' 200s) for these, and
        // nothing else ever purges a URL that no longer has a post behind it.
        $this->purge_legacy_spotlight_urls();
        // lastmod only moves on a REAL data change, never on $force alone:
        // a manual webhook re-fire or a cache-clear is not new content, and
        // telling Google a page changed when it didn't is the fastest way
        // to have it stop believing lastmod at all.
        if ($changed) {
            $bumped = $this->bump_listing_lastmod($this->listing_page_ids());
        }
        return [
            'refreshed' => true,
            'changed'   => $changed,
            'purged'    => count($purged),
            'bumped'    => $bumped,
            'urls'      => $purged,
        ];
    }

    /**
     * Every published page/post containing the [comedy_houston] shortcode —
     * /tonight/, /this-weekend/, /free/, the open-mics page, /this-week/ and
     * all venue pages, whatever their current slugs. Found by content match
     * rather than a hardcoded ID list so a new listing page is covered the
     * day it is created.
     */
    private function listing_page_ids() {
        global $wpdb;
        // Match the bare shortcode and the attributed form only. A bare
        // prefix match also caught [comedy_houston_inquiry] (the corporate
        // booking form), so that page's lastmod was bumped twice a day
        // although its content never changes.
        $bare = '%' . $wpdb->esc_like('[' . self::SHORTCODE . ']') . '%';
        $attr = '%' . $wpdb->esc_like('[' . self::SHORTCODE . ' ') . '%';
        // The month navigation and the comedians hub also render counts
        // and names from events.json, so their lastmod moves with the data
        // too. The performer pages deliberately do NOT: see
        // performer_page_ids().
        $months = '%' . $wpdb->esc_like('[comedy_houston_months') . '%';
        $hub    = '%' . $wpdb->esc_like('[comedy_houston_comedians') . '%';
        return $wpdb->get_col($wpdb->prepare(
            "SELECT ID FROM {$wpdb->posts}
             WHERE post_status = 'publish'
               AND post_type IN ('page', 'post')
               AND (post_content LIKE %s OR post_content LIKE %s OR post_content LIKE %s OR post_content LIKE %s)",
            $bare,
            $attr,
            $months,
            $hub
        ));
    }

    /**
     * Published comedian pages ([comedy_houston_performer ...]). Purged with
     * the listing pages on every data change (their show cards and live
     * titles come from events.json) but NOT included in the lastmod bump:
     * for most of them nothing changed in a given import, and a sitemap
     * that claims two hundred pages changed twice a day is a sitemap Google
     * stops believing. A comedian page's lastmod moves when the generator
     * re-saves it with a new date or profile, which is when it really did.
     */
    private function performer_page_ids() {
        global $wpdb;
        $like = '%' . $wpdb->esc_like('[comedy_houston_performer ') . '%';
        return $wpdb->get_col($wpdb->prepare(
            "SELECT ID FROM {$wpdb->posts}
             WHERE post_status = 'publish'
               AND post_type IN ('page', 'post')
               AND post_content LIKE %s",
            $like
        ));
    }

    /** Any of the shortcodes whose output depends on events.json / the date. */
    private function has_listing_shortcode($content) {
        foreach ([self::SHORTCODE, 'comedy_houston_performer', 'comedy_houston_months', 'comedy_houston_comedians'] as $tag) {
            if (has_shortcode($content, $tag)) return true;
        }
        return false;
    }

    /**
     * Move `post_modified` on the listing pages whose rendered content just
     * changed, so the XML sitemap's <lastmod> tells the truth.
     *
     * These pages render from events.json through a shortcode and are never
     * re-saved, so post_modified froze on the day each page was created —
     * sitemaps were advertising a three-week-old lastmod on pages whose
     * bodies change twice a day. Google reads lastmod as its recrawl signal,
     * so it stops coming back, keeps serving an old snapshot, and any stale
     * markup in that snapshot (see strip_past_event_offers) stays in the
     * index. The stale lastmod is upstream of the schema problem, not a
     * separate one.
     *
     * Only called when the events hash actually changed, so the claim is
     * honest — an unchanged import moves nothing.
     *
     * Raw SQL rather than wp_update_post() on purpose. wp_update_post()
     * re-saves post_content through wp_kses when no user is present, which
     * is exactly the case under WP-Cron, and would quietly rewrite the
     * pages' HTML on a schedule. The cache invalidation wp_update_post()
     * would have given us is done explicitly instead: clean_post_cache()
     * here, and the LiteSpeed purge in purge_listing_cache() which runs
     * alongside this on the same refresh.
     */
    private function bump_listing_lastmod($ids) {
        global $wpdb;

        // The homepage renders the same twice-daily event data but reaches
        // it through the theme's front-page template rather than the
        // shortcode, so listing_page_ids() misses it and its lastmod sat 22
        // days stale — on the most important URL on the site. Add it
        // explicitly. (A front page set to "latest posts" has no ID, in
        // which case there is no lastmod to fix.)
        $front_id = (int) get_option('page_on_front');
        if ($front_id > 0 && !in_array($front_id, array_map('intval', (array) $ids), true)) {
            $ids[] = $front_id;
        }

        if (empty($ids)) return 0;

        $now_gmt   = gmdate('Y-m-d H:i:s');
        $now_local = get_date_from_gmt($now_gmt);
        $bumped    = 0;

        foreach ($ids as $id) {
            $ok = $wpdb->update(
                $wpdb->posts,
                ['post_modified' => $now_local, 'post_modified_gmt' => $now_gmt],
                ['ID' => (int) $id],
                ['%s', '%s'],
                ['%d']
            );
            if ($ok !== false) {
                clean_post_cache((int) $id);
                $bumped++;
            }
        }
        return $bumped;
    }

    /**
     * Purge the page cache for the homepage and every listing page. The
     * litespeed_* actions are no-ops when LiteSpeed Cache isn't active, so
     * this is safe on any host.
     */
    private function purge_listing_cache() {
        $ids = array_values(array_unique(array_merge(
            array_map('intval', (array) $this->listing_page_ids()),
            array_map('intval', (array) $this->performer_page_ids())
        )));

        $urls = [home_url('/')];
        foreach ($ids as $id) {
            $permalink = get_permalink((int) $id);
            if ($permalink) {
                $urls[] = $permalink;
            }
            do_action('litespeed_purge_post', (int) $id);
        }
        $urls = array_values(array_unique($urls));
        foreach ($urls as $url) {
            do_action('litespeed_purge_url', $url);
        }
        return $urls;
    }

    // =========================================================================
    // CORPORATE BOOKING INQUIRY FORM
    // =========================================================================

    private function inquiry_email() {
        return apply_filters('comedy_houston_inquiry_email', 'creative@comedyhouston.com');
    }

    /**
     * Spam defense, no third-party service:
     *   1. Token — the form fetches an HMAC-signed timestamp from REST at
     *      page view (works on LiteSpeed-cached pages, where a rendered
     *      nonce could be days old and long expired). Submissions must
     *      arrive 8 seconds to 6 hours after the token was minted: bots
     *      that POST the endpoint directly have no token, and bots that
     *      auto-fill instantly fail the 8-second floor.
     *   2. Honeypot — a visually hidden "website" field; any value rejects.
     *   3. Rate limit — max 5 submissions per IP per hour via transient.
     */
    private function mint_inquiry_token($context = 'ch-inquiry') {
        $ts = time();
        return $ts . '.' . hash_hmac('sha256', $context . '|' . $ts, wp_salt('nonce'));
    }

    private function verify_inquiry_token($token, $context = 'ch-inquiry', $min_age = 8) {
        if (!is_string($token) || !preg_match('/^(\d{10,12})\.([0-9a-f]{64})$/', $token, $m)) {
            return false;
        }
        $ts = (int) $m[1];
        if (!hash_equals(hash_hmac('sha256', $context . '|' . $ts, wp_salt('nonce')), $m[2])) {
            return false;
        }
        $age = time() - $ts;
        return $age >= $min_age && $age <= 6 * HOUR_IN_SECONDS;
    }

    /**
     * A form token, marked uncacheable. LiteSpeed caches REST GETs: on
     * 2026-12-28 the live /performer-token was a cached copy 885 minutes
     * old, and tokens are only accepted for 360, so every performer
     * submission was being refused with "Session expired" (and reloading
     * fetched the same stale token). The corporate inquiry form had the
     * same exposure. Never serve one of these from a cache.
     */
    private function token_response($context) {
        do_action('litespeed_control_set_nocache', 'comedy houston form token');
        nocache_headers();
        $res = rest_ensure_response(['token' => $this->mint_inquiry_token($context)]);
        $res->header('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
        $res->header('X-LiteSpeed-Cache-Control', 'no-cache');
        return $res;
    }

    /** Form token URL. The query string is a cache key the old cached copies never used. */
    private function token_url($route) {
        return add_query_arg('nc', '1', rest_url('comedy-houston/v1/' . $route));
    }

    /**
     * Once per plugin version: clear LiteSpeed's whole cache. A new plugin
     * version changes the HTML every listing page prints, and until the
     * cached copies go, visitors keep getting the old markup (after 2.19.1
     * went live, cached pages still had no signup block and still pointed
     * the performer form at the stale cached token). Purging single REST
     * URLs did not evict them, so this clears everything. No-op without
     * LiteSpeed Cache.
     */
    public function purge_cache_on_upgrade() {
        if (get_option('ch_cache_purged_ver') === self::VERSION) return;
        do_action('litespeed_purge_all');
        update_option('ch_cache_purged_ver', self::VERSION, false);
    }

    public function register_inquiry_routes() {
        register_rest_route('comedy-houston/v1', '/inquiry-token', [
            'methods'  => 'GET',
            'callback' => function () {
                return $this->token_response('ch-inquiry');
            },
            'permission_callback' => '__return_true',
        ]);
        register_rest_route('comedy-houston/v1', '/inquiry', [
            'methods'  => 'POST',
            'callback' => [$this, 'handle_inquiry_submission'],
            'permission_callback' => '__return_true',
        ]);
        // Performer-booking MVP (see PERFORMER_REQUESTS.md in the repo).
        // Same anti-spam design as the corporate inquiry form, separate
        // token context + rate-limit bucket.
        register_rest_route('comedy-houston/v1', '/performer-token', [
            'methods'  => 'GET',
            'callback' => function () {
                return $this->token_response('ch-performer');
            },
            'permission_callback' => '__return_true',
        ]);
        register_rest_route('comedy-houston/v1', '/performer-interest', [
            'methods'  => 'POST',
            'callback' => [$this, 'handle_performer_submission'],
            'permission_callback' => '__return_true',
        ]);
    }

    public function handle_inquiry_submission($request) {
        // Honeypot: silently accept so bots don't learn they were caught.
        if (trim((string) $request->get_param('website')) !== '') {
            return rest_ensure_response(['ok' => true]);
        }

        if (!$this->verify_inquiry_token($request->get_param('ch_token'))) {
            return new WP_Error('ch_inquiry_token', 'Session expired — please reload the page and try again.', ['status' => 403]);
        }

        $ip = isset($_SERVER['REMOTE_ADDR']) ? sanitize_text_field(wp_unslash($_SERVER['REMOTE_ADDR'])) : '';
        $rate_key = 'ch_inq_' . md5($ip);
        $count = (int) get_transient($rate_key);
        if ($count >= 5) {
            return new WP_Error('ch_inquiry_rate', 'Too many submissions — please try again later or email us directly.', ['status' => 429]);
        }
        set_transient($rate_key, $count + 1, HOUR_IN_SECONDS);

        $field = function ($key, $max) use ($request) {
            return mb_substr(sanitize_text_field((string) $request->get_param($key)), 0, $max);
        };
        $name       = $field('name', 100);
        $email      = sanitize_email((string) $request->get_param('email'));
        $org        = $field('organization', 150);
        $event_date = $field('event_date', 20);
        $event_type = $field('event_type', 60);
        $audience   = $field('audience_size', 40);
        $location   = $field('location', 200);
        $budget     = $field('budget', 40);
        $content    = $field('content_level', 60);
        $notes      = mb_substr(sanitize_textarea_field((string) $request->get_param('notes')), 0, 4000);

        if ($name === '' || !is_email($email) || $event_type === '' || $event_date === '') {
            return new WP_Error('ch_inquiry_fields', 'Please fill in your name, email, event date, and event type.', ['status' => 400]);
        }

        $lines = [
            'New corporate/clean comedy inquiry from comedyhouston.com',
            '',
            'Name:          ' . $name,
            'Email:         ' . $email,
            'Organization:  ' . ($org !== '' ? $org : '—'),
            '',
            'Event date:    ' . $event_date,
            'Event type:    ' . $event_type,
            'Audience size: ' . ($audience !== '' ? $audience : '—'),
            'Location:      ' . ($location !== '' ? $location : '—'),
            'Budget range:  ' . ($budget !== '' ? $budget : '—'),
            'Content level: ' . ($content !== '' ? $content : '—'),
            '',
            'Notes:',
            $notes !== '' ? $notes : '—',
        ];
        $subject = sprintf('Corporate comedy inquiry — %s, %s', $event_type, $event_date);
        $this->store_lead('inquiry', $subject . ' — ' . $name, implode("\n", $lines), [
            'name' => $name, 'email' => $email, 'event_type' => $event_type, 'event_date' => $event_date,
        ]);
        $headers = ['Reply-To: ' . $name . ' <' . $email . '>'];

        if (!wp_mail($this->inquiry_email(), $subject, implode("\n", $lines), $headers)) {
            return new WP_Error('ch_inquiry_mail', 'Could not send right now — please email ' . $this->inquiry_email() . ' directly.', ['status' => 500]);
        }
        return rest_ensure_response(['ok' => true]);
    }

    // =========================================================================
    // PERFORMER-BOOKING MVP — "Interested in performing?" submissions
    //
    // Demand-validation experiment (PERFORMER_REQUESTS.md): comedians browsing
    // eligible shows (events.json `performer_requests: true`, controlled by
    // config/performer-requests.json) can raise their hand for a specific
    // show. Submissions are emailed to the admin for manual concierge
    // matching — no accounts, no producer dashboard, no storage beyond email.
    // =========================================================================

    /**
     * Lead storage. Every form submission is stored as a private "Lead"
     * post BEFORE the notification email is attempted, so a wp_mail failure
     * (or a broken forwarder downstream) never loses the lead. Browse them
     * in WP admin under the "Leads" menu; the post body is the same text as
     * the notification email.
     */
    public function register_lead_cpt() {
        register_post_type('ch_lead', [
            'labels' => [
                'name'          => 'Leads',
                'singular_name' => 'Lead',
                'menu_name'     => 'Leads',
            ],
            'public'          => false,
            'show_ui'         => true,
            'show_in_rest'    => false,
            'menu_icon'       => 'dashicons-email-alt',
            'menu_position'   => 26,
            'supports'        => ['title', 'editor'],
            'capability_type' => 'post',
            'map_meta_cap'    => true,
        ]);
    }

    private function store_lead($type, $title, $body, $meta = []) {
        $post_id = wp_insert_post([
            'post_type'    => 'ch_lead',
            'post_status'  => 'private',
            'post_title'   => $title,
            'post_content' => $body,
        ], true);
        if (is_wp_error($post_id)) {
            error_log('Comedy Houston: lead storage failed: ' . $post_id->get_error_message());
            return 0;
        }
        update_post_meta($post_id, '_ch_lead_type', sanitize_key($type));
        foreach ($meta as $k => $v) {
            update_post_meta($post_id, '_ch_lead_' . sanitize_key($k), sanitize_text_field((string) $v));
        }
        return $post_id;
    }

    private function performer_email() {
        return apply_filters('comedy_houston_performer_email', $this->inquiry_email());
    }

    public function handle_performer_submission($request) {
        // Honeypot: silently accept so bots don't learn they were caught.
        if (trim((string) $request->get_param('website')) !== '') {
            return rest_ensure_response(['ok' => true]);
        }

        if (!$this->verify_inquiry_token($request->get_param('ch_token'), 'ch-performer')) {
            return new WP_Error('ch_perf_token', 'Session expired — please reload the page and try again.', ['status' => 403]);
        }

        $ip = isset($_SERVER['REMOTE_ADDR']) ? sanitize_text_field(wp_unslash($_SERVER['REMOTE_ADDR'])) : '';
        $rate_key = 'ch_perf_' . md5($ip);
        $count = (int) get_transient($rate_key);
        if ($count >= 5) {
            return new WP_Error('ch_perf_rate', 'Too many submissions — please try again later.', ['status' => 429]);
        }
        set_transient($rate_key, $count + 1, HOUR_IN_SECONDS);

        $field = function ($key, $max) use ($request) {
            return mb_substr(sanitize_text_field((string) $request->get_param($key)), 0, $max);
        };

        // Performer fields — only what the MVP needs.
        $instagram  = ltrim($field('instagram', 60), '@');
        $email      = sanitize_email((string) $request->get_param('email'));
        $set_length = $field('set_length', 10);
        $clip_url   = esc_url_raw((string) $request->get_param('clip_url'), ['http', 'https']);
        $note       = mb_substr(sanitize_textarea_field((string) $request->get_param('note')), 0, 2000);

        if ($instagram === '' || !preg_match('/^[A-Za-z0-9._]{1,30}$/', $instagram)) {
            return new WP_Error('ch_perf_fields', 'Please enter your Instagram handle (letters, numbers, dots, underscores).', ['status' => 400]);
        }
        if (!is_email($email)) {
            return new WP_Error('ch_perf_fields', 'Please enter a valid email address so the producer can reach you.', ['status' => 400]);
        }
        if (!in_array($set_length, ['5', '10', '15', '20+'], true)) {
            return new WP_Error('ch_perf_fields', 'Please pick a set length.', ['status' => 400]);
        }

        // Event metadata — captured silently by the client from the card's
        // event object. Advisory (a spoofed value only mis-labels the email),
        // but it's what makes the submission actionable: it ties the raised
        // hand to one specific show.
        $event_id     = $field('event_id', 32);
        $event_name   = $field('event_name', 200);
        $venue        = $field('venue', 120);
        $event_date   = $field('event_date', 20);
        $event_time   = $field('event_time', 20);
        $event_source = $field('event_source', 20);
        $is_open_mic  = $request->get_param('is_open_mic') ? 'yes' : 'no';

        $lines = [
            'New performer-interest submission from comedyhouston.com',
            '',
            '— Show —',
            'Event:      ' . ($event_name !== '' ? $event_name : '—'),
            'Venue:      ' . ($venue !== '' ? $venue : '—'),
            'Date/time:  ' . trim($event_date . ' ' . $event_time),
            'Event ID:   ' . ($event_id !== '' ? $event_id : '—'),
            'Source:     ' . ($event_source !== '' ? $event_source : '—'),
            'Open mic:   ' . $is_open_mic,
            '',
            '— Performer —',
            'Instagram:  @' . $instagram . '  (https://www.instagram.com/' . rawurlencode($instagram) . '/)',
            'Email:      ' . $email,
            'Set length: ' . $set_length . ' minutes',
            'Clip:       ' . ($clip_url !== '' ? $clip_url : '—'),
            '',
            'Note:',
            $note !== '' ? $note : '—',
        ];
        $subject = sprintf(
            'Performer interest — %s @ %s, %s',
            $event_name !== '' ? $event_name : 'unknown show',
            $venue !== '' ? $venue : 'unknown venue',
            $event_date !== '' ? $event_date : 'unknown date'
        );

        $this->store_lead('performer', 'Performer — @' . $instagram . ' — ' . ($event_name !== '' ? $event_name : 'unknown show'), implode("\n", $lines), [
            'instagram' => $instagram, 'email' => $email, 'event_id' => $event_id,
            'event_name' => $event_name, 'venue' => $venue, 'event_date' => $event_date,
        ]);
        // Reply-To is the performer, so hitting reply in any mail client
        // answers the comic directly instead of the site's own address.
        $headers = ['Reply-To: ' . $email];
        if (!wp_mail($this->performer_email(), $subject, implode("\n", $lines), $headers)) {
            return new WP_Error('ch_perf_mail', 'Could not send right now — please try again in a minute.', ['status' => 500]);
        }
        return rest_ensure_response(['ok' => true]);
    }

    /**
     * [comedy_houston_inquiry] — self-contained form (scoped styles + inline
     * JS, no dependency on the listing app assets) sized to sit inside the
     * clean-comedy page's ticket panel, but presentable anywhere. Shortcodes
     * inside Custom HTML blocks are expanded by the_content, so it can be
     * pasted straight into the hand-built page.
     */
    public function render_inquiry_form() {
        $endpoint  = esc_url(rest_url('comedy-houston/v1/inquiry'));
        $token_url = esc_url_raw($this->token_url('inquiry-token'));
        $mailto    = esc_attr($this->inquiry_email());

        ob_start();
        ?>
<div class="ch-inquiry" id="ch-inquiry">
<style>
.ch-inquiry{font-size:15px;text-align:left}
.ch-inquiry .ch-iq-grid{display:grid;grid-template-columns:1fr 1fr;gap:14px}
.ch-inquiry label{display:block;font-weight:700;font-size:13px;margin-bottom:5px}
.ch-inquiry input,.ch-inquiry select,.ch-inquiry textarea{width:100%;padding:11px 12px;border:1px solid #c9bfae;border-radius:3px;background:#fff;color:#171310;font:inherit}
.ch-inquiry input:focus,.ch-inquiry select:focus,.ch-inquiry textarea:focus{outline:2px solid #f2a33c;outline-offset:1px}
.ch-inquiry .ch-iq-full{grid-column:1/-1}
.ch-inquiry .ch-iq-hp{position:absolute !important;left:-9999px !important;height:1px;width:1px;overflow:hidden}
.ch-inquiry .ch-iq-submit{display:inline-block;border:0;cursor:pointer;background:#e6483d;color:#fff;font-weight:700;font-size:16px;padding:15px 27px;border-radius:3px}
.ch-inquiry .ch-iq-submit:hover{background:#f05a4f}
.ch-inquiry .ch-iq-submit[disabled]{opacity:.6;cursor:wait}
.ch-inquiry .ch-iq-actions{text-align:center}
.ch-inquiry .ch-iq-reassure{display:inline-block;margin-top:8px;font-size:13px;color:#777}
.ch-inquiry .ch-iq-msg{margin:12px 0 0;font-weight:600;display:none}
.ch-inquiry .ch-iq-msg.err{color:#b3261e;display:block}
.ch-inquiry .ch-iq-msg.ok{color:#2e7d32;display:block}
.ch-inquiry .ch-iq-alt{margin-top:12px;font-size:13.5px;color:#8a7c68}
.ch-inquiry .ch-iq-alt a{color:inherit}
@media(max-width:680px){.ch-inquiry .ch-iq-grid{grid-template-columns:1fr}.ch-inquiry .ch-iq-submit{display:block;width:100%}}
</style>
<form class="ch-iq-form" method="post" action="<?php echo $endpoint; ?>" novalidate>
  <div class="ch-iq-grid">
    <div><label for="ch-iq-name">Your name *</label><input id="ch-iq-name" name="name" type="text" required autocomplete="name"></div>
    <div><label for="ch-iq-email">Email *</label><input id="ch-iq-email" name="email" type="email" required autocomplete="email"></div>
    <div><label for="ch-iq-org">Organization</label><input id="ch-iq-org" name="organization" type="text" autocomplete="organization"></div>
    <div><label for="ch-iq-date">Event date *</label><input id="ch-iq-date" name="event_date" type="date" required></div>
    <div><label for="ch-iq-type">Event type *</label>
      <select id="ch-iq-type" name="event_type" required>
        <option value="">Select…</option>
        <option>Corporate event / conference</option>
        <option>Association or awards dinner</option>
        <option>Church, school, or nonprofit</option>
        <option>Holiday party</option>
        <option>Private celebration</option>
        <option>Other</option>
      </select></div>
    <div><label for="ch-iq-size">Audience size</label>
      <select id="ch-iq-size" name="audience_size">
        <option value="">Select…</option>
        <option>Under 50</option><option>50–150</option><option>150–500</option><option>500+</option>
      </select></div>
    <div><label for="ch-iq-loc">Location</label><input id="ch-iq-loc" name="location" type="text" placeholder="Venue or area, e.g. Galleria"></div>
    <div><label for="ch-iq-budget">Budget range</label>
      <select id="ch-iq-budget" name="budget">
        <option value="">Select…</option>
        <option>Under $1,000</option><option>$1,000–$2,500</option><option>$2,500–$5,000</option><option>$5,000+</option><option>Not sure yet</option>
      </select></div>
    <div><label for="ch-iq-content">Content level</label>
      <select id="ch-iq-content" name="content_level">
        <option value="">Select…</option>
        <option>Workplace-safe</option><option>Family-friendly</option><option>Church-appropriate</option><option>No profanity</option><option>Let&rsquo;s discuss</option>
      </select></div>
    <div class="ch-iq-full"><label for="ch-iq-notes">Anything else</label><textarea id="ch-iq-notes" name="notes" rows="4" placeholder="Set length, A/V, customization, timing — whatever helps us match the room."></textarea></div>
    <div class="ch-iq-hp" aria-hidden="true"><label for="ch-iq-web">Website</label><input id="ch-iq-web" name="website" type="text" tabindex="-1" autocomplete="off"></div>
  </div>
  <input type="hidden" name="ch_token" value="">
  <p class="ch-iq-actions" style="margin-top:18px"><button type="submit" class="ch-iq-submit">Get My Free Quote</button><br>
  <span class="ch-iq-reassure">Free and no obligation. We reply within one business day.</span></p>
  <p class="ch-iq-msg" role="status" aria-live="polite"></p>
  <p class="ch-iq-alt">Prefer email? <a href="mailto:<?php echo $mailto; ?>?subject=Clean%20comedian%20for%20Houston%20event">Send the details to <?php echo esc_html($this->inquiry_email()); ?></a>. A complete inquiry does not obligate you to book.</p>
</form>
<script>
(function(){
  var root = document.currentScript.closest('.ch-inquiry');
  var form = root.querySelector('.ch-iq-form');
  var msg = root.querySelector('.ch-iq-msg');
  var tokenField = form.querySelector('input[name=ch_token]');
  // Token minted at page VIEW time (not render time — this page is served
  // from a full-page cache), giving the anti-bot 8s-minimum age a real
  // "time on page" to measure.
  fetch(<?php echo wp_json_encode($token_url); ?>+'&t='+Date.now(),{cache:'no-store'}).then(function(r){return r.json();}).then(function(d){
    if (d && d.token) tokenField.value = d.token;
  }).catch(function(){});
  form.addEventListener('submit', function(e){
    e.preventDefault();
    msg.className = 'ch-iq-msg';
    var btn = form.querySelector('.ch-iq-submit');
    var data = {};
    new FormData(form).forEach(function(v, k){ data[k] = v; });
    if (!data.name || !data.email || !data.event_date || !data.event_type) {
      msg.className = 'ch-iq-msg err';
      msg.textContent = 'Please fill in your name, email, event date, and event type.';
      return;
    }
    btn.disabled = true;
    fetch(<?php echo wp_json_encode($endpoint); ?>, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(data)
    }).then(function(r){ return r.json().then(function(j){ return {ok: r.ok, body: j}; }); })
    .then(function(res){
      if (res.ok) {
        if (typeof gtag === 'function') { gtag('event', 'corporate_inquiry'); }
        if (typeof fbq === 'function') { fbq('track', 'Lead', {content_name: 'corporate_inquiry'}); }
        form.innerHTML = '<p class="ch-iq-msg ok" style="display:block;font-size:17px">Got it — thanks. We\'ll reply from <?php echo esc_js($this->inquiry_email()); ?> with comedian recommendations, usually within one business day.</p>';
      } else {
        btn.disabled = false;
        msg.className = 'ch-iq-msg err';
        msg.textContent = (res.body && res.body.message) ? res.body.message : 'Something went wrong — please email us directly.';
      }
    }).catch(function(){
      btn.disabled = false;
      msg.className = 'ch-iq-msg err';
      msg.textContent = 'Network error — please try again or email us directly.';
    });
  });
})();
</script>
</div>
        <?php
        return ob_get_clean();
    }

    // =========================================================================
    // PER-POST NOINDEX
    // =========================================================================

    public function register_noindex_fields() {
        foreach (['ch_noindex' => '_ch_noindex', 'ch_allow_index' => '_ch_allow_index'] as $field => $meta_key) {
            register_rest_field(['post', 'page'], $field, [
                'schema' => [
                    'description' => $field === 'ch_noindex'
                        ? 'Emit a robots noindex meta tag on this post.'
                        : 'Override: keep this post indexable even when ch_noindex is set.',
                    'type'        => 'boolean',
                    'context'     => ['view', 'edit'],
                ],
                'get_callback' => function ($post_arr) use ($meta_key) {
                    return (bool) get_post_meta($post_arr['id'], $meta_key, true);
                },
                'update_callback' => function ($value, $post) use ($meta_key) {
                    if ($value) {
                        update_post_meta($post->ID, $meta_key, '1');
                    } else {
                        delete_post_meta($post->ID, $meta_key);
                    }
                    return true;
                },
            ]);
        }
    }

    /**
     * Robots noindex for flagged posts, for sites with NO SEO plugin.
     *
     * This used to emit unconditionally, on the reasoning that Google takes
     * the most restrictive directive when robots tags conflict. That is
     * true, and the pages were duly noindexed — but it left Rank Math still
     * believing they were indexable, so it kept all 15 in its XML sitemap
     * while the page itself said noindex. A sitemap advertising noindexed
     * URLs is its own Search Console error and wastes crawl budget.
     *
     * With an SEO plugin active we now tell IT instead (see
     * force_noindex_robots + exclude_noindexed_from_sitemap), which yields
     * one robots tag and a sitemap that agrees with it. "follow" is kept
     * either way so internal links keep passing signals to the venue and
     * landing pages.
     */
    public function emit_noindex_meta() {
        if (!is_singular('post') || $this->seo_plugin_handles_schema()) {
            return;
        }
        $id = get_queried_object_id();
        if (!$id) {
            return;
        }
        if (get_post_meta($id, '_ch_noindex', true) && !get_post_meta($id, '_ch_allow_index', true)) {
            echo '<meta name="robots" content="noindex, follow" />' . "\n";
        }
    }

    /**
     * Fetch blog/comedians/spotlight-index.json from GitHub with transient
     * caching (falls back to the legacy single manifest.json). The index is a
     * merge of every week-keyed manifest-YYYY-MM-DD.json, written by the
     * comedian-post generator and the reaper (scripts/lib/spotlight-index.js).
     * v2.16.2: the plugin fetched manifest.json, which stopped existing on
     * 2026-09-05, so cards lost their "More info" link for three weeks.
     * Returns the manifest array or [] on failure (callers treat missing as
     * "no comedian posts available" — they still render cards, just without
     * the "More info" internal link).
     */
    public function fetch_manifest_data() {
        $opts = $this->get_options();
        $cache_key = 'ch_spotidx_' . md5($opts['github_user'] . '_' . $opts['repo']);

        $cached = get_transient($cache_key);
        if ($cached !== false) {
            return $cached;
        }

        $base = sprintf(
            'https://raw.githubusercontent.com/%s/%s/main/blog/comedians/',
            sanitize_text_field($opts['github_user']),
            sanitize_text_field($opts['repo'])
        );

        $data = null;
        foreach (['spotlight-index.json', 'manifest.json'] as $file) {
            $response = wp_remote_get($base . $file, ['timeout' => 10]);
            if (is_wp_error($response) || wp_remote_retrieve_response_code($response) !== 200) {
                continue;
            }
            $data = json_decode(wp_remote_retrieve_body($response), true);
            if ($data) break;
        }
        if (!$data) {
            // Cache the empty result briefly so a 404 doesn't hammer GitHub on
            // every page load. 5 minutes is short enough that a freshly
            // generated index still shows up quickly.
            set_transient($cache_key, [], 5 * MINUTE_IN_SECONDS);
            return [];
        }

        if (!$data || empty($data['posts']) || !is_array($data['posts'])) {
            set_transient($cache_key, [], 5 * MINUTE_IN_SECONDS);
            return [];
        }

        set_transient($cache_key, $data['posts'], HOUR_IN_SECONDS);
        return $data['posts'];
    }

    /**
     * Fetch config/venues.json from GitHub with transient caching. The venue
     * registry drives JSON-LD addresses and event-card venue links; failures
     * return [] and everything falls back to the hardcoded address map.
     */
    public function fetch_venues_data() {
        $opts = $this->get_options();
        $cache_key = 'ch_venues_' . md5($opts['github_user'] . '_' . $opts['repo']);

        $cached = get_transient($cache_key);
        if ($cached !== false) {
            return $cached;
        }

        $url = sprintf(
            'https://raw.githubusercontent.com/%s/%s/main/config/venues.json',
            sanitize_text_field($opts['github_user']),
            sanitize_text_field($opts['repo'])
        );

        $response = wp_remote_get($url, ['timeout' => 10]);
        if (is_wp_error($response) || wp_remote_retrieve_response_code($response) !== 200) {
            set_transient($cache_key, [], 5 * MINUTE_IN_SECONDS);
            return [];
        }

        $data = json_decode(wp_remote_retrieve_body($response), true);
        if (!$data || empty($data['venues']) || !is_array($data['venues'])) {
            set_transient($cache_key, [], 5 * MINUTE_IN_SECONDS);
            return [];
        }

        set_transient($cache_key, $data['venues'], HOUR_IN_SECONDS);
        return $data['venues'];
    }

    /**
     * Look up a venue registry entry by (aliased) name. Returns the venue
     * array from config/venues.json or null. Index is built once per request.
     */
    private function venue_registry_entry($venue_name) {
        static $index = null;
        if ($index === null) {
            $index = [];
            foreach ($this->fetch_venues_data() as $v) {
                if (empty($v['name'])) continue;
                $index[$this->normalize_venue_key($v['name'])] = $v;
                foreach (($v['aliases'] ?? []) as $alias) {
                    $index[$this->normalize_venue_key($alias)] = $v;
                }
            }
        }
        $key = $this->normalize_venue_key($venue_name);
        return $index[$key] ?? null;
    }

    /**
     * venue name (and each alias) → venue page URL map, passed to the JS
     * renderer so client-side cards can link venue names too.
     */
    public function build_venue_pages_map() {
        $map = [];
        foreach ($this->fetch_venues_data() as $v) {
            if (empty($v['name']) || empty($v['slug'])) continue;
            if (isset($v['page']['enabled']) && !$v['page']['enabled']) continue;
            $url = home_url('/venues/' . $v['slug'] . '/');
            $map[$v['name']] = $url;
            foreach (($v['aliases'] ?? []) as $alias) {
                $map[$alias] = $url;
            }
        }
        return $map;
    }

    /**
     * URL of the venue's /venues/{slug}/ page, or '' when the venue has no
     * (enabled) page in the registry.
     */
    public function venue_page_url($venue_name) {
        $v = $this->venue_registry_entry($venue_name);
        if (!$v || empty($v['slug'])) {
            return '';
        }
        if (isset($v['page']['enabled']) && !$v['page']['enabled']) {
            return '';
        }
        return home_url('/venues/' . $v['slug'] . '/');
    }

    /** Card image URL: smaller Ticketmaster variant, or the 640px proxy. */
    private function card_image_url($url) {
        return ch_card_image_url($url, home_url('/'));
    }

    /**
     * Event JSON-LD url: comedian page when one exists, otherwise the
     * venue page, otherwise this listing page. Never a ?ch_go= redirect.
     */
    private function event_schema_url($ev) {
        $comedian = $this->comedian_page_url_for_event($ev);
        if ($comedian !== '') {
            return $comedian;
        }
        $venue = $this->venue_page_url($ev['venue'] ?? '');
        if ($venue !== '') {
            return ch_canonicalize_site_url($venue);
        }
        $fallback = '';
        if (function_exists('get_permalink')) {
            $permalink = get_permalink();
            if (is_string($permalink) && $permalink !== '') {
                $fallback = $permalink;
            }
        }
        if ($fallback === '') {
            $fallback = home_url('/');
        }
        $fallback = ch_canonicalize_site_url($fallback);
        return ch_is_ticket_redirect_url($fallback) ? ch_canonical_origin() . '/' : $fallback;
    }

    /** /comedians/{slug}/ when the event title matches a live comedian page. */
    private function comedian_page_url_for_event($ev) {
        if (empty($ev['name'])) {
            return '';
        }
        $idx = $this->fetch_comedians_index();
        foreach ($idx['comedians'] as $c) {
            $terms = !empty($c['match']) && is_array($c['match']) ? $c['match'] : [$c['name'] ?? ''];
            if (!empty($this->events_matching_terms([$ev], $terms))) {
                $slug = sanitize_title($c['slug'] ?? '');
                if ($slug !== '') {
                    return ch_canonicalize_site_url(home_url('/comedians/' . $slug . '/'));
                }
                if (!empty($c['wpLink'])) {
                    return ch_canonicalize_site_url($c['wpLink']);
                }
            }
        }
        return '';
    }

    /** Rewrite www.comedyhouston.com links in rendered page content. */
    public function canonicalize_content_urls($content) {
        if (!is_string($content) || $content === '' || is_admin()) {
            return $content;
        }
        return str_ireplace(
            ['https://www.comedyhouston.com', 'http://www.comedyhouston.com', 'http://comedyhouston.com'],
            ['https://comedyhouston.com', 'https://comedyhouston.com', 'https://comedyhouston.com'],
            $content
        );
    }

    /**
     * Serve a ~640px WebP (or JPEG) card image for allowlisted remotes.
     * Cached under uploads/ch-card-images. Failures fall back to the
     * original URL so a GD or fetch error never blanks the card.
     */
    public function serve_card_image() {
        if (empty($_GET['ch_img'])) {
            return;
        }
        $url = esc_url_raw(wp_unslash($_GET['ch_img']));
        $host = is_string($url) ? parse_url($url, PHP_URL_HOST) : '';
        $scheme = is_string($url) ? parse_url($url, PHP_URL_SCHEME) : '';
        if ($url === '' || !in_array(strtolower((string) $scheme), ['http', 'https'], true) || !ch_card_image_host_allowed($host)) {
            status_header(400);
            exit;
        }

        $uploads = wp_upload_dir();
        $dir = trailingslashit($uploads['basedir']) . 'ch-card-images';
        if (!wp_mkdir_p($dir)) {
            wp_redirect($url, 302);
            exit;
        }

        $want_webp = function_exists('imagewebp');
        $ext = $want_webp ? 'webp' : 'jpg';
        $cache = $dir . '/' . md5($url . '|640|' . $ext) . '.' . $ext;
        if (!file_exists($cache) || filesize($cache) < 32) {
            $tmp = $this->download_card_image($url, $dir);
            if ($tmp === '') {
                wp_redirect($url, 302);
                exit;
            }
            $ok = $this->resize_card_image($tmp, $cache, $want_webp);
            @unlink($tmp);
            if (!$ok) {
                wp_redirect($url, 302);
                exit;
            }
        }

        if (!headers_sent()) {
            header('Content-Type: ' . ($want_webp ? 'image/webp' : 'image/jpeg'));
            header('Cache-Control: public, max-age=604800');
            header('X-Robots-Tag: noindex, nofollow');
            header('Content-Length: ' . (string) filesize($cache));
        }
        readfile($cache);
        exit;
    }

    private function download_card_image($url, $dir) {
        $response = wp_remote_get($url, [
            'timeout' => 12,
            'redirection' => 3,
            'user-agent' => 'ComedyHouston-card-image/1.0',
        ]);
        if (is_wp_error($response) || (int) wp_remote_retrieve_response_code($response) !== 200) {
            return '';
        }
        $final = wp_remote_retrieve_header($response, 'location');
        unset($final);
        $body = wp_remote_retrieve_body($response);
        if (!is_string($body) || strlen($body) < 32 || strlen($body) > 12 * 1024 * 1024) {
            return '';
        }
        $tmp = $dir . '/tmp-' . md5($url . microtime(true)) . '.bin';
        if (file_put_contents($tmp, $body) === false) {
            return '';
        }
        return $tmp;
    }

    private function resize_card_image($src_path, $dest_path, $want_webp) {
        if (!function_exists('imagecreatetruecolor')) {
            return false;
        }
        $info = @getimagesize($src_path);
        if (!is_array($info) || empty($info[0]) || empty($info[1])) {
            return false;
        }
        $src_w = (int) $info[0];
        $src_h = (int) $info[1];
        $mime = $info['mime'] ?? '';
        switch ($mime) {
            case 'image/jpeg':
                $src = @imagecreatefromjpeg($src_path);
                break;
            case 'image/png':
                $src = @imagecreatefrompng($src_path);
                break;
            case 'image/webp':
                $src = function_exists('imagecreatefromwebp') ? @imagecreatefromwebp($src_path) : false;
                break;
            case 'image/gif':
                $src = @imagecreatefromgif($src_path);
                break;
            default:
                $src = false;
        }
        if (!$src) {
            return false;
        }

        $dst_w = 640;
        $dst_h = max(1, (int) round($src_h * ($dst_w / max(1, $src_w))));
        if ($src_w <= 640) {
            $dst_w = $src_w;
            $dst_h = $src_h;
        }
        $dst = imagecreatetruecolor($dst_w, $dst_h);
        if (!$dst) {
            imagedestroy($src);
            return false;
        }
        imagealphablending($dst, false);
        imagesavealpha($dst, true);
        $transparent = imagecolorallocatealpha($dst, 0, 0, 0, 127);
        imagefilledrectangle($dst, 0, 0, $dst_w, $dst_h, $transparent);
        imagecopyresampled($dst, $src, 0, 0, 0, 0, $dst_w, $dst_h, $src_w, $src_h);

        $ok = false;
        if ($want_webp) {
            $ok = imagewebp($dst, $dest_path, 78);
        } else {
            imagealphablending($dst, true);
            $ok = imagejpeg($dst, $dest_path, 82);
        }
        imagedestroy($src);
        imagedestroy($dst);
        return (bool) $ok;
    }

    /**
     * Find the comedian post matching an event, if one exists. Used by both
     * the SSR card renderer and passed into JS for client-side render. Match
     * criteria: exact date + fuzzy "comedian name appears in event title".
     *
     * Returns the matching manifest post (assoc array) or null.
     */
    public function find_comedian_post_for_event($ev, $manifest_posts) {
        if (empty($manifest_posts) || empty($ev['date']) || empty($ev['name'])) {
            return null;
        }
        $ev_date = $ev['date'];
        $ev_name_lower = strtolower($ev['name']);

        foreach ($manifest_posts as $post) {
            if (($post['date'] ?? '') !== $ev_date) continue;
            $comedian_lower = strtolower($post['comedianName'] ?? '');
            if (!$comedian_lower) continue;
            if (strpos($ev_name_lower, $comedian_lower) !== false) {
                return $post;
            }
        }
        return null;
    }

    /**
     * "Now" in Houston, formatted. Every date comparison in this plugin
     * (Tonight/Tomorrow labels, today/weekend/week/month filters, render
     * windows) MUST use these instead of wp_date()/date(): wp_date() follows
     * the WP admin timezone setting, and if that setting is UTC (the WP
     * default) "today" rolls over at 7pm Houston time — so from 7pm onward
     * every listing page labels tomorrow's shows "Tonight". These are Houston
     * events; the market timezone is a constant, not a setting.
     */
    private function houston_date($format, $modifier = null) {
        $d = new DateTime('now', new DateTimeZone('America/Chicago'));
        if ($modifier !== null) {
            $d->modify($modifier);
        }
        return $d->format($format);
    }

    private function houston_date_from_ts($format, $ts) {
        $d = new DateTime('@' . $ts);
        $d->setTimezone(new DateTimeZone('America/Chicago'));
        return $d->format($format);
    }

    /**
     * The Fri/Sat/Sun dates of "this weekend" as Y-m-d, Houston time.
     *
     * On Sat/Sun this looks BACKWARD to the Friday just gone, so a Sunday
     * visitor still sees the whole weekend rather than next weekend's. Used
     * by both the weekend event filter and the {weekend_range} title token,
     * so the headline dates can never disagree with the events listed under
     * them.
     */
    private function weekend_window() {
        $dow = (int) $this->houston_date('w');
        if ($dow === 0) {
            return [
                $this->houston_date('Y-m-d', '-2 days'),
                $this->houston_date('Y-m-d', '-1 day'),
                $this->houston_date('Y-m-d'),
            ];
        }
        if ($dow === 6) {
            return [
                $this->houston_date('Y-m-d', '-1 day'),
                $this->houston_date('Y-m-d'),
                $this->houston_date('Y-m-d', '+1 day'),
            ];
        }
        $days_to_fri = 5 - $dow;
        return [
            $this->houston_date('Y-m-d', "+{$days_to_fri} days"),
            $this->houston_date('Y-m-d', '+' . ($days_to_fri + 1) . ' days'),
            $this->houston_date('Y-m-d', '+' . ($days_to_fri + 2) . ' days'),
        ];
    }

    /**
     * Filter events server-side (mirrors JS getFiltered() logic).
     */
    private function filter_events($events, $atts) {
        $today = $this->houston_date('Y-m-d');
        $tomorrow = $this->houston_date('Y-m-d', '+1 day');
        $filter = $atts['filter'];
        $venue_filter = $atts['venue'];
        $source_filter = $atts['source'];
        $max_price = $atts['max_price'] !== '' ? floatval($atts['max_price']) : null;
        $show_open_mic = strtolower($atts['show_open_mic']) !== 'false';
        $type_filter = $atts['type'];
        $tag_filter = $atts['tag'] ?? '';
        $month_filter = (isset($atts['month']) && preg_match('/^\d{4}-\d{2}$/', (string) $atts['month'])) ? $atts['month'] : '';
        $max_date = $this->houston_date('Y-m-d', '+90 days');

        // Weekend: Fri-Sat-Sun (mirrors JS logic). Shared with the
        // {weekend_range} title token so headline and listings agree.
        $dow = (int) $this->houston_date('w');
        list($fri_date, $sat_date, $sun_date) = $this->weekend_window();

        $end_of_week = $this->houston_date('Y-m-d', '+' . (7 - $dow) . ' days');
        $end_of_month = $this->houston_date('Y-m-t');

        $filtered = [];
        foreach ($events as $ev) {
            $date = $ev['date'] ?? '';
            if (empty($date)) continue;
            if (($ev['status'] ?? '') === 'cancelled') continue;
            if ($date > $max_date) continue;

            // For weekend filter, allow past dates within the weekend window (Fri/Sat/Sun)
            // so a Sunday visitor still sees Friday & Saturday shows in "this weekend"
            if ($filter === 'weekend') {
                if ($date !== $fri_date && $date !== $sat_date && $date !== $sun_date) continue;
            } else {
                if ($date < $today) continue;
            }

            if ($filter === 'today' && $date !== $today) continue;
            if ($filter === 'tomorrow' && $date !== $tomorrow) continue;
            if ($filter === 'week' && $date > $end_of_week) continue;
            if ($filter === 'month' && $date > $end_of_month) continue;
            if ($month_filter !== '' && substr($date, 0, 7) !== $month_filter) continue;

            // Curated tag filter — events carry tags[] from ingest
            // (config/show-tags.json). Events without the field simply
            // never match, so old events.json payloads degrade safely.
            if ($tag_filter !== '' && !in_array($tag_filter, (array) ($ev['tags'] ?? []), true)) continue;

            if (!empty($venue_filter) && $venue_filter !== 'all' && ($ev['venue'] ?? '') !== $venue_filter) continue;
            if (!empty($source_filter) && $source_filter !== 'all' && ($ev['source'] ?? '') !== $source_filter) continue;

            // Prefer the explicit is_open_mic flag set at ingest by
            // scripts/fetch-events.js (title match + series allowlist +
            // curated mics — see config/open-mics.json). Title matching is
            // only a fallback for events.json files written before the flag
            // existed; on its own it made /open-mics/ a one-venue page.
            $name_lower = strtolower(str_replace('-', ' ', $ev['name'] ?? ''));
            $is_open_mic = array_key_exists('is_open_mic', $ev)
                ? !empty($ev['is_open_mic'])
                : strpos($name_lower, 'open mic') !== false;
            if (!$show_open_mic && $is_open_mic) continue;
            if ($type_filter === 'open_mic' && !$is_open_mic) continue;

            // type="free": only events with a confirmed $0 price. Events with
            // unknown pricing (null) are NOT assumed free.
            if ($type_filter === 'free') {
                $pm = $ev['price_min'] ?? null;
                if ($pm === null || floatval($pm) != 0) continue;
            }

            if ($max_price !== null) {
                $ev_price = $ev['price_min'] ?? null;
                if ($ev_price !== null && $ev_price != 0 && $ev_price > $max_price) continue;
            }

            $filtered[] = $ev;
        }

        usort($filtered, function ($a, $b) {
            $dc = strcmp($a['date'] ?? '', $b['date'] ?? '');
            return $dc !== 0 ? $dc : strcmp($a['time'] ?? '', $b['time'] ?? '');
        });

        return $filtered;
    }

    /**
     * Render server-side HTML for event cards (mirrors JS render/renderCard).
     */
    private function render_ssr_html($events, $opts, $redirect_base, $manifest_posts = []) {
        if (empty($events)) return '';

        $show_badges = (bool) $opts['show_source_badges'];
        $track = (bool) $opts['track_clicks'];

        $groups = [];
        foreach ($events as $ev) {
            $key = $ev['date'] ?? 'Unknown';
            $groups[$key][] = $ev;
        }

        $html = '';
        foreach ($groups as $date_str => $evts) {
            $label = $this->format_date_label($date_str);
            $count = count($evts);

            $html .= '<section class="date-group"><div class="date-header">';
            $html .= '<span class="date-header-text">' . $label . '</span>';
            $html .= '<span class="date-header-line"></span>';
            $html .= '<span class="date-header-count">' . $count . ' show' . ($count !== 1 ? 's' : '') . '</span>';
            $html .= '</div><div class="events-grid">';

            foreach ($evts as $ev) {
                $html .= $this->render_card_html($ev, $show_badges, $track, $redirect_base, $manifest_posts);
            }

            $html .= '</div></section>';
        }

        return $html;
    }

    private function render_card_html($ev, $show_badges, $track, $redirect_base, $manifest_posts = []) {
        $name = esc_html($ev['name'] ?? 'Untitled Event');
        $venue = esc_html($ev['venue'] ?? 'Unknown Venue');
        $image = $ev['image_url'] ?? '';
        $source = esc_attr($ev['source'] ?? '');
        $status = $ev['status'] ?? 'unknown';
        $status_label = esc_html(str_replace('_', ' ', $status));
        $day = esc_html($ev['day_of_week'] ?? '');
        $time = esc_html($ev['time'] ?? 'TBA');
        $age = $ev['age_restriction'] ?? null;

        if ($image) {
            // width/height are intrinsic-size hints (the CSS 16:9 box with
            // object-fit:cover controls display size) — they let the browser
            // reserve space before the image loads.
            $image_html = '<img src="' . esc_url($this->card_image_url($image)) . '" alt="' . esc_attr($ev['name'] ?? '') . '" loading="lazy" decoding="async" width="640" height="360">';
        } else {
            $image_html = '<div class="card-image-placeholder"><span class="venue-icon">&#127908;</span><span class="venue-label">' . $venue . '</span></div>';
        }

        $price_html = $this->format_price_html(
            $ev['price_min'] ?? null,
            $ev['price_max'] ?? null,
            $ev['currency'] ?? 'USD',
            $ev['price_source'] ?? ''
        );

        $ticket_url = $ev['ticket_url'] ?? '';
        if ($ticket_url && $track && $redirect_base && $this->is_allowed_ticket_url($ticket_url)) {
            // URL-safe base64 (- and _ instead of + and /, no padding):
            // standard base64 can contain "+", which query-string parsing
            // turns into a space and breaks the redirect.
            $ticket_link = esc_url($redirect_base . rtrim(strtr(base64_encode($ticket_url), '+/', '-_'), '='));
        } else {
            // esc_url (not esc_attr): strips javascript:/data: schemes from
            // untrusted feed URLs, not just attribute-breaking characters.
            $ticket_link = esc_url($ticket_url);
        }

        // rel="sponsored nofollow": these are monetized outbound ticket links
        // (affiliate redirect) — Google requires sponsored/nofollow on paid
        // links, and it stops PageRank leaking to the ticket vendors.
        // Confirmed-free shows with no ticket link (curated open mics) are
        // walk-up events — "Coming Soon" would wrongly imply tickets are
        // pending.
        $is_free_walkup = !$ticket_url && isset($ev['price_min']) && $ev['price_min'] === 0;
        $ticket_html = $ticket_url
            ? '<a class="card-cta" href="' . $ticket_link . '" target="_blank" rel="sponsored nofollow noopener">Get Tickets <span class="arrow">&rarr;</span></a>'
            : ($is_free_walkup
                ? '<span class="card-cta" style="opacity:0.7;cursor:default;">Free &mdash; just show up</span>'
                : '<span class="card-cta" style="opacity:0.5;cursor:default;">Coming Soon</span>');

        // Internal link: if this event matches a published comedian post,
        // render a secondary "More info" link so visitors can read our
        // content instead of bouncing straight to the ticket vendor. This
        // closes the SEO → audience loop that was previously broken.
        $more_info_html = '';
        $matched_post = $this->find_comedian_post_for_event($ev, $manifest_posts);
        if ($matched_post && !empty($matched_post['wpLink'])) {
            $more_info_html = '<a class="card-cta card-cta-secondary" href="'
                . esc_url($matched_post['wpLink']) . '">More info</a>';
        }

        $card = '<article class="event-card">';
        $card .= '<div class="card-image">' . $image_html;
        if ($show_badges) {
            // "manual" is the internal source id for hand-curated mics — the
            // visitor-facing badge reads "curated".
            $source_label = ($ev['source'] ?? '') === 'manual' ? 'curated' : ($ev['source'] ?? '');
            $card .= '<span class="card-source-badge ' . $source . '">' . esc_html($source_label) . '</span>';
        }
        $card .= '<span class="card-status-badge ' . esc_attr($status) . '">' . $status_label . '</span>';
        $card .= '</div>';
        $card .= '<div class="card-body">';
        $card .= '<div class="card-date-time"><span>' . $day . '</span><span class="separator"></span><span>' . $time . '</span>';
        if ($age) {
            $card .= '<span class="separator"></span><span>' . esc_html($age) . '</span>';
        }
        $card .= '</div>';
        $card .= '<h3 class="card-name">' . $name . '</h3>';
        // Venue name links to its /venues/{slug}/ page when one exists
        // (internal links from every event card into the venue pages).
        $venue_page = $this->venue_page_url($ev['venue'] ?? '');
        $venue_html = $venue_page
            ? '<a href="' . esc_url($venue_page) . '">' . $venue . '</a>'
            : $venue;
        $card .= '<div class="card-venue">' . $venue_html . '</div>';
        $card .= '<div class="card-footer"><div class="card-price">' . $price_html . '</div>'
            . $more_info_html . $ticket_html . '</div>';

        // Performer-booking MVP: secondary text-link CTA under the ticket
        // row, only on events flagged eligible at ingest (performer_requests
        // — see config/performer-requests.json). Deliberately quieter than
        // "Get Tickets". Kept in sync with renderCard() in comedy-houston.js;
        // the click handler + modal live there (delegated, so SSR markup
        // works too).
        if (!empty($ev['performer_requests']) && !$this->static_render) {
            $card .= '<div class="card-perform-row"><button type="button" class="card-perform-link"'
                . ' data-event-id="' . esc_attr($ev['id'] ?? '') . '"'
                . ' data-event-name="' . esc_attr($ev['name'] ?? '') . '"'
                . ' data-venue="' . esc_attr($ev['venue'] ?? '') . '"'
                . ' data-event-date="' . esc_attr($ev['date'] ?? '') . '"'
                . ' data-event-time="' . esc_attr($ev['time'] ?? '') . '"'
                . ' data-event-source="' . esc_attr($ev['source'] ?? '') . '"'
                . ' data-open-mic="' . (!empty($ev['is_open_mic']) ? '1' : '') . '"'
                . '>&#127908; Interested in performing?</button></div>';
        }
        $card .= '</div></article>';

        return $card;
    }

    private function format_price_html($min, $max, $currency, $price_source = '') {
        if ($min === null && $max === null) return '<span class="from">Price TBA</span>';
        if (($min === 0 || $min === 0.0) && ($max === 0 || $max === 0.0 || $max === null)) {
            return '<span style="color:var(--success);font-weight:600;">Free</span>';
        }

        $fmt = function ($v) use ($currency) {
            if ($currency === 'USD') return '$' . number_format($v, 0);
            return number_format($v, 0) . ' ' . $currency;
        };

        // price_source "page" = scraped from the ticket page, where the
        // displayed number includes fees (unlike API face values). Label it
        // honestly instead of pretending it's face value.
        $fees_note = ($price_source === 'page') ? ' <span class="from">incl. fees</span>' : '';

        if ($min !== null && $max !== null && $min != $max) {
            return '<span class="from">From</span> ' . $fmt($min) . '&ndash;' . $fmt($max) . $fees_note;
        }
        if ($min !== null) {
            return '<span class="from">From</span> ' . $fmt($min) . $fees_note;
        }
        return '<span class="from">Up to</span> ' . $fmt($max) . $fees_note;
    }

    private function format_date_label($date_str) {
        $today = $this->houston_date('Y-m-d');
        $tomorrow = $this->houston_date('Y-m-d', '+1 day');

        if ($date_str === $today) return 'Tonight';
        if ($date_str === $tomorrow) return 'Tomorrow';

        $ts = strtotime($date_str . ' 12:00:00');
        $days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
        $months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

        $diff = (int) round((strtotime($date_str . ' 12:00:00') - strtotime($today . ' 12:00:00')) / 86400);
        $dow_idx = (int) date('w', $ts);
        $month_idx = (int) date('n', $ts) - 1;
        $day_num = (int) date('j', $ts);

        $prefix = '';
        if ($diff >= 2 && $diff <= 6) {
            $prefix = 'This ';
        } elseif ($diff >= 7 && $diff <= 13) {
            $prefix = 'Next ';
        }

        return $prefix . $days[$dow_idx] . ' &mdash; ' . $months[$month_idx] . ' ' . $day_num;
    }

    /**
     * Generate JSON-LD structured data for events (Google rich results).
     *
     * Emits an ItemList of Event items with the full set of Google-recommended
     * fields: TZ-aware startDate/endDate, performer, organizer, location with
     * streetAddress, offers.validFrom, image, description. Google uses these
     * to surface events in the "events near you" carousel and in per-comedian
     * knowledge panels.
     */
    private function render_jsonld($events) {
        if (empty($events)) return '';

        $schema_events = array_slice($events, 0, 50);

        $items = [];
        $pos = 1;
        foreach ($schema_events as $ev) {
            $venue_name = $ev['venue'] ?? 'Houston Venue';

            // Start/end dates with proper America/Chicago offset (DST-aware).
            // PHP's DateTime handles DST transitions automatically when you
            // construct with a DateTimeZone, so the offset flips between -06:00
            // (CST) and -05:00 (CDT) based on the event's actual date.
            $start_date = $this->build_iso_datetime($ev['date'] ?? '', $ev['time'] ?? '', '19:00');
            $end_date   = $this->build_iso_datetime($ev['date'] ?? '', $ev['time'] ?? '', '19:00', 120);

            // Location with street address from the venue map (falls back to
            // Houston/TX when the venue isn't in the map).
            $address = $this->venue_address($venue_name);

            $event_item = [
                '@type' => 'Event',
                'name' => $ev['name'] ?? 'Comedy Show',
                'startDate' => $start_date,
                'endDate' => $end_date,
                'eventAttendanceMode' => 'https://schema.org/OfflineEventAttendanceMode',
                'eventStatus' => $this->map_status_schema($ev['status'] ?? 'on_sale'),
                'location' => [
                    '@type' => 'Place',
                    'name' => $venue_name,
                    'address' => $address,
                ],
                'organizer' => [
                    '@type' => 'Organization',
                    'name' => $venue_name,
                ],
            ];

            // Performer: a Person node keyed off the headliner extracted from
            // the event title. Lets Google connect the event to each comedian's
            // knowledge graph entity ("Mo Amer upcoming tour dates").
            $performer_name = $this->extract_performer_name($ev['name'] ?? '');
            if ($performer_name) {
                $event_item['performer'] = [
                    '@type' => 'Person',
                    'name' => $performer_name,
                ];
            }

            $event_url = $this->event_schema_url($ev);
            if ($event_url !== '') {
                $event_item['url'] = $event_url;
            }

            if (!empty($ev['image_url'])) {
                $event_item['image'] = $ev['image_url'];
            }

            if (!empty($ev['description'])) {
                $event_item['description'] = mb_substr($ev['description'], 0, 300);
            }

            // Offers. schema.org's `price` is a RECOMMENDED field on Offer,
            // not required — an Offer with just url + availability is valid
            // and still gets the ticket URL into structured data (Google may
            // flag the missing price as a warning, never an error). So: emit
            // an Offer whenever there's a ticket URL, and add the price
            // fields only when the price is actually known (including 0 for
            // free shows). We never fabricate a price.
            //
            // …and never on a show that has already started. The weekend
            // filter deliberately keeps Friday and Saturday shows visible
            // through Sunday so a Sunday visitor sees the whole weekend —
            // which means /this-weekend/ carries past events for two days
            // out of seven. Advertising InStock on those is the same GSC
            // error the dated post pages had.
            $event_started = strtotime($start_date) !== false && strtotime($start_date) < time();
            if (!empty($ev['ticket_url']) && !$event_started) {
                $offer = [
                    '@type' => 'Offer',
                    'url' => $ev['ticket_url'],
                    'availability' => 'https://schema.org/InStock',
                    // validFrom = when tickets went on sale. We don't track the
                    // real on-sale date, so use last_updated as a floor.
                    'validFrom' => !empty($ev['last_updated'])
                        ? $ev['last_updated']
                        : gmdate('Y-m-d\TH:i:s\Z'),
                ];
                if (isset($ev['price_min']) && $ev['price_min'] !== null) {
                    $offer['priceCurrency'] = $ev['currency'] ?? 'USD';
                    // Google's Event guidelines want a `price` field — use
                    // price_min as the canonical price and also mirror it to
                    // lowPrice for range-offer consumers.
                    $offer['price'] = $ev['price_min'];
                    $offer['lowPrice'] = $ev['price_min'];
                    if (isset($ev['price_max']) && $ev['price_max'] !== null) {
                        $offer['highPrice'] = $ev['price_max'];
                    }
                }
                $event_item['offers'] = $offer;
            }

            $items[] = [
                '@type' => 'ListItem',
                'position' => $pos,
                'item' => $event_item,
            ];
            $pos++;
        }

        $schema = [
            '@context' => 'https://schema.org',
            '@type' => 'ItemList',
            'name' => 'Houston Comedy Shows',
            'description' => 'Upcoming comedy shows in Houston, TX',
            'numberOfItems' => count($schema_events),
            'itemListElement' => $items,
        ];

        // JSON_HEX_TAG guards against "</script>" breakout via untrusted event
        // names/descriptions from the Ticketmaster/Eventbrite feeds.
        return '<script type="application/ld+json">' . wp_json_encode($schema, JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT | JSON_HEX_TAG) . '</script>';
    }

    /**
     * Build an ISO-8601 datetime string in America/Chicago (DST-aware).
     * $date       = "YYYY-MM-DD"
     * $time       = "7:30 PM" or "19:30" or "" (if empty, $default_time_24h is used)
     * $default    = "19:00" fallback when no time is known
     * $offset_min = add N minutes (used for endDate = start + 120)
     *
     * Returns e.g. "2026-04-10T19:30:00-05:00" or "" if the date is invalid.
     */
    private function build_iso_datetime($date, $time, $default_time_24h = '19:00', $offset_min = 0) {
        if (empty($date)) return '';
        $time_24h = $this->time_to_24h($time);
        if (!$time_24h) $time_24h = $default_time_24h;

        try {
            $tz = new DateTimeZone('America/Chicago');
            $dt = DateTime::createFromFormat('Y-m-d H:i', $date . ' ' . $time_24h, $tz);
            if (!$dt) return '';
            if ($offset_min !== 0) {
                $dt->modify(sprintf('%+d minutes', $offset_min));
            }
            return $dt->format('c'); // ISO 8601 with offset, e.g. 2026-04-10T19:30:00-05:00
        } catch (Exception $e) {
            return '';
        }
    }

    private function time_to_24h($time_str) {
        if (empty($time_str)) return '';
        $ts = strtotime($time_str);
        if ($ts === false) return '';
        return date('H:i', $ts);
    }

    private function map_status_schema($status) {
        $map = [
            'on_sale' => 'https://schema.org/EventScheduled',
            'off_sale' => 'https://schema.org/EventScheduled',
            'cancelled' => 'https://schema.org/EventCancelled',
            'postponed' => 'https://schema.org/EventPostponed',
            'rescheduled' => 'https://schema.org/EventRescheduled',
        ];
        return $map[$status] ?? 'https://schema.org/EventScheduled';
    }

    /**
     * Venue → PostalAddress lookup.
     *
     * ⚠️ Addresses below are hand-verified against Google Maps. If you add a
     * new venue, look it up first and add it here — Google's event validator
     * will warn about missing streetAddress, which hurts the "events near you"
     * carousel eligibility.
     *
     * Match is case-insensitive, leading/trailing whitespace stripped,
     * punctuation normalized. Unknown venues fall back to city/state only.
     */
    private function venue_address($venue_name) {
        // Registry (config/venues.json fetched from GitHub) wins when it has
        // a street address; the hardcoded map below is the offline fallback.
        $entry = $this->venue_registry_entry($venue_name);
        if ($entry && !empty($entry['address']['street'])) {
            $a = $entry['address'];
            return [
                '@type'           => 'PostalAddress',
                'streetAddress'   => $a['street'],
                'addressLocality' => !empty($a['locality']) ? $a['locality'] : 'Houston',
                'addressRegion'   => !empty($a['region']) ? $a['region'] : 'TX',
                'addressCountry'  => 'US',
            ] + (!empty($a['postal']) ? ['postalCode' => $a['postal']] : []);
        }

        $key = $this->normalize_venue_key($venue_name);

        $map = [
            // Punch Line relocated from 2930 Sage Rd (Galleria) to the
            // GreenStreet complex downtown, in the old House of Blues
            // restaurant space. Verified against punchlinehtx.com/visit.
            'punch line houston' => [
                'street' => '1204 Caroline St',
                'locality' => 'Houston',
                'region' => 'TX',
                'postal' => '77002',
            ],
            'houston improv' => [
                'street' => '7620 Katy Fwy Ste 455',
                'locality' => 'Houston',
                'region' => 'TX',
                'postal' => '77024',
            ],
            'the secret group' => [
                'street' => '2101 Polk St',
                'locality' => 'Houston',
                'region' => 'TX',
                'postal' => '77003',
            ],
            // Rudyard's (the Montrose pub itself) is still at Waugh Dr. The
            // Riot Comedy Club, which used to run upstairs here, has RELOCATED
            // (see below) — keep this key pointed at the pub, not the club.
            'rudyards' => [
                'street' => '2010 Waugh Dr',
                'locality' => 'Houston',
                'region' => 'TX',
                'postal' => '77006',
            ],
            // The Riot Comedy Club relocated from Upstairs at Rudyard's to
            // 1925 Washington Ave (zip owner-verified). This fallback is only
            // used if the config/venues.json registry fetch fails; the registry
            // is the source of truth.
            'the riot comedy club upstairs at rudyards' => [
                'street' => '1925 Washington Ave',
                'locality' => 'Houston',
                'region' => 'TX',
                'postal' => '77007',
            ],
            'the riot comedy club' => [
                'street' => '1925 Washington Ave',
                'locality' => 'Houston',
                'region' => 'TX',
                'postal' => '77007',
            ],
            // The Riot's second location, at GuadalaHARRY's in Conroe.
            'the riot comedy club conroe' => [
                'street' => '219 Simonton St',
                'locality' => 'Conroe',
                'region' => 'TX',
                'postal' => '77301',
            ],
            'the den comedy club' => [
                'street' => '201 Woodard St',
                'locality' => 'Houston',
                'region' => 'TX',
                'postal' => '77009',
            ],
            // TODO: Verify and add The Gordy's street address, plus any other
            // venues that start appearing in events.json. Unknown venues still
            // get a valid (city-only) PostalAddress via the fallback below.
        ];

        $address = [
            '@type' => 'PostalAddress',
            'addressLocality' => 'Houston',
            'addressRegion' => 'TX',
            'addressCountry' => 'US',
        ];

        if (isset($map[$key])) {
            $m = $map[$key];
            $address['streetAddress'] = $m['street'];
            $address['addressLocality'] = $m['locality'];
            $address['addressRegion'] = $m['region'];
            if (!empty($m['postal'])) {
                $address['postalCode'] = $m['postal'];
            }
        }

        return $address;
    }

    private function normalize_venue_key($venue_name) {
        $key = strtolower(trim((string) $venue_name));
        // Drop punctuation and collapse whitespace so "Rudyard's" matches "Rudyards".
        $key = preg_replace('/[^a-z0-9\s]/', '', $key);
        $key = preg_replace('/\s+/', ' ', $key);
        return trim($key);
    }

    /**
     * Pull the headliner name out of an event title for schema.org performer.
     *
     * Handles:
     *   "Mo Amer"                          → "Mo Amer"
     *   "Jaboukie Young-White"             → "Jaboukie Young-White"
     *   "Ali Siddiq: The Domino Effect"    → "Ali Siddiq"
     *   "Andy Huggins & Friends"           → "Andy Huggins"
     *   "Mark Viera Live at Punch Line"    → "Mark Viera"
     *   "Peter Revello Headlines The Riot" → "Peter Revello"
     *   "Open Mic Night"                   → "" (rejected — generic)
     *
     * If the result looks like a generic event name (open mic, showcase,
     * roast battle, etc.) we return "" and the caller skips performer.
     */
    private function extract_performer_name($event_name) {
        if (empty($event_name)) return '';

        $name = trim($event_name);

        // Cut at common separators that introduce tour/show subtitles.
        foreach ([':', ' - ', ' — ', ' – ', ' (', ' feat', ' ft'] as $sep) {
            $pos = stripos($name, $sep);
            if ($pos !== false) {
                $name = trim(substr($name, 0, $pos));
            }
        }

        // Drop everything from "& Friends", "with", "Live at", "Headlines", etc.
        $stop_patterns = [
            '/\s+&\s+Friends\b.*$/i',
            '/\s+\bwith\b.*$/i',
            '/\s+\bLive at\b.*$/i',
            '/\s+\bat the\b.*$/i',
            '/\s+\bat\b\s+[A-Z].*$/',
            '/\s+\bHeadlines\b.*$/i',
            '/\s+\bHeadlining\b.*$/i',
            '/\s+\bPresents\b.*$/i',
            '/\s+\bComedy Tour\b.*$/i',
            '/\s+\bTour\b.*$/i',
        ];
        foreach ($stop_patterns as $pattern) {
            $name = preg_replace($pattern, '', $name);
        }

        $name = trim($name);

        // Reject generic / non-person event names so we don't pollute the
        // performer slot with "Open Mic Night" or "Comedy Showcase".
        $generic = [
            'open mic', 'showcase', 'roast battle', 'comedy night',
            'stand up', 'stand-up', 'karaoke', 'improv jam', 'new talent',
            'comedy show', 'comedy jam',
        ];
        $lower = strtolower($name);
        foreach ($generic as $g) {
            if (strpos($lower, $g) !== false) return '';
        }

        // Require at least two words (a first + last name) and a reasonable
        // length so we don't accept 1-word artist aliases or 200-char blurbs.
        $word_count = str_word_count($name);
        if ($word_count < 2 || strlen($name) > 60) return '';

        return $name;
    }

    // =========================================================================
    // CLICK ANALYTICS HELPERS
    // =========================================================================

    /**
     * Extract a human-readable label from a ticket URL.
     * Turns "https://www.ticketmaster.com/ali-siddiq-domino-effect-tour/event/123"
     * into "Ali Siddiq Domino Effect Tour".
     */
    private function extract_link_label($url) {
        $parsed = wp_parse_url($url);
        $path = $parsed['path'] ?? '';

        // Ticketmaster: /event-name-slug/event/ID or /event-name-slug/event/ID
        if (strpos($url, 'ticketmaster.com') !== false) {
            // Remove leading slash and trailing segments like /event/ID
            $path = trim($path, '/');
            $parts = explode('/', $path);
            // First segment is usually the slug
            $slug = $parts[0] ?? '';
            if ($slug && $slug !== 'event') {
                return ucwords(str_replace('-', ' ', $slug));
            }
        }

        // Eventbrite: /e/event-name-slug-DIGITS
        if (strpos($url, 'eventbrite.com') !== false) {
            $path = trim($path, '/');
            // Remove leading "e/" prefix
            if (strpos($path, 'e/') === 0) {
                $path = substr($path, 2);
            }
            // Remove trailing ticket ID digits
            $slug = preg_replace('/-\d+$/', '', $path);
            if ($slug) {
                return ucwords(str_replace('-', ' ', $slug));
            }
        }

        // Fallback: use the hostname
        return $parsed['host'] ?? $url;
    }

    // =========================================================================
    // ADMIN SETTINGS PAGE
    // =========================================================================

    public function add_settings_page() {
        add_options_page(
            'Comedy Houston Settings',
            'Comedy Houston',
            'manage_options',
            'comedy-houston',
            [$this, 'render_settings_page']
        );
    }

    public function register_settings() {
        register_setting('comedy_houston_group', self::OPTION_KEY, [
            'sanitize_callback' => [$this, 'sanitize_settings'],
        ]);

        // --- Appearance section ---
        add_settings_section(
            'ch_appearance',
            'Appearance',
            function () { echo '<p>Control how the event listings look on your site.</p>'; },
            'comedy-houston'
        );

        add_settings_field('color_scheme', 'Color Scheme', [$this, 'field_color_scheme'], 'comedy-houston', 'ch_appearance');
        add_settings_field('show_source_badges', 'Source Badges', [$this, 'field_show_source_badges'], 'comedy-houston', 'ch_appearance');

        // --- Data Source section ---
        add_settings_section(
            'ch_data',
            'Data Source',
            function () { echo '<p>Where to fetch event data from.</p>'; },
            'comedy-houston'
        );

        add_settings_field('github_user', 'GitHub Username', [$this, 'field_github_user'], 'comedy-houston', 'ch_data');
        add_settings_field('repo', 'GitHub Repo', [$this, 'field_repo'], 'comedy-houston', 'ch_data');

        // --- Affiliate section ---
        add_settings_section(
            'ch_affiliate',
            'Affiliate Tracking',
            function () { echo '<p>Enter your affiliate IDs. "Get Tickets" links will route through your site for click tracking and append your affiliate parameters automatically.</p>'; },
            'comedy-houston'
        );

        add_settings_field('tm_affiliate', 'Ticketmaster Affiliate ID', [$this, 'field_tm_affiliate'], 'comedy-houston', 'ch_affiliate');
        add_settings_field('eb_affiliate', 'Eventbrite Affiliate ID', [$this, 'field_eb_affiliate'], 'comedy-houston', 'ch_affiliate');
        add_settings_field('track_clicks', 'Log Clicks', [$this, 'field_track_clicks'], 'comedy-houston', 'ch_affiliate');

        // --- SEO / Schema section ---
        add_settings_section(
            'ch_seo',
            'SEO & Schema',
            function () { echo '<p>Organization structured data emitted site-wide (skipped automatically if Yoast/Rank Math/AIOSEO/SEOPress is active).</p>'; },
            'comedy-houston'
        );

        add_settings_field('org_name', 'Organization Name', [$this, 'field_org_name'], 'comedy-houston', 'ch_seo');
        add_settings_field('org_logo', 'Organization Logo URL', [$this, 'field_org_logo'], 'comedy-houston', 'ch_seo');
        add_settings_field('org_sameas', 'Social Profiles (sameAs)', [$this, 'field_org_sameas'], 'comedy-houston', 'ch_seo');
    }

    public function sanitize_settings($input) {
        $clean = [];
        $clean['github_user']  = sanitize_text_field($input['github_user'] ?? '');
        $clean['repo']         = sanitize_text_field($input['repo'] ?? '');
        $clean['color_scheme'] = in_array($input['color_scheme'] ?? '', ['dark', 'light', 'auto'], true)
            ? $input['color_scheme'] : 'dark';
        $clean['show_source_badges'] = !empty($input['show_source_badges']) ? '1' : '0';
        $clean['tm_affiliate'] = sanitize_text_field($input['tm_affiliate'] ?? '');
        $clean['eb_affiliate'] = sanitize_text_field($input['eb_affiliate'] ?? '');
        $clean['track_clicks'] = !empty($input['track_clicks']) ? '1' : '0';
        $clean['org_name']     = sanitize_text_field($input['org_name'] ?? '');
        $clean['org_logo']     = esc_url_raw($input['org_logo'] ?? '');
        $clean['org_sameas']   = sanitize_textarea_field($input['org_sameas'] ?? '');
        return $clean;
    }

    // --- Field renderers ---

    public function field_color_scheme() {
        $opts = $this->get_options();
        $val  = $opts['color_scheme'];
        ?>
        <select name="<?php echo self::OPTION_KEY; ?>[color_scheme]">
            <option value="dark"  <?php selected($val, 'dark'); ?>>Dark — Black background, light text</option>
            <option value="light" <?php selected($val, 'light'); ?>>Light — White background, dark text</option>
            <option value="auto"  <?php selected($val, 'auto'); ?>>Auto — Match visitor's system preference</option>
        </select>
        <p class="description">Choose the palette for the event listings. "Auto" uses the visitor's OS dark/light mode setting.</p>
        <?php
    }

    public function field_show_source_badges() {
        $opts = $this->get_options();
        printf(
            '<label><input type="checkbox" name="%s[show_source_badges]" value="1" %s> Show "ticketmaster" / "eventbrite" badge on event cards</label>',
            self::OPTION_KEY, checked($opts['show_source_badges'], '1', false)
        );
        echo '<p class="description">Displays a small source label in the top-right corner of each card image.</p>';
    }

    public function field_github_user() {
        $opts = $this->get_options();
        printf(
            '<input type="text" name="%s[github_user]" value="%s" class="regular-text">',
            self::OPTION_KEY, esc_attr($opts['github_user'])
        );
    }

    public function field_repo() {
        $opts = $this->get_options();
        printf(
            '<input type="text" name="%s[repo]" value="%s" class="regular-text">',
            self::OPTION_KEY, esc_attr($opts['repo'])
        );
    }

    public function field_tm_affiliate() {
        $opts = $this->get_options();
        printf(
            '<input type="text" name="%s[tm_affiliate]" value="%s" class="regular-text" placeholder="e.g. abc123">',
            self::OPTION_KEY, esc_attr($opts['tm_affiliate'])
        );
        echo '<p class="description">Your Ticketmaster affiliate/partner ID. Appended as <code>?at_aid=YOUR_ID</code> to ticket links.</p>';
    }

    public function field_eb_affiliate() {
        $opts = $this->get_options();
        printf(
            '<input type="text" name="%s[eb_affiliate]" value="%s" class="regular-text" placeholder="e.g. xyz789">',
            self::OPTION_KEY, esc_attr($opts['eb_affiliate'])
        );
        echo '<p class="description">Your Eventbrite affiliate ID. Appended as <code>?aff=YOUR_ID</code> to ticket links.</p>';
    }

    public function field_track_clicks() {
        $opts = $this->get_options();
        printf(
            '<label><input type="checkbox" name="%s[track_clicks]" value="1" %s> Record every "Get Tickets" click in the database</label>',
            self::OPTION_KEY, checked($opts['track_clicks'], '1', false)
        );
        echo '<p class="description">Logs timestamp, hashed IP, and destination URL. Useful for analytics.</p>';
    }

    public function field_org_name() {
        $opts = $this->get_options();
        printf(
            '<input type="text" name="%s[org_name]" value="%s" class="regular-text">',
            self::OPTION_KEY, esc_attr($opts['org_name'])
        );
        echo '<p class="description">Used as the Organization <code>name</code> in JSON-LD. Defaults to the site title if empty.</p>';
    }

    public function field_org_logo() {
        $opts = $this->get_options();
        printf(
            '<input type="url" name="%s[org_logo]" value="%s" class="regular-text" placeholder="https://comedyhouston.com/logo.png">',
            self::OPTION_KEY, esc_attr($opts['org_logo'])
        );
        echo '<p class="description">Square logo, at least 112&times;112px. Falls back to the Site Icon if empty.</p>';
    }

    public function field_org_sameas() {
        $opts = $this->get_options();
        printf(
            '<textarea name="%s[org_sameas]" rows="4" class="large-text code" placeholder="https://www.instagram.com/comedyhoustontx/">%s</textarea>',
            self::OPTION_KEY, esc_textarea($opts['org_sameas'])
        );
        echo '<p class="description">One URL per line — Instagram, Facebook, X, YouTube, etc. Emitted as the Organization <code>sameAs</code> array.</p>';
    }

    public function render_settings_page() {
        if (!current_user_can('manage_options')) return;

        // Show click stats summary
        global $wpdb;
        $table = $wpdb->prefix . self::CLICKS_TABLE;
        $total_clicks = 0;
        $clicks_today = 0;
        if ($wpdb->get_var($wpdb->prepare("SHOW TABLES LIKE %s", $table)) === $table) {
            $total_clicks = (int) $wpdb->get_var("SELECT COUNT(*) FROM $table");
            $clicks_today = (int) $wpdb->get_var($wpdb->prepare(
                "SELECT COUNT(*) FROM $table WHERE clicked_at >= %s",
                current_time('Y-m-d') . ' 00:00:00'
            ));
        }
        ?>
        <div class="wrap">
            <h1>Comedy Houston Settings</h1>

            <?php if ($total_clicks > 0 || $clicks_today > 0): ?>
            <div class="notice notice-info" style="padding: 12px;">
                <strong>Click Tracking:</strong>
                <?php echo esc_html($clicks_today); ?> clicks today &middot;
                <?php echo esc_html($total_clicks); ?> total clicks recorded
            </div>

            <?php
            // --- Top 10 Clicked Links: Today ---
            $top_today = $wpdb->get_results($wpdb->prepare(
                "SELECT original_url, COUNT(*) AS click_count
                 FROM $table
                 WHERE clicked_at >= %s
                 GROUP BY original_url
                 ORDER BY click_count DESC
                 LIMIT 10",
                current_time('Y-m-d') . ' 00:00:00'
            ));

            // --- Top 10 Clicked Links: Last 30 Days ---
            $top_30d = $wpdb->get_results($wpdb->prepare(
                "SELECT original_url, COUNT(*) AS click_count
                 FROM $table
                 WHERE clicked_at >= %s
                 GROUP BY original_url
                 ORDER BY click_count DESC
                 LIMIT 10",
                wp_date('Y-m-d', strtotime('-30 days')) . ' 00:00:00'
            ));
            ?>

            <div style="display: flex; gap: 24px; flex-wrap: wrap; margin-top: 12px;">
                <!-- Today's Top Clicks -->
                <div style="flex: 1; min-width: 350px;">
                    <h3 style="margin-top: 0;">Top Clicked Today</h3>
                    <?php if (!empty($top_today)): ?>
                    <table class="widefat striped" style="max-width: 100%;">
                        <thead><tr><th>#</th><th>Show / Link</th><th style="text-align:right;">Clicks</th></tr></thead>
                        <tbody>
                        <?php foreach ($top_today as $i => $row):
                            // Extract a readable label from the URL
                            $label = $this->extract_link_label($row->original_url);
                        ?>
                            <tr>
                                <td><?php echo (int)$i + 1; ?></td>
                                <td>
                                    <strong><?php echo esc_html($label); ?></strong><br>
                                    <a href="<?php echo esc_url($row->original_url); ?>" target="_blank" rel="noopener" style="font-size: 11px; color: #888; word-break: break-all;"><?php echo esc_html($row->original_url); ?></a>
                                </td>
                                <td style="text-align:right; font-weight: 600; font-size: 16px;"><?php echo (int)$row->click_count; ?></td>
                            </tr>
                        <?php endforeach; ?>
                        </tbody>
                    </table>
                    <?php else: ?>
                    <p style="color: #888;">No clicks recorded today yet.</p>
                    <?php endif; ?>
                </div>

                <!-- Last 30 Days Top Clicks -->
                <div style="flex: 1; min-width: 350px;">
                    <h3 style="margin-top: 0;">Top Clicked — Last 30 Days</h3>
                    <?php if (!empty($top_30d)): ?>
                    <table class="widefat striped" style="max-width: 100%;">
                        <thead><tr><th>#</th><th>Show / Link</th><th style="text-align:right;">Clicks</th></tr></thead>
                        <tbody>
                        <?php foreach ($top_30d as $i => $row):
                            $label = $this->extract_link_label($row->original_url);
                        ?>
                            <tr>
                                <td><?php echo (int)$i + 1; ?></td>
                                <td>
                                    <strong><?php echo esc_html($label); ?></strong><br>
                                    <a href="<?php echo esc_url($row->original_url); ?>" target="_blank" rel="noopener" style="font-size: 11px; color: #888; word-break: break-all;"><?php echo esc_html($row->original_url); ?></a>
                                </td>
                                <td style="text-align:right; font-weight: 600; font-size: 16px;"><?php echo (int)$row->click_count; ?></td>
                            </tr>
                        <?php endforeach; ?>
                        </tbody>
                    </table>
                    <?php else: ?>
                    <p style="color: #888;">No clicks in the last 30 days.</p>
                    <?php endif; ?>
                </div>
            </div>

            <?php endif; ?>

            <form method="post" action="options.php">
                <?php
                settings_fields('comedy_houston_group');
                do_settings_sections('comedy-houston');
                submit_button();
                ?>
            </form>

            <hr>
            <h2>Usage</h2>
            <p>Add this shortcode to any page or post:</p>
            <code>[comedy_houston]</code>

            <h3 style="margin-top: 16px;">Shortcode Parameters</h3>
            <table class="widefat" style="max-width: 800px; margin-top: 8px;">
                <thead><tr><th>Parameter</th><th>Values</th><th>Default</th></tr></thead>
                <tbody>
                    <tr><td><code>filter</code></td><td>all, today, tomorrow, weekend, week, month</td><td>all</td></tr>
                    <tr><td><code>max_price</code></td><td>number — only shows with price_min &le; this value (free shows included)</td><td><em>none</em></td></tr>
                    <tr><td><code>venue</code></td><td>venue name string</td><td><em>all venues</em></td></tr>
                    <tr><td><code>source</code></td><td>ticketmaster, eventbrite, standuptix</td><td><em>all sources</em></td></tr>
                    <tr><td><code>title</code></td><td>custom hero title text</td><td>Every Comedy Show in Houston</td></tr>
                    <tr><td><code>theme</code></td><td>dark, light, auto</td><td><em>global setting</em></td></tr>
                    <tr><td><code>show_hero</code></td><td>true, false</td><td>true</td></tr>
                    <tr><td><code>show_controls</code></td><td>true, false</td><td>true</td></tr>
                    <tr><td><code>show_venue_filter</code></td><td>true, false — show/hide the venue dropdown</td><td>true</td></tr>
                    <tr><td><code>show_sort</code></td><td>true, false — show/hide the sort dropdown</td><td>true</td></tr>
                    <tr><td><code>show_open_mic</code></td><td>true, false — include/exclude open-mic events (flagged at ingest via config/open-mics.json)</td><td>true</td></tr>
                    <tr><td><code>type</code></td><td>open_mic (events flagged is_open_mic), free (confirmed $0 shows only)</td><td><em>all types</em></td></tr>
                    <tr><td><code>initial_days</code></td><td>number — initial render window in days for the &ldquo;all&rdquo; view (0 = no cap); a &ldquo;Show all&rdquo; button reveals the rest</td><td>14</td></tr>
                    <tr><td><code>show_footer</code></td><td>true, false</td><td>true</td></tr>
                </tbody>
            </table>

            <h3 style="margin-top: 16px;">Examples</h3>
            <p><strong>Weekend shows (for blog posts):</strong></p>
            <code>[comedy_houston filter="weekend" show_hero="false" show_controls="false" show_footer="false"]</code>
            <p style="margin-top: 8px;"><strong>Free &amp; cheap shows:</strong></p>
            <code>[comedy_houston max_price="10" show_hero="false" show_controls="false" show_footer="false"]</code>
            <p style="margin-top: 8px;"><strong>Specific venue:</strong></p>
            <code>[comedy_houston venue="Houston Improv" show_controls="false"]</code>
            <p style="margin-top: 8px;"><strong>Open mics only (for blog posts):</strong></p>
            <code>[comedy_houston type="open_mic" show_hero="false" show_controls="false" show_footer="false"]</code>
        </div>
        <?php
    }
}

new Comedy_Houston_Plugin();
