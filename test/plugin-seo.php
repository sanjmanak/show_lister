<?php
/**
 * Unit checks for wordpress/ch-seo.php. No WordPress bootstrap.
 * Run with: php test/plugin-seo.php
 */

require_once dirname(__DIR__) . '/wordpress/ch-seo.php';

$failed = 0;
function check($name, $cond) {
    global $failed;
    if ($cond) {
        echo "ok  $name\n";
        return;
    }
    $failed++;
    echo "FAIL  $name\n";
}

check(
    'canonical origin is the bare domain',
    ch_canonical_origin() === 'https://comedyhouston.com'
);

check(
    'www URLs rewrite to the bare domain',
    ch_canonicalize_site_url('https://www.comedyhouston.com/comedians/') === 'https://comedyhouston.com/comedians/'
);

check(
    'ticket redirects are detected',
    ch_is_ticket_redirect_url('https://comedyhouston.com/?ch_go=abc') === true
);
check(
    'comedian pages are not ticket redirects',
    ch_is_ticket_redirect_url('https://comedyhouston.com/comedians/godfrey/') === false
);

$tm = 'https://s1.ticketm.net/dam/a/596/943b4cff-7e3c-48b9-9490-203947927596_SOURCE';
check(
    'Ticketmaster SOURCE cards use the 16:9 tablet variant',
    ch_card_image_url($tm, 'https://comedyhouston.com') === 'https://s1.ticketm.net/dam/a/596/943b4cff-7e3c-48b9-9490-203947927596_TABLET_LANDSCAPE_16_9.jpg'
);

$eb = 'https://img.evbuc.com/https%3A%2F%2Fcdn.evbuc.com%2Fimages%2F1%2Foriginal.jpg?s=abc';
$proxied = ch_card_image_url($eb, 'https://comedyhouston.com');
check(
    'Eventbrite cards go through the 640px proxy',
    strpos($proxied, 'https://comedyhouston.com/?ch_img=') === 0 && strpos($proxied, rawurlencode($eb)) !== false
);

check(
    'unknown image hosts are left alone',
    ch_card_image_url('https://example.com/photo.jpg', 'https://comedyhouston.com') === 'https://example.com/photo.jpg'
);

check(
    'current month pages are treated as redirects',
    ch_month_url_redirects('/comedy-shows-houston-january-2027/', '2027-01') === true
);
check(
    'future month pages stay in the sitemap',
    ch_month_url_redirects('/comedy-shows-houston-february-2027/', '2027-01') === false
);
check(
    'dated weekly posts redirect',
    ch_sitemap_path_redirects('/houston-comedy-shows-this-week-2026-08-17/', '2027-01') === true
);

$graph = ch_normalize_jsonld([
    '@graph' => [
        [
            '@type' => ['EntertainmentBusiness', 'Organization'],
            'sameAs' => ['https://www.facebook.com/comedyHouston'],
        ],
        [
            '@type' => 'BreadcrumbList',
            'itemListElement' => [
                [
                    '@type' => 'ListItem',
                    'position' => 1,
                    'item' => ['@id' => 'https://www.comedyhouston.com', 'name' => 'Home'],
                ],
            ],
        ],
        [
            '@type' => 'ProfilePage',
            '@id' => 'https://www.comedyhouston.com/comedians/nikki-glaser/#webpage',
            'isPartOf' => ['@type' => 'WebSite', 'url' => 'https://www.comedyhouston.com/'],
        ],
    ],
]);

$org = $graph['@graph'][0];
$crumb = $graph['@graph'][1]['itemListElement'][0]['item'];
$page = $graph['@graph'][2];

check(
    'Organization sameAs includes Facebook and Instagram',
    in_array('https://www.facebook.com/comedyHouston', $org['sameAs'], true)
    && in_array('https://www.instagram.com/comedyhoustontx/', $org['sameAs'], true)
);
check(
    'Rank Math breadcrumb items get a WebPage @type',
    ($crumb['@type'] ?? '') === 'WebPage'
);
check(
    'breadcrumb @id is canonical',
    ($crumb['@id'] ?? '') === 'https://comedyhouston.com'
);
check(
    'ProfilePage @id no longer collides with Rank Math #webpage',
    ($page['@id'] ?? '') === 'https://comedyhouston.com/comedians/nikki-glaser/#profilepage'
);
check(
    'ProfilePage isPartOf uses the bare domain',
    ($page['isPartOf']['url'] ?? '') === 'https://comedyhouston.com/'
);

if ($failed > 0) {
    fwrite(STDERR, "$failed check(s) failed\n");
    exit(1);
}
echo "All plugin SEO checks passed.\n";
