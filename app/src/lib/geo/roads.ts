/**
 * The road a point is on, from the city's street pack
 * (scripts/build-roads.mjs: OpenStreetMap's named roads).
 *
 * Android's geocoder only ever answers with buildings; this is the one
 * place the app knows which road the person is standing on. Loaded like
 * the boundary packs: memory, then IndexedDB, then the network, and a
 * stale copy offline.
 */
import { kvGet, kvSet } from "../db";
import { loadIndex } from "./geodata";

interface RoadPack {
  id: string;
  version: string;
  bbox: number[];
  names: string[];
  local?: Record<string, Record<string, string>>;
  /** per road: name index, then delta-encoded x, y at 1e-5 degrees */
  ways: number[][];
  /** per road, how wide its class is: 0 residential and lanes, 1
   *  tertiary, 2 secondary, 3 primary and up (packs before v1.54.1 have
   *  none) */
  cls?: number[];
  /** per name index, the other names the road goes by (never printed) */
  alias?: Record<string, string[]>;
}

/**
 * How far from a road's centreline a point still stands on that road, by
 * the road's class. A person on the footpath of a four-lane road is 10 m
 * or more from its centre, and GPS adds a few more: on BB Road in
 * Vyasarpadi a photo 12 m from the line printed the address of a house
 * on a road 1 km away. Lanes keep 10 m, where a person in a lane
 * OpenStreetMap does not have can still be near a mapped one.
 */
export const REACH_M = [10, 15, 18, 22];
/**
 * How far off a street of the name Google gave may be and still show that
 * Google's building is filed under a street that is not here (Paper Mills
 * Road is 1.1 km from the BB Road photo).
 */
export const ELSEWHERE_M = 2_000;
/** Two roads whose mapped points come this close meet: one road, or a junction. */
const TOUCH_M = 30;

/** Decoded, with a grid of ~550 m cells for lookups. */
interface Loaded {
  pack: RoadPack;
  lines: { name: number; reach: number; xy: Float64Array }[];
  cells: Map<string, number[]>;
}

const CELL = 0.005;
let loaded: Loaded | null = null;
let loading: Promise<Loaded | null> | null = null;

function decode(pack: RoadPack): Loaded {
  const lines: Loaded["lines"] = [];
  const cells = new Map<string, number[]>();
  pack.ways.forEach((w, wi) => {
    const xy = new Float64Array(w.length - 1);
    let x = 0;
    let y = 0;
    for (let i = 1; i + 1 < w.length; i += 2) {
      x += w[i];
      y += w[i + 1];
      xy[i - 1] = x / 1e5;
      xy[i] = y / 1e5;
    }
    const li = lines.length;
    lines.push({ name: w[0], reach: REACH_M[pack.cls?.[wi] ?? 0] ?? REACH_M[0], xy });
    // every cell a segment's box touches (segments are short in a city)
    const seen = new Set<string>();
    for (let k = 0; k + 3 < xy.length; k += 2) {
      const c0 = Math.floor(Math.min(xy[k], xy[k + 2]) / CELL);
      const c1 = Math.floor(Math.max(xy[k], xy[k + 2]) / CELL);
      const r0 = Math.floor(Math.min(xy[k + 1], xy[k + 3]) / CELL);
      const r1 = Math.floor(Math.max(xy[k + 1], xy[k + 3]) / CELL);
      for (let c = c0; c <= c1; c++) {
        for (let r = r0; r <= r1; r++) {
          const key = `${c}_${r}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const list = cells.get(key);
          if (list) list.push(li);
          else cells.set(key, [li]);
        }
      }
    }
  });
  return { pack, lines, cells };
}

/** The street pack for this point, if its city has one. */
async function roadsFor(lat: number, lng: number): Promise<Loaded | null> {
  if (loaded && inBox(loaded.pack.bbox, lat, lng)) return loaded;
  loading ??= (async () => {
    try {
      const idx = await loadIndex();
      const area = (b: number[]) => (b[2] - b[0]) * (b[3] - b[1]);
      const entry = idx?.packs
        .filter((p) => p.roads && inBox(p.bbox, lat, lng))
        .sort((a, b) => area(a.bbox) - area(b.bbox))[0];
      if (!entry?.roads) return null;
      // a state's pack comes in tiles: the one this point is in
      const part = entry.roads.tiles ? entry.roads.tiles.find((t) => inBox(t.bbox, lat, lng)) : entry.roads;
      if (!part) return null;
      const key = entry.roads.tiles ? `roads:${entry.id}:${part.file}` : `roads:${entry.id}`;
      const cached = await kvGet<RoadPack>(key);
      if (cached?.version === part.version) return decode(cached);
      try {
        const r = await fetch(`/data/packs/${part.file}?v=${part.version}`);
        if (!r.ok) throw new Error(`roads ${r.status}`);
        const pack = (await r.json()) as RoadPack;
        void kvSet(key, pack);
        return decode(pack);
      } catch {
        return cached ? decode(cached) : null;
      }
    } catch {
      return null;
    }
  })();
  const got = await loading;
  loading = null;
  if (got) loaded = got;
  return got && inBox(got.pack.bbox, lat, lng) ? got : null;
}

function inBox(b: number[], lat: number, lng: number): boolean {
  return lng >= b[0] && lng <= b[2] && lat >= b[1] && lat <= b[3];
}

export interface RoadHere {
  /** OpenStreetMap's name */
  name: string;
  /** the name in the card's language, where OSM has one */
  localName?: string;
  /** other names it goes by: old, alternative, its highway number */
  aliases?: string[];
  /** metres from the point to the road's centreline */
  meters: number;
  /** up to how many metres from the centreline counts as on this road
   *  (REACH_M, by its class); streetLine's ON_ROAD_M when not given */
  reach?: number;
}

/**
 * The named roads nearest this point, nearest first, one entry per
 * name, within `radius` metres. Empty when the city has no street pack.
 */
export async function roadsNear(
  lat: number,
  lng: number,
  lang: string,
  radius = 30
): Promise<RoadHere[]> {
  const L = await roadsFor(lat, lng);
  if (!L) return [];
  const kx = 111_320 * Math.cos((lat * Math.PI) / 180);
  const ky = 110_574;
  const c = Math.floor(lng / CELL);
  const r = Math.floor(lat / CELL);
  const best = new Map<number, { d: number; reach: number }>();
  for (let dc = -1; dc <= 1; dc++) {
    for (let dr = -1; dr <= 1; dr++) {
      for (const li of L.cells.get(`${c + dc}_${r + dr}`) ?? []) {
        const { name, reach, xy } = L.lines[li];
        for (let k = 0; k + 3 < xy.length; k += 2) {
          const ax = (xy[k] - lng) * kx;
          const ay = (xy[k + 1] - lat) * ky;
          const bx = (xy[k + 2] - lng) * kx;
          const by = (xy[k + 3] - lat) * ky;
          const dx = bx - ax;
          const dy = by - ay;
          const len = dx * dx + dy * dy;
          const t = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
          const d = Math.hypot(ax + t * dx, ay + t * dy);
          const had = best.get(name);
          if (d <= radius && (!had || d < had.d)) best.set(name, { d, reach: Math.max(reach, had?.reach ?? 0) });
          else if (had && d <= radius) had.reach = Math.max(had.reach, reach);
        }
      }
    }
  }
  return [...best.entries()]
    .sort((a, b) => a[1].d - b[1].d)
    .map(([i, { d, reach }]) => ({
      name: L.pack.names[i],
      localName: lang === "en" ? undefined : L.pack.local?.[lang]?.[String(i)],
      aliases: L.pack.alias?.[String(i)],
      meters: d,
      reach,
    }));
}

/**
 * Is a road called `street` mapped within `radius` metres of this point,
 * away from the road called `apart` (never within TOUCH_M of it)? Google
 * gives some roads a name OpenStreetMap uses for the next stretch
 * ("Velachery Main Rd" for Major Mukund Varadharajan Salai): that one
 * touches the road the photo is on, so it is the same road, not another.
 * Only from a street pack already loaded by roadsNear(); false otherwise.
 * `same` compares names (streetLine's sameStreet, passed in so this file
 * does not depend on it).
 */
export function mappedApart(
  lat: number,
  lng: number,
  street: string,
  apart: string,
  same: (a: string, b: string) => boolean,
  radius = ELSEWHERE_M
): boolean {
  const L = loaded;
  if (!L || !inBox(L.pack.bbox, lat, lng)) return false;
  const wanted = new Set<number>();
  L.pack.names.forEach((n, i) => {
    if (same(street, n) || (L.pack.alias?.[String(i)] ?? []).some((a) => same(street, a))) wanted.add(i);
  });
  const own = L.pack.names.indexOf(apart);
  wanted.delete(own);
  if (!wanted.size) return false;
  const kx = 111_320 * Math.cos((lat * Math.PI) / 180);
  const ky = 110_574;
  const span = Math.ceil(radius / (CELL * ky));
  const c = Math.floor(lng / CELL);
  const r = Math.floor(lat / CELL);
  const theirs: number[] = [];
  const ours: number[] = [];
  const seen = new Set<number>();
  for (let dc = -span; dc <= span; dc++) {
    for (let dr = -span; dr <= span; dr++) {
      for (const li of L.cells.get(`${c + dc}_${r + dr}`) ?? []) {
        if (seen.has(li)) continue;
        seen.add(li);
        const { name, xy } = L.lines[li];
        const into = wanted.has(name) ? theirs : name === own ? ours : null;
        if (!into) continue;
        for (let k = 0; k + 1 < xy.length; k += 2) {
          if (Math.hypot((xy[k] - lng) * kx, (xy[k + 1] - lat) * ky) <= radius) into.push(xy[k], xy[k + 1]);
        }
      }
    }
  }
  if (!theirs.length) return false;
  for (let i = 0; i < theirs.length; i += 2) {
    for (let j = 0; j < ours.length; j += 2) {
      if (Math.hypot((theirs[i] - ours[j]) * kx, (theirs[i + 1] - ours[j + 1]) * ky) <= TOUCH_M) return false;
    }
  }
  return true;
}
