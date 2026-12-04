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
 * index entry as `roads`. Compact: a table of names (with Tamil and Hindi
 * names where OSM has them) and, per road, its name's index followed by
 * delta-encoded coordinates at 1e-5 degrees (about a metre).
 *
 *   node scripts/build-roads.mjs chennai [overpass.json]
 *
 * Without a file it asks the public Overpass API for the pack's bbox.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PACKS = join(__dirname, "../public/data/packs");
const [id = "chennai", file] = process.argv.slice(2);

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
const names = [];
const nameIdx = new Map();
const cls = [];
// other names the same road goes by, for recognising Google's name for
// it: OSM's alternative, old, local, official and English names, its
// highway number ("SH55", which Google prints as "SH 55"), and the parts
// of a name like "Anna Salai (Mount Road)". Never printed.
const ALIAS_TAGS = ["alt_name", "old_name", "loc_name", "official_name", "short_name", "name:en", "ref"];
const alias = {};
const local = { ta: {}, hi: {} };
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
  for (const lang of Object.keys(local)) {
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

const pack = {
  id: `${id}-roads`,
  bbox: entry.bbox,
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
const text = JSON.stringify(pack);
const outFile = `${id}-roads.json`;
writeFileSync(join(PACKS, outFile), text);

entry.roads = { file: outFile, version: pack.version, bytes: Buffer.byteLength(text) };
if (!/Street names/.test(entry.attribution ?? "")) {
  entry.attribution = `${entry.attribution}; street names © OpenStreetMap contributors (ODbL)`;
}
writeFileSync(join(PACKS, "index.json"), JSON.stringify(index, null, 1));

const withTa = Object.keys(local.ta).length;
console.log(
  `${outFile}: ${out.length} roads, ${names.length} names (${withTa} with Tamil), ` +
    `${(text.length / 1024).toFixed(0)} KB, version ${pack.version}, OSM ${pack.osmBase}`
);
