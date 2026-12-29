#!/usr/bin/env python3
"""Draw the map on the Houston comedy clubs guide (/venues/).

Writes config/venues-hub-map.html (an inline SVG with the pin links laid over
it) that manage-wp-pages.js drops
into config/venues-hub.html. Freeways, bayous and parks are real OpenStreetMap
geometry; each club is placed from its geocoded street address, so the map is
to scale. Map data (c) OpenStreetMap contributors (ODbL); the page credits it.

The OSM extract is not committed (about 2 MB). To redraw the map, fetch it:

    curl -s --data-urlencode "data@query.txt" \
      https://overpass-api.de/api/interpreter -o osm.json

where query.txt is:

    [out:json][timeout:60][bbox:29.660,-95.520,29.850,-95.235];
    (
      way["highway"="motorway"];
      way["waterway"="river"]["name"~"Buffalo Bayou|White Oak Bayou|Brays Bayou"];
      way["leisure"="park"]["name"~"^(Memorial Park|Hermann Park)$"];
      relation["leisure"="park"]["name"~"^(Memorial Park|Hermann Park)$"];
    );
    out geom;

then run:  python3 scripts/build-venues-map.py path/to/osm.json

To add a club: geocode its address, add a row to CLUBS (badge offset and
label side are hand-placed so labels do not collide), re-run, and look at the
result on a phone-width screen as well as a desktop one. The pin numbers must
match the key, the table order and the section order in venues-hub.html.
"""
import json, math, os, sys, collections

if len(sys.argv) < 2:
    sys.exit("usage: build-venues-map.py path/to/osm.json")
OSM_PATH = sys.argv[1]
OUT_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "config", "venues-hub-map.html")
L0, L1 = -95.505, -95.250          # west, east
LAT0, LAT1 = 29.668, 29.848        # south, north
W = 800
SX = W / (L1 - L0)
SY = SX / math.cos(math.radians(29.76))
H = round((LAT1 - LAT0) * SY)

def P(lon, lat):
    return ((lon - L0) * SX, (LAT1 - lat) * SY)

def dp(pts, tol):
    """Douglas-Peucker."""
    if len(pts) < 3:
        return pts
    (x1, y1), (x2, y2) = pts[0], pts[-1]
    dx, dy = x2 - x1, y2 - y1
    n2 = dx * dx + dy * dy
    best, idx = 0, 0
    for i in range(1, len(pts) - 1):
        px, py = pts[i]
        t = 0 if n2 == 0 else max(0, min(1, ((px - x1) * dx + (py - y1) * dy) / n2))
        d = math.hypot(px - (x1 + t * dx), py - (y1 + t * dy))  # distance to the segment, not the infinite line
        if d > best:
            best, idx = d, i
    if best <= tol:
        return [pts[0], pts[-1]]
    return dp(pts[: idx + 1], tol)[:-1] + dp(pts[idx:], tol)

def densify(pts, step=2.0):
    out = []
    for (x1, y1), (x2, y2) in zip(pts, pts[1:]):
        n = max(1, int(math.hypot(x2 - x1, y2 - y1) / step))
        for i in range(n):
            out.append((x1 + (x2 - x1) * i / n, y1 + (y2 - y1) * i / n))
    out.append(pts[-1])
    return out

def stitch(ways, tol=5.0):
    """Join ways end to end so a freeway is a few long lines, not 200 stubs."""
    ways = [list(w) for w in ways]
    changed = True
    while changed:
        changed = False
        for i in range(len(ways)):
            for j in range(len(ways)):
                if i == j or not ways[i] or not ways[j]:
                    continue
                a, b = ways[i], ways[j]
                d = lambda p, q: math.hypot(p[0] - q[0], p[1] - q[1])
                if d(a[-1], b[0]) < tol:
                    ways[i] = a + b[1:]
                elif d(a[-1], b[-1]) < tol:
                    ways[i] = a + b[::-1][1:]
                elif d(a[0], b[-1]) < tol:
                    ways[i] = b + a[1:]
                elif d(a[0], b[0]) < tol:
                    ways[i] = b[::-1] + a[1:]
                else:
                    continue
                ways[j] = []
                changed = True
        ways = [w for w in ways if w]
    return ways

def path_d(ways, tol=0.9, min_len=3):
    parts = []
    for w in ways:
        w = dp(w, tol)
        length = sum(math.hypot(b[0] - a[0], b[1] - a[1]) for a, b in zip(w, w[1:]))
        if length < min_len:
            continue
        parts.append("M" + "L".join(f"{round(x)},{round(y)}" for x, y in w))
    return "".join(parts)

els = json.load(open(OSM_PATH))["elements"]
ROADS = {
    "I 610": "loop",
    "I 10;US 90": "i10", "I 10": "i10",
    "I 45": "i45",
    "I 69;US 59": "i69", "US 59": "i69",
    "US 290": "us290",
    "TX 288": "tx288",
}
roads = collections.defaultdict(list)
water = collections.defaultdict(list)
parks = {}
for e in els:
    t = e.get("tags", {})
    if e["type"] == "way" and t.get("highway") == "motorway":
        key = ROADS.get(t.get("ref", ""))
        if key:
            roads[key].append([P(n["lon"], n["lat"]) for n in e["geometry"]])
    elif e["type"] == "way" and t.get("waterway") == "river":
        if t.get("name") in ("Buffalo Bayou", "White Oak Bayou", "Brays Bayou"):
            water[t["name"]].append([P(n["lon"], n["lat"]) for n in e["geometry"]])
    elif t.get("leisure") == "park":
        if e["type"] == "way":
            parks[t["name"]] = [[P(n["lon"], n["lat"]) for n in e["geometry"]]]
        else:
            parks[t["name"]] = [[P(n["lon"], n["lat"]) for n in m["geometry"]] for m in e["members"] if m.get("role") == "outer" and "geometry" in m]

road_d, road_pts = {}, {}
for key, ways in roads.items():
    kept = stitch(ways, tol=1.5)
    road_d[key] = path_d(kept)
    road_pts[key] = [p for w in kept for p in densify(w, 4)]
water_d = {k: path_d(stitch(v), tol=1.2) for k, v in water.items()}
def ring_d(ring, tol=1.5):
    h = len(ring) // 2
    pts = dp(ring[: h + 1], tol)[:-1] + dp(ring[h:], tol)
    return "M" + "L".join(f"{round(x)},{round(y)}" for x, y in pts) + "Z"
park_d = {k: "".join(ring_d(ring) for ring in stitch(v) if len(ring) > 3) for k, v in parks.items()}

def on_road(key, tx, ty):
    return min(road_pts[key], key=lambda p: (p[0] - tx) ** 2 + (p[1] - ty) ** 2)

CLUBS = [  # n, name, anchor id, lon, lat, badge offset (dx, dy), label anchor, label offset
    (1, "Houston Improv", "houston-improv", -95.4677283, 29.7848274, (0, 0), "middle", (0, -24)),
    (2, "Punch Line", "punch-line-houston", -95.3639653, 29.7538517, (-30, 34), "end", (-20, 5)),
    (3, "The Secret Group", "the-secret-group", -95.3569155, 29.7490243, (36, 28), "start", (20, 5)),
    (4, "The Riot", "the-riot-comedy-club", -95.3781459, 29.7676591, (0, 0), "end", (-20, 5)),
    (5, "The Den", "the-den-comedy-club", -95.3695290, 29.8108740, (0, 0), "start", (20, 5)),
    (6, "The Pink Flamingo", "the-pink-flamingo-comedy-club", -95.3616686, 29.7604210, (44, -22), "start", (20, 5)),
]

FULL = {1: "Houston Improv", 2: "Punch Line Houston", 3: "The Secret Group", 4: "The Riot Comedy Club", 5: "The Den Comedy Club", 6: "The Pink Flamingo Comedy Club"}
o = []
A = o.append
A(f'<svg class="chm-svg" viewBox="0 0 {W} {H}" xmlns="http://www.w3.org/2000/svg" role="img" aria-labelledby="chm-t chm-d">')
A('<title id="chm-t">Map of Houston comedy clubs</title>')
A('<desc id="chm-d">Houston Improv sits on the Katy Freeway just west of the 610 Loop. Punch Line Houston is downtown, The Secret Group is in EaDo, The Pink Flamingo Comedy Club is also downtown, The Riot Comedy Club is on Washington Avenue and The Den Comedy Club is in Lindale Park north of downtown. The Riot also has a room in Conroe, about 40 miles north on I-45.</desc>')
A('<defs><radialGradient id="chm-glow"><stop offset="0" stop-color="#ff4d6a" stop-opacity=".55"/><stop offset="1" stop-color="#ff4d6a" stop-opacity="0"/></radialGradient>'
  f'<clipPath id="chm-clip"><rect width="{W}" height="{H}" rx="14"/></clipPath></defs>')
A('<g clip-path="url(#chm-clip)">')
A(f'<rect width="{W}" height="{H}" fill="#12121a"/>')
for name, d in park_d.items():
    A(f'<path d="{d}" fill="#1b2a24"/>')
for name, d in water_d.items():
    A(f'<path d="{d}" fill="none" stroke="#5b46c9" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" opacity=".75"/>')
for key in ("us290", "tx288", "i69", "i45", "i10"):
    A(f'<path d="{road_d[key]}" fill="none" stroke="#3b3b52" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>')
A(f'<path d="{road_d["loop"]}" fill="none" stroke="#56566f" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>')

# Freeway shields, placed on the real line nearest a chosen spot.
for key, text, tx, ty in (("loop", "610", 150, 420), ("i10", "10", 250, 228), ("i10", "10", 690, 250), ("i45", "45", 420, 92),
                          ("i45", "45", 560, 470), ("i69", "69", 250, 470), ("i69", "69", 520, 180), ("us290", "290", 60, 120), ("tx288", "288", 430, 560)):
    x, y = on_road(key, tx, ty)
    w = 12 + 7 * len(text)
    A(f'<g class="chm-shield"><rect x="{x - w / 2:.0f}" y="{y - 9:.0f}" width="{w}" height="18" rx="5" fill="#12121a" stroke="#56566f" stroke-width="1.2"/>'
      f'<text x="{x:.0f}" y="{y + 4:.0f}" text-anchor="middle">{text}</text></g>')

# Neighborhood and landmark names (desktop only; hidden on phones by CSS).
for text, lon, lat in (("The Heights", -95.3985, 29.7990), ("Montrose", -95.4010, 29.7345), ("Galleria", -95.4640, 29.7390),
                       ("Memorial Park", -95.4400, 29.7650), ("Med Center", -95.3990, 29.7060),
                       ("Hermann Park", -95.3900, 29.7200)):
    x, y = P(lon, lat)
    A(f'<text class="chm-area" x="{x:.0f}" y="{y:.0f}" text-anchor="middle">{text}</text>')

# Scale bar: 2 miles.
mile = SY / 69.0
A(f'<g class="chm-scale"><path d="M28,{H - 30}v6h{2 * mile:.0f}v-6" fill="none" stroke="#8a8aa3" stroke-width="1.5"/>'
  f'<text x="{28 + mile:.0f}" y="{H - 34}" text-anchor="middle">2 miles</text></g>')
A(f'<g class="chm-north"><path d="M{W - 40},{H - 28}l7,-22l7,22l-7,-5z" fill="#8a8aa3"/><text x="{W - 33}" y="{H - 56}" text-anchor="middle">N</text></g>')

# Pins are plain HTML links laid over the SVG (percent positions), not SVG
# <a> elements: the theme's smooth-scroll script calls href.split() on every
# link, and an SVG link's href is not a string, so it threw on page load.
# HTML pins also stay a readable size on a phone instead of shrinking with
# the map.
pins = []

def pin(n, anchor, label, x, y):
    pins.append(f'<a class="chm-pin" href="#{anchor}" aria-label="{n}. {label}" style="left:{x / W * 100:.2f}%;top:{y / H * 100:.2f}%">{n}</a>')

# Conroe: off the top of the map, up I-45.
cx, cy = on_road("i45", 420, 6)
A(f'<path class="chm-lead" d="M{cx:.0f},4V30"/><path d="M{cx:.0f},2l-7,11h14z" fill="#ff4d6a"/>'
  f'<text class="chm-label" x="{cx + 22:.0f}" y="42">The Riot Conroe</text><text class="chm-sub" x="{cx + 22:.0f}" y="58">40 miles north on I-45</text>')
conroe = (cx, 44)

for n, name, anchor, lon, lat, (bx, by), ta, (lx, ly) in CLUBS:
    x, y = P(lon, lat)
    A(f'<circle cx="{x:.0f}" cy="{y:.0f}" r="46" fill="url(#chm-glow)"/>')
for n, name, anchor, lon, lat, (bx, by), ta, (lx, ly) in CLUBS:
    x, y = P(lon, lat)
    gx, gy = x + bx, y + by
    if bx or by:
        A(f'<path class="chm-lead" d="M{x:.0f},{y:.0f}L{gx:.0f},{gy:.0f}"/><circle class="chm-dot" cx="{x:.0f}" cy="{y:.0f}" r="4"/>')
    lx = 22 if lx > 0 else (-22 if lx < 0 else 0)
    A(f'<text class="chm-label" x="{gx + lx:.0f}" y="{gy + ly:.0f}" text-anchor="{ta}">{name}</text>')
    pin(n, anchor, FULL[n], gx, gy)
pin(7, "the-riot-comedy-club-conroe", "The Riot Comedy Club in Conroe, about 40 miles north on I-45", *conroe)
A('</g></svg>')
svg = '<div class="chm-map">' + "".join(o) + "".join(pins) + "</div>"
open(OUT_PATH, "w").write(svg + "\n")
print("H", H, "bytes", len(svg), {k: len(v) for k, v in road_d.items()}, {k: len(v) for k, v in water_d.items()}, {k: len(v) for k, v in park_d.items()})
for n, name, anchor, lon, lat, *_ in CLUBS:
    print(n, name, [round(v) for v in P(lon, lat)])
