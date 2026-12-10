#!/usr/bin/env node
/**
 * Delhi's MCD wards as they are now: the 2022 delimitation, 250 wards in
 * 12 zones, from Geospatial Delhi Limited (GSDL), Govt of NCT of Delhi.
 *
 * The pack had DataMeet's ward file, which is the 2017 map: 272 wards
 * under the three corporations MCD was split into then. MCD was unified
 * and re-delimited in 2022, so across Delhi the card printed a ward
 * number and name that no longer exist. Khirki Extension read "Ward 162
 * (Hauz Rani)"; it is ward 172, Chirag Delhi. GSDL's layer agrees with an
 * independent copy of the 2022 wards (Vonter/city-officials) at 96% of
 * random points, the rest along boundaries, and on Khirki.
 *
 *   wards: https://gsdl.org.in/arcgis/rest/services/MCD/MCD_Ward_Zone_2022/MapServer/1
 *   zones: https://gsdl.org.in/arcgis/rest/services/MCD/MCD_Ward_Zone_2022/MapServer/0
 *
 * The zone layer lines up with the 2022 wards (249 of 250 sit 98-100% in
 * one zone), so each ward takes the zone most of it lies in. The ward
 * layer's one "ward 0" (7.4 km² near Vasant Vihar, no ward in either
 * source) is left out.
 *
 * NDMC and the Delhi Cantonment are not MCD and were not re-delimited.
 * GSDL publishes only their outlines, which match DataMeet's within 0.4%
 * of area, and DataMeet also has their charges (9 and 8), so those stay.
 * They are ordered after the MCD wards: where DataMeet's charge edges run
 * into a 2022 MCD ward, GSDL's MCD ward answers. GSDL's NDMC and
 * Cantonment outlines go last, body only, for the slivers between.
 *
 * Re-runnable; the rest of the pack (police, rail, places) is kept.
 *
 *   node scripts/add-delhi-wards.mjs
 */
import { existsSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import booleanPointInPolygon from "@turf/boolean-point-in-polygon";
import {
  readJson, readPack, simplifyGeometry, bboxOf, setCredit, writePack,
} from "./lib/pack-edit.mjs";

const CACHE = join(dirname(fileURLToPath(import.meta.url)), ".pack-sources");
const SERVICE = "https://gsdl.org.in/arcgis/rest/services/MCD/MCD_Ward_Zone_2022/MapServer";
const CREDIT =
  "MCD wards (2022) and zones: Geospatial Delhi Limited (GSDL), Govt of NCT of Delhi";
const MCD = "Municipal Corporation of Delhi";
const NDMC = "New Delhi Municipal Council";
const CANTT = "Delhi Cantonment Board";

function fetchLayer(n, name) {
  mkdirSync(CACHE, { recursive: true });
  const path = join(CACHE, `gsdl_mcd_${name}_2022.geojson`);
  if (!existsSync(path)) {
    console.log(`  fetching GSDL ${name} layer`);
    execFileSync("curl", [
      "-sfL", "--max-time", "300", "-o", path,
      `${SERVICE}/${n}/query?where=1%3D1&outFields=*&outSR=4326&f=geojson`,
    ]);
  }
  return readJson(path).features;
}

/** "SIDHARTHA NAGAR" -> "Sidhartha Nagar"; initials ("R.K.") stay upper. */
const titleCase = (s) =>
  String(s ?? "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/(^|[\s(\-/.&])([a-z])/g, (_, p, c) => p + c.toUpperCase())
    // "Phase-Ii" -> "Phase-II"; "Said-Ul-Ajaib" -> "Said-ul-Ajaib"
    .replace(/\b(I{2,3}|Iv|Vi{1,3})\b/gi, (m) => m.toUpperCase())
    .replace(/-Ul-/g, "-ul-");

const ZONES = {
  CENTRAL: "Central",
  "CITY & SADAR": "City SP",
  "CIVIL LINE": "Civil Lines",
  KAROLBAGH: "Karol Bagh",
  KESHAVPURAM: "Keshav Puram",
  NAJAFGARH: "Najafgarh",
  NARELA: "Narela",
  ROHINI: "Rohini",
  "SH NORTH": "Shahdara North",
  "SH SOUTH": "Shahdara South",
  SOUTH: "South",
  WEST: "West",
};

const wardsRaw = fetchLayer(1, "ward");
const zonesRaw = fetchLayer(0, "zone");
const zones = zonesRaw.filter((f) => ZONES[f.properties.WARD_2017_]);
const ndmcOutline = zonesRaw.find((f) => f.properties.LB === "NEW DELHI");
const canttOutline = zonesRaw.find((f) => f.properties.LB === "DELHI CANTT");
if (!ndmcOutline || !canttOutline) throw new Error("GSDL zone layer lacks the NDMC or Cantonment outline");

// the zone each ward mostly lies in, by sampling inside the ward
let seed = 1;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
function zoneOf(ward) {
  const [x0, y0, x1, y1] = bboxOf(ward.geometry);
  const count = {};
  for (let i = 0, n = 0; i < 20000 && n < 80; i++) {
    const p = [x0 + rnd() * (x1 - x0), y0 + rnd() * (y1 - y0)];
    if (!booleanPointInPolygon(p, ward)) continue;
    n++;
    const z = zones.find((zz) => booleanPointInPolygon(p, zz));
    if (z) count[z.properties.WARD_2017_] = (count[z.properties.WARD_2017_] ?? 0) + 1;
  }
  const top = Object.entries(count).sort((a, b) => b[1] - a[1])[0];
  return top ? ZONES[top[0]] : undefined;
}

const stats = { in: 0, out: 0 };
const feature = (geometry, properties) => {
  const g = simplifyGeometry(geometry, stats);
  return { type: "Feature", bbox: bboxOf(g), properties, geometry: g };
};

const mcd = wardsRaw
  .filter((f) => Number(f.properties.Ward_No) > 0)
  .sort((a, b) => a.properties.Ward_No - b.properties.Ward_No)
  .map((f) =>
    feature(f.geometry, {
      corp: MCD,
      city: "Delhi",
      ward: String(f.properties.Ward_No),
      wardName: titleCase(f.properties.WardName),
      zone: zoneOf(f),
      district: "Delhi",
    })
  );
const nums = new Set(mcd.map((f) => f.properties.ward));
if (mcd.length !== 250 || nums.size !== 250) throw new Error(`expected 250 MCD wards, got ${mcd.length} (${nums.size} distinct)`);
const noZone = mcd.filter((f) => !f.properties.zone).map((f) => f.properties.ward);
if (noZone.length) throw new Error(`wards without a zone: ${noZone.join(", ")}`);

const pack = readPack("delhi");
// DataMeet's NDMC and Cantonment charges, as they were; the names tidied
// ("Ndmc Charge 4" -> "NDMC Charge 4")
const charges = pack.layers.ulb.features
  .filter((f) => (f.properties.corp === NDMC || f.properties.corp === CANTT) && !f.properties.outline)
  .map((f) => ({
    ...f,
    properties: {
      ...f.properties,
      wardName: f.properties.wardName?.replace(/^Ndmc\b/, "NDMC"),
    },
  }));
if (charges.length !== 17) throw new Error(`expected 9 NDMC + 8 Cantonment charges, got ${charges.length}`);
const outlines = [
  feature(ndmcOutline.geometry, { corp: NDMC, city: "New Delhi", outline: true }),
  feature(canttOutline.geometry, { corp: CANTT, city: "Delhi", outline: true }),
];

// Uttar Pradesh wards inside Delhi's box (Ghaziabad, Noida, Loni), lent
// by scripts/add-up-pack.mjs: kept, last, so Delhi's own polygons answer
// first along the border
const borrowed = pack.layers.ulb.features.filter((f) => f.properties.borrowed);
pack.layers.ulb = {
  type: "FeatureCollection",
  features: [...mcd, ...charges, ...outlines, ...borrowed],
};
pack.attribution = setCredit(
  pack.attribution.replace(
    /^Ward boundaries from DataMeet Municipal_Spatial_Data/,
    "NDMC and Cantonment charges from DataMeet Municipal_Spatial_Data"
  ),
  /^MCD wards \(2022\)/,
  CREDIT
);
const bytes = writePack(pack);

const byZone = {};
for (const f of mcd) byZone[f.properties.zone] = (byZone[f.properties.zone] ?? 0) + 1;
console.log(
  `delhi.json: ${mcd.length} MCD wards (2022), ${charges.length} NDMC/Cantonment charges, 2 outlines; ` +
    `vertices ${stats.in} -> ${stats.out}; ${(bytes / 1024).toFixed(0)} KB, version ${pack.version}`
);
console.log("wards per zone:", JSON.stringify(byZone));
console.log(`attribution: ${pack.attribution}`);
