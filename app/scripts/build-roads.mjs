#!/usr/bin/env node
/**
 * Build a city's street pack: every named road from OpenStreetMap, so the
 * card can name the road the photo was taken on.
 *
 * Android's geocoder answers with the nearest BUILDINGS Google has
 * addresses for, never with the road at the point. A corner building's
 * address is on the cross street, so photos a few metres apart on one
 * road came out with different street names: in Perambur, four photos on
 * Sundara Perumal Koil Street printed "Chidambaram St" three times and
 * "SRP Koil St N" once, and one on Madhavaram High Road printed no street
 * at all. OpenStreetMap's road lines put every one of them within 5 m of
 * the right road.
 *
 * Output: public/data/packs/<id>-roads.json, referenced from the pack's
 * index entry as `roads`. Compact: a table of names (with Tamil, Hindi,
 * Kannada, Telugu, Marathi and Bengali names where OSM has them) and, per
 * road, its name's index followed by delta-encoded coordinates at 1e-5
 * degrees (about a metre).
 *
 *   node scripts/build-roads.mjs chennai [overpass.json]
 *   node scripts/build-roads.mjs tamilnadu roads.json --tile=0.5
 *
 * A state is too big for one file (Tamil Nadu's named roads are 16 MB), so
 * --tile cuts it into squares of that many degrees, written as
 * <id>-roads-<col>_<row>.json and listed in the index entry's
 * `roads.tiles`. Each tile also holds the roads up to MARGIN past its
 * edges, so a point near an edge still sees the roads across it and the
 * street of Google's answer up to 2 km off (geo/roads.ts ELSEWHERE_M).
 *
 * Without a file it asks the public Overpass API for the pack's bbox.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PACKS = join(__dirname, "../public/data/packs");
const [id = "chennai", file] = process.argv.slice(2).filter((a) => !a.startsWith("--"));

const index = JSON.parse(readFileSync(join(PACKS, "index.json"), "utf8"));
const entry = index.packs.find((p) => p.id === id);
if (!entry) throw new Error(`no pack ${id}`);
const [x0, y0, x1, y1] = entry.bbox;

// roads a car, cycle or person on the street would name; not paths,
// steps, platforms, or the aisles of a car park
const SKIP = "footway|path|steps|cycleway|track|bridleway|corridor|platform|proposed|construction|abandoned|razed";
let osm;
if (file) {
  osm = JSON.parse(readFileSync(file, "utf8"));
} else {
  const q = `[out:json][timeout:240];way["highway"]["name"]["highway"!~"${SKIP}"](${y0},${x0},${y1},${x1});out tags geom;`;
  const r = await fetch("https://overpass-api.de/api/interpreter", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "gpscam-build-roads/1.0" },
    body: `data=${encodeURIComponent(q)}`,
  });
  if (!r.ok) throw new Error(`overpass ${r.status}`);
  osm = await r.json();
}

const skip = new RegExp(`^(${SKIP})$`);
const ways = osm.elements.filter(
  (e) =>
    e.type === "way" &&
    e.tags?.name &&
    !skip.test(e.tags.highway) &&
    !/^(parking_aisle|driveway|drive-through)$/.test(e.tags.service ?? "") &&
    (e.geometry?.length ?? 0) >= 2
);

// how wide a road is, by class: the card counts a point as on a road this
// far from its centreline (geo/roads.ts). 0: lanes and residential
// streets; 1: tertiary; 2: secondary; 3: primary, trunk, motorway.
const CLASS = { tertiary: 1, secondary: 2, primary: 3, trunk: 3, motorway: 3 };
// other names the same road goes by, for recognising Google's name for
// it: OSM's alternative, old, local, official and English names, its
// highway number ("SH55", which Google prints as "SH 55"), and the parts
// of a name like "Anna Salai (Mount Road)". Never printed.
const ALIAS_TAGS = ["alt_name", "old_name", "loc_name", "official_name", "short_name", "name:en", "ref"];
const LANGS = ["ta", "hi", "kn", "te", "mr", "bn"];

function build(ways, bbox, packId) {
  const names = [];
  const nameIdx = new Map();
  const cls = [];
  const alias = {};
  const local = Object.fromEntries(LANGS.map((l) => [l, {}]));
  const out = [];
  for (const w of ways) {
    const n = w.tags.name.trim();
    let i = nameIdx.get(n);
    if (i == null) {
      i = names.length;
      names.push(n);
      nameIdx.set(n, i);
    }
    const also = new Set(alias[i] ?? []);
    for (const t of ALIAS_TAGS) for (const v of (w.tags[t] ?? "").split(";")) if (v.trim()) also.add(v.trim());
    const paren = /^(.*?)\s*\((.*)\)\s*$/.exec(n);
    if (paren) [paren[1], paren[2]].forEach((v) => v.trim() && also.add(v.trim()));
    also.delete(n);
    if (also.size) alias[i] = [...also];
    for (const lang of LANGS) {
      const ln = w.tags[`name:${lang}`]?.trim();
      if (ln && !local[lang][i]) local[lang][i] = ln;
    }
    const arr = [i];
    let px = 0;
    let py = 0;
    for (const p of w.geometry) {
      const x = Math.round(p.lon * 1e5);
      const y = Math.round(p.lat * 1e5);
      arr.push(x - px, y - py);
      px = x;
      py = y;
    }
    out.push(arr);
    cls.push(CLASS[w.tags.highway.replace(/_link$/, "")] ?? 0);
  }
  for (const lang of LANGS) if (!Object.keys(local[lang]).length) delete local[lang];
  const pack = {
    id: packId,
    bbox,
    osmBase: osm.osm3s?.timestamp_osm_base,
    attribution: "Street names © OpenStreetMap contributors (ODbL)",
    names,
    local,
    ways: out,
    // per way, its class (CLASS above); older apps ignore it
    cls,
    // per name index, the road's other names (ALIAS_TAGS); older apps ignore it
    alias,
  };
  pack.version = createHash("sha256").update(JSON.stringify(pack)).digest("hex").slice(0, 12);
  return pack;
}

function write(pack, file) {
  const text = JSON.stringify(pack);
  writeFileSync(join(PACKS, file), text);
  return { file, version: pack.version, bytes: Buffer.byteLength(text) };
}

const tileArg = process.argv.find((a) => a.startsWith("--tile="));
if (tileArg) {
  const T = Number(tileArg.slice(7));
  // past the 2 km Google's street is looked for, and a little more
  const MARGIN = 0.03;
  const r5 = (v) => Math.round(v * 1e5) / 1e5;
  const tiles = [];
  for (let cx = Math.floor(x0 / T); cx * T < x1; cx++) {
    for (let cy = Math.floor(y0 / T); cy * T < y1; cy++) {
      const box = [r5(cx * T), r5(cy * T), r5((cx + 1) * T), r5((cy + 1) * T)];
      const [a0, b0, a1, b1] = [box[0] - MARGIN, box[1] - MARGIN, box[2] + MARGIN, box[3] + MARGIN];
      const inTile = ways.filter((w) => w.geometry.some((p) => p.lon >= a0 && p.lon <= a1 && p.lat >= b0 && p.lat <= b1));
      if (!inTile.length) continue;
      const pack = build(inTile, box, `${id}-roads-${cx}_${cy}`);
      tiles.push({ ...write(pack, `${id}-roads-${cx}_${cy}.json`), bbox: box });
    }
  }
  const version = createHash("sha256").update(tiles.map((t) => t.version).join()).digest("hex").slice(0, 12);
  entry.roads = { version, tiles };
  const bytes = tiles.reduce((a, t) => a + t.bytes, 0);
  console.log(
    `${id}: ${tiles.length} tiles of ${T}°, ${ways.length} roads, ${(bytes / 1024).toFixed(0)} KB in all, ` +
      `largest ${(Math.max(...tiles.map((t) => t.bytes)) / 1024).toFixed(0)} KB, version ${version}`
  );
} else {
  const pack = build(ways, entry.bbox, `${id}-roads`);
  entry.roads = write(pack, `${id}-roads.json`);
  console.log(
    `${entry.roads.file}: ${pack.ways.length} roads, ${pack.names.length} names ` +
      `(${Object.entries(pack.local).map(([l, v]) => `${Object.keys(v).length} ${l}`).join(", ")}), ` +
      `${(entry.roads.bytes / 1024).toFixed(0)} KB, version ${pack.version}, OSM ${pack.osmBase}`
  );
}
if (!/Street names/i.test(entry.attribution ?? "")) {
  entry.attribution = `${entry.attribution}; street names © OpenStreetMap contributors (ODbL)`;
}
writeFileSync(join(PACKS, "index.json"), JSON.stringify(index, null, 1));
