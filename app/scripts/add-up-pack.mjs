#!/usr/bin/env node
/**
 * Uttar Pradesh: every town and city's wards, and the zones of its
 * Nagar Nigams, as one statewide pack (uttarpradesh.json).
 *
 * WARDS come from the Swachh Bharat Mission (Urban) ward map: 11,843
 * ward polygons for 638 of UP's urban local bodies, drawn and approved
 * by each body's nodal officer (records dated Oct 2021 to Jan 2025).
 * They are compiled into one open layer by ramSeraph/indianopenmaps
 * (DataMeet community, CC0 1.0) and served by bharatlas
 * (bharatlas.com/view/sbm_wards), whose export API this script reads, a
 * band of longitude at a time, into scripts/.pack-sources/.
 *
 * Quality varies by town, and three problems are handled here:
 *  - some towns were redrawn and both versions kept: Bareilly has its
 *    2022 wards and, over a part of the city, the 2024 redraw with new
 *    numbers. Where two of a body's wards cover the same ground (more
 *    than half of one inside the other) the more recently approved one
 *    is kept. Rejected records are dropped; "open" (unapproved) ones
 *    only fill ground no approved ward covers.
 *  - a few records carry another body's code (Saharanpur's wards are
 *    named "Canacona"; Jewar's carry Jahangirpur's census code). The
 *    body's name and type come from scripts/sources/up-ulbs.csv, which
 *    matches each map code to the Local Government Directory (LGD,
 *    lgdirectory.gov.in, via the ramSeraph/opendata daily mirror,
 *    08 Dec 2026) or, where LGD has no census code, to CityFinance
 *    (cityfinance.in) — and keeps the map's own name where the two
 *    disagree, since the map's wards were drawn under that name.
 *  - Noida is an industrial development authority, not a municipality:
 *    its ten map units are not wards, so it is named without a ward.
 *
 * ZONES are not in the map. scripts/sources/up-zones.json carries the
 * zone-wise ward list of each Nagar Nigam for which one was found, with
 * its source, and may rename wards (Kanpur's names are the Nagar Nigam's
 * own list, not the map's spelling).
 *
 * Delhi's pack box reaches over the border into Ghaziabad, Noida and
 * Loni, and the app uses the smallest pack whose box holds the fix — so
 * a photo in Indirapuram would get the Delhi pack and no ward. The UP
 * wards that reach into Delhi's box are copied into the Delhi pack as
 * well, marked `borrowed` (they do not widen its box, and
 * add-delhi-wards.mjs keeps them).
 *
 * Re-runnable; the rest of each pack (places, rail) is kept.
 *
 *   node scripts/add-up-pack.mjs
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import booleanPointInPolygon from "@turf/boolean-point-in-polygon";
import {
  PACKS, readJson, simplifyGeometry, bboxOf, gridIndex, setCredit, writePack,
} from "./lib/pack-edit.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CACHE = join(HERE, ".pack-sources");
const EXPORT = "https://bharatlas.com/api/v1/layers/sbm_wards/export";
const CREDIT =
  "UP ward boundaries: Swachh Bharat Mission (Urban), MoHUA, compiled by DataMeet / ramSeraph indianopenmaps (CC0 1.0) via bharatlas; " +
  "body names: Local Government Directory (LGD) and CityFinance (GODL-India); " +
  "zones: the Nagar Nigams' own ward lists (see scripts/sources/up-zones.json)";
const ID = "uttarpradesh";

// ---- the ward map, a band of longitude at a time --------------------
function fetchBand(lo, hi) {
  mkdirSync(CACHE, { recursive: true });
  const path = join(CACHE, `sbm-up-${lo}.geojson`);
  if (!existsSync(path)) {
    console.log(`  fetching SBM wards, longitude ${lo}–${hi}`);
    const filter = JSON.stringify([{ col: "xmin", kind: "range", min: lo, max: hi }]);
    execFileSync("curl", [
      "-sfL", "--max-time", "600", "-A", "gpscam-build-packs/1.0", "-G", EXPORT,
      "--data-urlencode", "where=statecode=9",
      "--data-urlencode", `filter=${filter}`,
      "--data-urlencode", "format=geojson",
      "-o", path,
    ]);
  }
  return readJson(path).features;
}
const raw = [];
for (const [lo, hi] of [[70, 77], [77, 78], [78, 79], [79, 80], [80, 81], [81, 82], [82, 83], [83, 84], [84, 99]]) {
  raw.push(...fetchBand(lo, hi));
}
if (raw.length < 11800) throw new Error(`expected about 11,843 UP wards, got ${raw.length}`);

// ---- bodies -----------------------------------------------------------
const csv = readFileSync(join(HERE, "sources/up-ulbs.csv"), "utf8").trim().split("\n");
const cols = csv.shift().split(",");
const bodies = new Map(
  csv.map((line) => {
    // no field holds a comma except the last (the map's own name)
    const parts = line.split(",");
    const row = Object.fromEntries(cols.map((c, i) => [c, i === cols.length - 1 ? parts.slice(i).join(",") : parts[i]]));
    return [row.sbm_code, row];
  })
);

const titleCase = (s) =>
  String(s ?? "")
    .toLowerCase()
    .replace(/_/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/(^|[\s(\-/.&])([a-z])/g, (_, p, c) => p + c.toUpperCase())
    .replace(/\b(I{2,3}|Iv|Vi{1,3})\b/gi, (m) => m.toUpperCase());

/** "Jalalabad(Bijnor)" -> ["Jalalabad", "Bijnor"] */
function splitName(name) {
  // "Shahjahanpur_m": CityFinance's marker for a second body of the name
  name = name.replace(/_[a-z]$/i, "");
  const m = /^(.*?)\s*\(([^)]+)\)\s*$/.exec(name);
  return m ? [m[1].trim(), m[2].trim()] : [name.trim(), null];
}

function bodyName(row) {
  const [place] = splitName(row.name);
  switch (row.type) {
    case "corporation": return `${place} Nagar Nigam`;
    case "municipality": return `${place} Nagar Palika Parishad`;
    case "nagar-panchayat": return `${place} Nagar Panchayat`;
    case "cantonment": return `${place} Cantonment Board`;
    case "authority": return `${place} Authority`;
    default: throw new Error(`unknown body type ${row.type}`);
  }
}

const DISTRICT_FIX = { Pryagraj: "Prayagraj", Kheeri: "Lakhimpur Kheri", Bulandshahar: "Bulandshahr", Mahrajganj: "Maharajganj" };
const districtOf = (p, row) => {
  const d = titleCase(p.districtname).trim();
  if (d) return DISTRICT_FIX[d] ?? d;
  const [, paren] = splitName(row.name);
  return paren && !/campierganj|mughalsarai/i.test(paren) ? paren : undefined;
};

// ---- zones --------------------------------------------------------------
const zoneBook = readJson(join(HERE, "sources/up-zones.json"));
const zoneTables = {};
for (const [city, z] of Object.entries(zoneBook)) {
  if (city.startsWith("_")) continue;
  const byWard = {};
  for (const [zone, wards] of Object.entries(z.zones ?? {})) {
    for (const w of wards) {
      if (byWard[w]) throw new Error(`${city}: ward ${w} in two zones`);
      byWard[w] = zone;
    }
  }
  zoneTables[city] = { byWard, names: z.names ?? {}, fixes: z.fixes ?? {}, stale: Boolean(z.stale) };
}

/** "WARD NO 12", "12", "" — a name that is only the number says nothing */
const emptyName = (name, ward) =>
  !name || /^(ward\s*(no\.?)?\s*)?\d+$/i.test(name.trim()) || name.trim() === String(ward);

// ---- de-duplicate within each body -------------------------------------
let seed = 7;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
function samplePoints(f, n = 40) {
  const [x0, y0, x1, y1] = f.bbox;
  const pts = [];
  for (let i = 0; i < 4000 && pts.length < n; i++) {
    const p = [x0 + rnd() * (x1 - x0), y0 + rnd() * (y1 - y0)];
    if (booleanPointInPolygon(p, f)) pts.push(p);
  }
  return pts;
}
const overlaps = (a, b) => a.bbox[0] <= b.bbox[2] && b.bbox[0] <= a.bbox[2] && a.bbox[1] <= b.bbox[3] && b.bbox[1] <= a.bbox[3];

const groups = new Map();
for (const f of raw) {
  const p = f.properties;
  if (p.status === "REJECTED" || !f.geometry) continue;
  if (!groups.has(p.ulbcode)) groups.set(p.ulbcode, []);
  groups.get(p.ulbcode).push({ ...f, bbox: bboxOf(f.geometry) });
}

const stats = { in: 0, out: 0 };
const dropped = { overlap: 0, unknownBody: 0, ambiguous: 0 };
const features = [];
const perCorp = {};
for (const [code, list] of groups) {
  const row = bodies.get(code);
  if (!row) {
    dropped.unknownBody += list.length;
    continue;
  }
  const corp = bodyName(row);
  const [city] = splitName(row.name);
  const zt = row.type === "corporation" ? zoneTables[city] : undefined;
  // approved before open, then the most recently approved first
  list.sort(
    (a, b) =>
      (a.properties.status === "APPROVED" ? 0 : 1) - (b.properties.status === "APPROVED" ? 0 : 1) ||
      (b.properties.updateddate ?? b.properties.createdate ?? 0) - (a.properties.updateddate ?? a.properties.createdate ?? 0)
  );
  // Overlaps inside one body are of three kinds:
  //  - two versions of one ward (same number, or same name renumbered:
  //    Bareilly's "Nagari Parikshit" is 52 in 2022 and 51 in 2024): the
  //    newer is kept;
  //  - one shape uploaded for two different wards (Jhansi's 14 and 25):
  //    nobody can say which number is right, so the shape is kept without
  //    a ward number rather than with a coin-flip;
  //  - a small ward drawn inside a big one (Varanasi's Sunderpur inside
  //    Nevada): both kept, the small one first, so it answers inside its
  //    own outline.
  // the ward number each record stands for, after the zone list's
  // renumbering (Bareilly's 2022 wards carry their pre-2023 numbers)
  for (const f of list) {
    const p = f.properties;
    let w = /^\d+$/.test(String(p.wardcode ?? "").trim()) ? String(Number(p.wardcode)) : undefined;
    const fix = zt?.fixes[`${w}:${titleCase(p.wardname)}`];
    f.ward = fix ?? w;
    // the zone list's own name for the ward, where it gives one
    f.label =
      (f.ward && zt?.names[f.ward]) ||
      titleCase(p.wardname)
        .replace(/\s*,\s*/g, ", ") // "Choudharywara ,ansariyan"
        .replace(/(\S)\(/g, "$1 (") // "Colony(Mohan Colony)"
        // "Kaushambi 72" on ward 72: the number again. Only its own
        // number: "Civil Lines 1" is a name.
        .replace(new RegExp(`([a-z)])\\s*0*${Number(w)}$`, "i"), "$1");
  }
  const wardKey = (f) => f.ward ?? "";
  const nameKey = (f) =>
    emptyName(f.label, f.ward) ? "" : f.label.toLowerCase().replace(/[^a-z]/g, "");
  const kept = [];
  for (const f of list) {
    const pts = samplePoints(f);
    let drop = false;
    for (const k of kept.filter((k) => overlaps(k, f))) {
      const inK = pts.filter((p) => booleanPointInPolygon(p, k)).length / (pts.length || 1);
      if (inK <= 0.5) continue;
      const sameWard =
        !wardKey(f) || !wardKey(k) || wardKey(f) === wardKey(k) ||
        (nameKey(f).length > 3 && nameKey(f) === nameKey(k));
      if (sameWard) {
        drop = true;
        break;
      }
      const kPts = k.pts ?? (k.pts = samplePoints(k));
      const kInF = kPts.filter((p) => booleanPointInPolygon(p, f)).length / (kPts.length || 1);
      if (kInF > 0.9 && inK > 0.9) {
        k.ambiguous = true;
        drop = true;
        break;
      }
    }
    if (drop) dropped.overlap++;
    else kept.push(f);
  }
  // newest first, so a redrawn ward answers where it overlaps an older
  // one; among one upload, the smaller first
  const area = (f) => (f.bbox[2] - f.bbox[0]) * (f.bbox[3] - f.bbox[1]);
  const stamp = (f) => Math.floor((f.properties.updateddate ?? f.properties.createdate ?? 0) / 864e5);
  kept.sort((a, b) => stamp(b) - stamp(a) || area(a) - area(b));
  for (const f of kept) {
    const p = f.properties;
    let ward = f.ward;
    const wardName = f.label;
    if (row.type === "authority") ward = undefined; // Noida's units are not wards
    // the map is an older delimitation than the one in force: its ward
    // numbers would name the wrong ward, so the body is named alone
    if (zt?.stale) ward = undefined;
    if (f.ambiguous) {
      ward = undefined;
      dropped.ambiguous++;
    }
    const props = {
      corp,
      city,
      ward,
      wardName: ward && !emptyName(wardName, ward) ? wardName : undefined,
      zone: ward && zt ? zt.byWard[ward] : undefined,
      kind: row.type,
      district: districtOf(p, row),
    };
    for (const k of Object.keys(props)) if (props[k] === undefined) delete props[k];
    const g = simplifyGeometry(f.geometry, stats);
    features.push({ type: "Feature", bbox: bboxOf(g), properties: props, geometry: g });
    if (row.type === "corporation") {
      const c = (perCorp[city] ??= { wards: new Set(), zoned: 0, records: 0 });
      c.records++;
      if (ward) c.wards.add(ward);
      if (props.zone) c.zoned++;
    }
  }
}

// Bodies first by importance, so a sliver shared with a neighbouring
// body answers to the corporation, then the municipality
const RANK = { corporation: 0, cantonment: 1, municipality: 2, "nagar-panchayat": 3, authority: 4 };
// (stable: each body keeps the order chosen above)
features.sort((a, b) => RANK[a.properties.kind] - RANK[b.properties.kind]);

for (const [city, z] of Object.entries(zoneTables)) {
  const c = perCorp[city];
  if (!c) throw new Error(`zone table for ${city}, but no such corporation in the map`);
  if (z.stale) continue;
  const missing = Object.keys(z.byWard).filter((w) => !c.wards.has(w));
  // a ward can be missing because its shape was shared with another
  // ward's number and left unnumbered (above), or because the map never
  // had it (Ghaziabad's Indirapuram wards); more than a tenth means the
  // zone list and the map disagree
  if (missing.length > Object.keys(z.byWard).length / 10) throw new Error(`${city}: zoned wards missing from the map: ${missing.join(", ")}`);
  if (missing.length) console.log(`  note: ${city} wards ${missing.join(", ")} are zoned but not on the map (or not numbered there)`);
}

// ---- the pack -------------------------------------------------------------
let pack;
const packPath = join(PACKS, `${ID}.json`);
if (existsSync(packPath)) pack = readJson(packPath);
else {
  pack = {
    id: ID,
    name: "Uttar Pradesh (all towns and cities)",
    attribution: "",
    layers: {
      ulb: { type: "FeatureCollection", features: [] },
      lo: { type: "FeatureCollection", features: [] },
      traffic: { type: "FeatureCollection", features: [] },
      stations: { type: "FeatureCollection", features: [] },
    },
  };
}
pack.layers.ulb = { type: "FeatureCollection", features };
const box = [
  Math.min(...features.map((f) => f.bbox[0])),
  Math.min(...features.map((f) => f.bbox[1])),
  Math.max(...features.map((f) => f.bbox[2])),
  Math.max(...features.map((f) => f.bbox[3])),
];
pack.grids = { ulb: gridIndex(features, box) };
pack.attribution = setCredit(pack.attribution, /^UP ward boundaries/, CREDIT);

const index = readJson(join(PACKS, "index.json"));
if (!index.packs.some((p) => p.id === ID)) {
  index.packs.push({ id: ID, name: pack.name, file: `${ID}.json`, bbox: box, version: "", attribution: "" });
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(PACKS, "index.json"), JSON.stringify(index, null, 1));
}
const bytes = writePack(pack);
if (JSON.stringify(pack.bbox) !== JSON.stringify(box)) throw new Error("pack box moved; the grid index would be off");

// ---- lend Delhi the wards that reach into its box -------------------------
const delhi = readJson(join(PACKS, "delhi.json"));
const own = delhi.layers.ulb.features.filter((f) => !f.properties.borrowed);
const db = delhi.bbox;
const lent = features
  .filter((f) => f.bbox[0] <= db[2] && f.bbox[2] >= db[0] && f.bbox[1] <= db[3] && f.bbox[3] >= db[1])
  .map((f) => ({ ...f, properties: { ...f.properties, borrowed: ID } }));
delhi.layers.ulb = { type: "FeatureCollection", features: [...own, ...lent] };
delhi.attribution = setCredit(delhi.attribution, /^UP ward boundaries/, CREDIT.split("; Kanpur")[0]);
const dBytes = writePack(delhi);
if (JSON.stringify(delhi.bbox) !== JSON.stringify(db)) throw new Error("Delhi's box moved");

// ---- report ---------------------------------------------------------------
const kinds = {};
for (const f of features) kinds[f.properties.kind] = (kinds[f.properties.kind] ?? 0) + 1;
console.log(
  `${ID}.json: ${features.length} wards in ${new Set(features.map((f) => f.properties.corp)).size} bodies ` +
    `(${JSON.stringify(kinds)}); dropped ${dropped.overlap} overlapping, ${dropped.unknownBody} unknown body; ${dropped.ambiguous} shapes left unnumbered (two wards' numbers); ` +
    `vertices ${stats.in} -> ${stats.out}; ${(bytes / 1048576).toFixed(1)} MB, version ${pack.version}`
);
for (const [city, c] of Object.entries(perCorp).sort()) {
  console.log(`  ${city}: ${c.records} wards, ${c.wards.size} numbered, ${c.zoned} with a zone`);
}
console.log(`delhi.json: lent ${lent.length} UP wards; ${(dBytes / 1024).toFixed(0)} KB, version ${delhi.version}`);
