/**
 * Helpers for scripts that patch one pack in place (the Delhi GSDL
 * layers): simplify polygons, keep feature bboxes, manage credit lines,
 * and write the pack with its version and index entry kept true.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

export const PACKS = join(dirname(fileURLToPath(import.meta.url)), "../../public/data/packs");
const M_PER_DEG = 111_320;

export const round = (v) => Math.round(v * 1e5) / 1e5;
export const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
export const readPack = (id) => readJson(join(PACKS, `${id}.json`));

/** Douglas–Peucker on one closed ring, tolerance in metres. */
export function simplifyRing(ring, tolM = 5) {
  const kx = Math.cos((ring[0][1] * Math.PI) / 180);
  const tol = tolM / M_PER_DEG;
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

/** Polygon or MultiPolygon, simplified; counts vertices in `stats`. */
export function simplifyGeometry(geom, stats = { in: 0, out: 0 }, tolM = 5) {
  const poly = (rings) => {
    const out = rings.map((r) => simplifyRing(r, tolM));
    stats.in += rings.reduce((n, r) => n + r.length, 0);
    stats.out += out.reduce((n, r) => n + r.length, 0);
    return out;
  };
  if (geom.type === "Polygon") return { type: "Polygon", coordinates: poly(geom.coordinates) };
  if (geom.type === "MultiPolygon") return { type: "MultiPolygon", coordinates: geom.coordinates.map(poly) };
  throw new Error(`unexpected geometry ${geom.type}`);
}

export function bboxOf(geom) {
  let b = [Infinity, Infinity, -Infinity, -Infinity];
  const walk = (c) => {
    if (typeof c[0] === "number") {
      b = [Math.min(b[0], c[0]), Math.min(b[1], c[1]), Math.max(b[2], c[0]), Math.max(b[3], c[1])];
    } else c.forEach(walk);
  };
  walk(geom.coordinates);
  return b.map(round);
}

/** Shoelace area of an outer ring in km² — for ordering, not reporting. */
export function areaKm2(geom) {
  const ring = (r) => {
    const kx = Math.cos((r[0][1] * Math.PI) / 180) * M_PER_DEG;
    let s = 0;
    for (let i = 0; i < r.length - 1; i++) {
      s += r[i][0] * kx * r[i + 1][1] * M_PER_DEG - r[i + 1][0] * kx * r[i][1] * M_PER_DEG;
    }
    return Math.abs(s) / 2 / 1e6;
  };
  const polys = geom.type === "Polygon" ? [geom.coordinates] : geom.coordinates;
  return polys.reduce((s, p) => s + ring(p[0]), 0);
}

/**
 * Replace this script's own credit (matched by `mine`) with `text` where it
 * stands, or add it after the first credit; and drop exact duplicates an earlier build
 * left ("place names" was credited twice).
 */
export function setCredit(attribution, mine, text) {
  const parts = [...new Set(String(attribution ?? "").split("; ").filter(Boolean))];
  const at = parts.findIndex((s) => mine.test(s));
  if (at >= 0) parts.splice(at, 1, ...(text ? [text] : []));
  else if (text) parts.splice(Math.min(1, parts.length), 0, text);
  return parts.join("; ");
}

/**
 * Write the pack with a fresh version, and its index entry to match.
 *
 * The pack's bbox is what the app picks a pack by (the smallest one
 * containing the fix), so it is taken from the pack's own features only.
 * Features lent by a neighbouring pack (`properties.borrowed`, e.g. the
 * Ghaziabad and Noida wards inside Delhi's box) are left out of it: they
 * are there for points already inside the box, and must not stretch it
 * over more of the neighbour.
 */
export function writePack(pack) {
  const all = Object.values(pack.layers)
    .flatMap((l) => l?.features ?? [])
    .filter((f) => !f.properties?.borrowed)
    .map((f) => f.bbox)
    .filter(Boolean);
  pack.bbox = [
    Math.min(...all.map((b) => b[0])),
    Math.min(...all.map((b) => b[1])),
    Math.max(...all.map((b) => b[2])),
    Math.max(...all.map((b) => b[3])),
  ].map(round);
  delete pack.version;
  pack.version = createHash("sha256").update(JSON.stringify(pack)).digest("hex").slice(0, 12);
  const out = JSON.stringify(pack);
  writeFileSync(join(PACKS, `${pack.id}.json`), out);

  const index = readJson(join(PACKS, "index.json"));
  const entry = index.packs.find((p) => p.id === pack.id);
  entry.version = pack.version;
  entry.bytes = Buffer.byteLength(out);
  entry.bbox = pack.bbox;
  // the index also credits the roads pack; keep that, mirror the rest
  const roads = String(entry.attribution ?? "").split("; ").filter((s) => /street names/.test(s));
  entry.attribution = [...new Set([...pack.attribution.split("; "), ...roads])].join("; ");
  index.version = createHash("sha256")
    .update(index.packs.map((p) => p.version).join("|"))
    .digest("hex")
    .slice(0, 12);
  writeFileSync(join(PACKS, "index.json"), JSON.stringify(index, null, 1));
  return out.length;
}

/**
 * Fixed-cell grid index (about 5.5 km cells) mapping each cell to the
 * features whose bbox touches it, so a statewide lookup tests a handful
 * of polygons. The same shape build-tn-statewide.mjs writes; the app
 * reads it as pack.grids.<layer> (src/lib/geo/lookup.ts).
 */
export function gridIndex(features, packBbox, cellDeg = 0.05) {
  const [minX, minY, maxX, maxY] = packBbox;
  const cols = Math.max(1, Math.ceil((maxX - minX) / cellDeg));
  const rows = Math.max(1, Math.ceil((maxY - minY) / cellDeg));
  const cells = {};
  features.forEach((f, i) => {
    const [bx0, by0, bx1, by1] = f.bbox;
    const c0 = Math.max(0, Math.floor((bx0 - minX) / cellDeg));
    const c1 = Math.min(cols - 1, Math.floor((bx1 - minX) / cellDeg));
    const r0 = Math.max(0, Math.floor((by0 - minY) / cellDeg));
    const r1 = Math.min(rows - 1, Math.floor((by1 - minY) / cellDeg));
    for (let c = c0; c <= c1; c++) {
      for (let r = r0; r <= r1; r++) (cells[`${c}_${r}`] ??= []).push(i);
    }
  });
  return { cell: cellDeg, minX, minY, cols, rows, cells };
}
