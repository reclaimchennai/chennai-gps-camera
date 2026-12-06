#!/usr/bin/env node
/**
 * Delhi's police jurisdictions into the Delhi pack: law-and-order station
 * areas (`lo`) and traffic circles (`traffic`), the way Chennai and
 * Bengaluru already carry theirs, so a photo's card names the police
 * station and the traffic unit for the spot.
 *
 * Source: Geospatial Delhi Limited (GSDL), Govt of NCT of Delhi, ArcGIS
 * REST, fetched 6 Dec 2026 and prepared by the maps project
 * (maps-site/incoming/delhi_traffic_gis, copied to
 * ~/projects/police/delhi-gsdl-2026-12-06 with its source/ manifest):
 *   - lo_police_stations.geojson: Delhi_Police/Delhi_Police layer 2, the
 *     180 PS_BOUNDARY areas, with sub-division, district and range
 *   - traffic_circles.geojson: Administrative_Boundary/traffic_circle_boundary,
 *     50 circles. Delhi Traffic Police works in circles, not stations; the
 *     circle is the unit a traffic complaint goes to. Names as the Delhi
 *     Traffic Police site gives them ("Kamla Market Circle").
 *
 * Only names and the police hierarchy ship. The prepared files also carry
 * station addresses and phones from MapmyIndia and officer contacts from
 * the Delhi Traffic Police site; the owner decided (Dec 2026) to credit
 * GSDL only and leave those out.
 *
 * The rest of the Delhi pack (DataMeet wards, rail, places) is kept as it
 * is: this patches the two layers in place and is re-runnable.
 *
 *   node scripts/add-delhi-police.mjs [sourceDir]
 */
import { join } from "node:path";
import { homedir } from "node:os";
import {
  readJson, readPack, simplifyGeometry, bboxOf, areaKm2, setCredit, writePack,
} from "./lib/pack-edit.mjs";

const SRC = process.argv[2] ?? join(homedir(), "projects/police/delhi-gsdl-2026-12-06/geojson");
const CREDIT = "police boundaries: Geospatial Delhi Limited (GSDL), Govt of NCT of Delhi";

const stats = { in: 0, out: 0 };
function layer(file, props) {
  const fc = readJson(join(SRC, file));
  const features = fc.features.map((f) => {
    if (f.geometry.type !== "Polygon") throw new Error(`${file}: ${f.geometry.type}, expected Polygon`);
    const geometry = simplifyGeometry(f.geometry, stats);
    return { type: "Feature", bbox: bboxOf(geometry), properties: props(f.properties), geometry };
  });
  // the few overlaps in the source are slivers of about 0.2 ha; there the
  // smaller area answers first, which is the more specific claim
  features.sort((a, b) => areaKm2(a.geometry) - areaKm2(b.geometry));
  return { type: "FeatureCollection", features };
}

/**
 * GSDL's names, title-cased upstream, with their abbreviations run
 * together: "D.B.G.Road", "I.P.Estate", "Narela Indl.Area", "Igi Airport".
 * A space after an abbreviation that runs into a word, and IGI in
 * capitals. Spellings such as "Badar Pur" are Delhi Police's own and stay.
 */
const clean = (s) =>
  s == null
    ? undefined
    : String(s)
        .replace(/\.(?=[A-Z][a-z])/g, ". ")
        .replace(/\bIgi\b/g, "IGI")
        .replace(/\s+/g, " ")
        .trim() || undefined;
const lo = layer("lo_police_stations.geojson", (p) => {
  const station = clean(p.station);
  if (!station) throw new Error("a station without a name");
  const out = { station: `${station} PS` };
  // the lookup's L&O line reads ac · dc · zone: sub-division (ACP),
  // district (DCP), range (Joint CP)
  if (clean(p.sub_div)) out.ac = `${clean(p.sub_div)} Sub-Division`;
  if (clean(p.district)) out.dc = `${clean(p.district)} District`;
  if (clean(p.range)) out.zone = `${clean(p.range)} Range`;
  return out;
});
const traffic = layer("traffic_circles.geojson", (p) => {
  const circle = clean(p.circle);
  if (!circle) throw new Error("a circle without a name");
  const out = { station: circle };
  if (clean(p.district)) out.district = `${clean(p.district)} Traffic District`;
  return out;
});

const names = lo.features.map((f) => f.properties.station);
if (new Set(names).size !== names.length) throw new Error("duplicate L&O station names");

const pack = readPack("delhi");
pack.layers.lo = lo;
pack.layers.traffic = traffic;
pack.attribution = setCredit(pack.attribution, /^police boundaries: /, CREDIT);
const bytes = writePack(pack);

console.log(
  `delhi.json: ${lo.features.length} L&O stations, ${traffic.features.length} traffic circles; ` +
    `vertices ${stats.in} -> ${stats.out}; ${(bytes / 1024).toFixed(0)} KB, version ${pack.version}`
);
console.log(`attribution: ${pack.attribution}`);
