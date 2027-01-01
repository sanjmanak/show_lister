<?php
/**
 * Pure SEO helpers for the Comedy Houston plugin.
 *
 * Kept outside the plugin class so unit tests can load them without
 * bootstrapping WordPress. The plugin requires this file on load.
 */

if (!defined('ABSPATH') && PHP_SAPI !== 'cli') {
    exit;
}

/** Canonical public origin. www 301s to the bare domain. */
function ch_canonical_origin() {
    return 'https://comedyhouston.com';
}

/**
 * Rewrite comedyhouston.com URLs onto the canonical bare domain.
 * Leaves every other URL unchanged.
 */
function ch_canonicalize_site_url($url) {
    if (!is_string($url) || $url === '') {
        return $url;
    }
    return preg_replace(
        '#^https?://(?:www\.)?comedyhouston\.com#i',
        ch_canonical_origin(),
        $url
    );
}

/** True when $url is a Comedy Houston ?ch_go= ticket redirect. */
function ch_is_ticket_redirect_url($url) {
    if (!is_string($url) || $url === '') {
        return false;
    }
    $parts = parse_url($url);
    if (!is_array($parts)) {
        return false;
    }
    $query = $parts['query'] ?? '';
    parse_str($query, $params);
    return isset($params['ch_go']);
}

/**
 * Hosts whose card images the plugin may rewrite or proxy.
 * Anything else is left as the original URL.
 */
function ch_card_image_host_allowed($host) {
    $host = strtolower((string) $host);
    $allowed = [
        's1.ticketm.net',
        'img.evbuc.com',
        'cdn.evbuc.com',
        'www.theriothtx.com',
        'theriothtx.com',
        'www.riotconroe.com',
        'riotconroe.com',
        'dont-tell-comedy.mo.cloudinary.net',
    ];
    return in_array($host, $allowed, true);
}

/**
 * Ticketmaster serves a ~640–1024px 16:9 JPEG for the TABLET_LANDSCAPE
 * variant. _SOURCE originals are often multi-megabyte PNGs.
 */
function ch_ticketmaster_card_url($url) {
    if (!is_string($url) || $url === '') {
        return $url;
    }
    if (preg_match('#^(https://s1\.ticketm\.net/dam/[ace]/[^?\s]+)_SOURCE$#i', $url, $m)) {
        return $m[1] . '_TABLET_LANDSCAPE_16_9.jpg';
    }
    return $url;
}

/**
 * Public URL for a listing-card image. Ticketmaster SOURCE files are
 * rewritten to the smaller CDN variant. Other allowlisted remotes go
 * through the plugin's 640px resize proxy when $proxy_base is set.
 */
function ch_card_image_url($url, $proxy_base = '') {
    if (!is_string($url) || $url === '') {
        return $url;
    }
    $rewritten = ch_ticketmaster_card_url($url);
    if ($rewritten !== $url) {
        return $rewritten;
    }
    $host = parse_url($url, PHP_URL_HOST);
    if ($proxy_base !== '' && ch_card_image_host_allowed($host) && stripos($host, 'ticketm.net') === false) {
        return rtrim($proxy_base, '/') . '/?ch_img=' . rawurlencode($url);
    }
    return $url;
}

/**
 * Month number from an English month name, or 0.
 */
function ch_month_number($name) {
    $months = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
    $i = array_search(strtolower((string) $name), $months, true);
    return $i === false ? 0 : $i + 1;
}

/**
 * True when a dated month URL is the current or a past Houston month
 * and therefore 301s to /houston-comedy-shows-this-month/.
 *
 * $houston_ym is "YYYY-MM" in America/Chicago.
 */
function ch_month_url_redirects($path, $houston_ym) {
    if (!is_string($path) || !preg_match('#/comedy-shows-houston-([a-z]+)-(\d{4})/?$#i', $path, $m)) {
        return false;
    }
    $month_num = ch_month_number($m[1]);
    if ($month_num < 1) {
        return false;
    }
    $ym = $m[2] . '-' . str_pad((string) $month_num, 2, '0', STR_PAD_LEFT);
    return $ym <= $houston_ym;
}

/**
 * Paths the plugin 301s. Used to keep those URLs out of the XML sitemap.
 */
function ch_sitemap_path_redirects($path, $houston_ym) {
    if (!is_string($path) || $path === '') {
        return false;
    }
    $trimmed = rtrim($path, '/');
    if ($trimmed === '') {
        $trimmed = '/';
    }
    if (preg_match('#^/houston-comedy-shows-this-week-\d{4}-\d{2}-\d{2}$#', $trimmed)) {
        return true;
    }
    if (ch_month_url_redirects($path, $houston_ym)) {
        return true;
    }
    $legacy = [
        '/open-mics',
        '/every-open-mic-night-houston',
        '/houston-comedy-shows-this-weekend',
    ];
    return in_array($trimmed, $legacy, true);
}

/**
 * Walk a JSON-LD value and rewrite comedyhouston.com URLs, add @type to
 * Rank Math breadcrumb items that only have @id, and ensure Organization
 * sameAs includes the Facebook and Instagram profiles.
 */
function ch_normalize_jsonld($node) {
    $facebook = 'https://www.facebook.com/comedyHouston';
    $instagram = 'https://www.instagram.com/comedyhoustontx/';

    $walk = function ($value) use (&$walk, $facebook, $instagram) {
        if (is_string($value)) {
            return ch_canonicalize_site_url($value);
        }
        if (!is_array($value)) {
            return $value;
        }

        $is_list = array_keys($value) === range(0, count($value) - 1);
        if ($is_list) {
            return array_map($walk, $value);
        }

        foreach ($value as $k => $v) {
            $value[$k] = $walk($v);
        }

        $types = isset($value['@type']) ? (array) $value['@type'] : [];
        $is_org = in_array('Organization', $types, true) || in_array('EntertainmentBusiness', $types, true);
        if ($is_org) {
            $same = [];
            if (!empty($value['sameAs'])) {
                $same = is_array($value['sameAs']) ? $value['sameAs'] : [$value['sameAs']];
            }
            foreach ([$facebook, $instagram] as $profile) {
                $found = false;
                foreach ($same as $existing) {
                    if (is_string($existing) && strcasecmp(rtrim($existing, '/'), rtrim($profile, '/')) === 0) {
                        $found = true;
                        break;
                    }
                }
                if (!$found) {
                    $same[] = $profile;
                }
            }
            $value['sameAs'] = array_values($same);
        }

        if (($value['@type'] ?? '') === 'BreadcrumbList' && !empty($value['itemListElement']) && is_array($value['itemListElement'])) {
            foreach ($value['itemListElement'] as $i => $item) {
                if (!is_array($item)) {
                    continue;
                }
                if (isset($item['item']) && is_array($item['item']) && empty($item['item']['@type'])) {
                    // Rank Math emits item as {@id, name} with no @type.
                    // Google reports that as "Invalid object type for field
                    // <parent_node>" on hierarchical pages.
                    $item['item']['@type'] = 'WebPage';
                }
                if (isset($item['item']) && is_string($item['item'])) {
                    $item['item'] = ch_canonicalize_site_url($item['item']);
                }
                $value['itemListElement'][$i] = $item;
            }
        }

        if (($value['@type'] ?? '') === 'ProfilePage' && isset($value['@id']) && is_string($value['@id'])) {
            // Rank Math already claims #webpage on the same URL. Sharing
            // that @id merges two page types into one node.
            $value['@id'] = preg_replace('/#webpage$/', '#profilepage', $value['@id']);
        }

        return $value;
    };

    return $walk($node);
}
