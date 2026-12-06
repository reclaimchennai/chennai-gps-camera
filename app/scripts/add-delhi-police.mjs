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
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PACKS = join(__dirname, "../public/data/packs");
const SRC = process.argv[2] ?? join(homedir(), "projects/police/delhi-gsdl-2026-12-06/geojson");
const CREDIT = "police boundaries: Geospatial Delhi Limited (GSDL), Govt of NCT of Delhi";

/** ~5 m: below a phone's own GPS error, and it keeps the pack small. */
const TOL_M = 5;
const M_PER_DEG = 111_320;

const read = (p) => JSON.parse(readFileSync(p, "utf8"));
const round = (v) => Math.round(v * 1e5) / 1e5;

/** Douglas–Peucker on one closed ring, in metres (longitude scaled by latitude). */
function simplifyRing(ring) {
  const kx = Math.cos((ring[0][1] * Math.PI) / 180);
  const tol = TOL_M / M_PER_DEG;
  const keep = new Uint8Array(ring.length);
  keep[0] = keep[ring.length - 1] = 1;
  const stack = [[0, ring.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, ay] = [ring[a][0] * kx, ring[a][1]];
    const [bx, by] = [ring[b][0] * kx, ring[b][1]];
    const dx = bx - ax;
    const dy = by - ay;
    const len = Math.hypot(dx, dy);
    let worst = -1;
    let at = -1;
    for (let i = a + 1; i < b; i++) {
      const px = ring[i][0] * kx - ax;
      const py = ring[i][1] - ay;
      const d = len ? Math.abs(px * dy - py * dx) / len : Math.hypot(px, py);
      if (d > worst) [worst, at] = [d, i];
    }
    if (at >= 0 && worst > tol) {
      keep[at] = 1;
      stack.push([a, at], [at, b]);
    }
  }
  const out = ring.filter((_, i) => keep[i]).map(([x, y]) => [round(x), round(y)]);
  // a closed ring needs four points; a sliver that collapses keeps its original
  return out.length >= 4 ? out : ring.map(([x, y]) => [round(x), round(y)]);
}

function bboxOf(rings) {
  let b = [Infinity, Infinity, -Infinity, -Infinity];
  for (const r of rings)
    for (const [x, y] of r) b = [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)];
  return b.map(round);
}

/** Shoelace area in km², for ordering only. */
function areaKm2(ring) {
  const kx = Math.cos((ring[0][1] * Math.PI) / 180) * M_PER_DEG;
  let s = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    s += ring[i][0] * kx * ring[i + 1][1] * M_PER_DEG - ring[i + 1][0] * kx * ring[i][1] * M_PER_DEG;
  }
  return Math.abs(s) / 2 / 1e6;
}

let vin = 0;
let vout = 0;
function layer(file, props) {
  const fc = read(join(SRC, file));
  const features = fc.features.map((f) => {
    if (f.geometry.type !== "Polygon") throw new Error(`${file}: ${f.geometry.type}, expected Polygon`);
    const rings = f.geometry.coordinates.map(simplifyRing);
    vin += f.geometry.coordinates.reduce((n, r) => n + r.length, 0);
    vout += rings.reduce((n, r) => n + r.length, 0);
    return {
      type: "Feature",
      bbox: bboxOf(rings),
      properties: props(f.properties),
      geometry: { type: "Polygon", coordinates: rings },
    };
  });
  // the few overlaps in the source are slivers of about 0.2 ha; there the
  // smaller area answers first, which is the more specific claim
  features.sort((a, b) => areaKm2(a.geometry.coordinates[0]) - areaKm2(b.geometry.coordinates[0]));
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

const pack = read(join(PACKS, "delhi.json"));
pack.layers.lo = lo;
pack.layers.traffic = traffic;
// pack rectangle: the wards' and the police areas' together
const all = [...pack.layers.ulb.features, ...lo.features, ...traffic.features].map((f) => f.bbox);
pack.bbox = [
  Math.min(...all.map((b) => b[0])),
  Math.min(...all.map((b) => b[1])),
  Math.max(...all.map((b) => b[2])),
  Math.max(...all.map((b) => b[3])),
].map(round);
// "place names" was credited twice by an earlier build
const parts = [...new Set(String(pack.attribution ?? "").split("; ").filter(Boolean))].filter(
  (s) => !/GSDL/.test(s)
);
parts.splice(1, 0, CREDIT);
pack.attribution = parts.join("; ");

delete pack.version;
pack.version = createHash("sha256").update(JSON.stringify(pack)).digest("hex").slice(0, 12);
const out = JSON.stringify(pack);
writeFileSync(join(PACKS, "delhi.json"), out);

const index = read(join(PACKS, "index.json"));
const entry = index.packs.find((p) => p.id === "delhi");
entry.version = pack.version;
entry.bytes = Buffer.byteLength(out);
entry.bbox = pack.bbox;
// the index carries the roads credit as well; keep it, fix the rest
const roads = String(entry.attribution ?? "").split("; ").filter((s) => /street names/.test(s));
entry.attribution = [...parts, ...roads].join("; ");
index.version = createHash("sha256")
  .update(index.packs.map((p) => p.version).join("|"))
  .digest("hex")
  .slice(0, 12);
writeFileSync(join(PACKS, "index.json"), JSON.stringify(index, null, 1));

console.log(
  `delhi.json: ${lo.features.length} L&O stations, ${traffic.features.length} traffic circles; ` +
    `vertices ${vin} -> ${vout}; ${(out.length / 1024).toFixed(0)} KB, version ${pack.version}`
);
console.log(`bbox ${pack.bbox.join(", ")}`);
console.log(`attribution: ${pack.attribution}`);
