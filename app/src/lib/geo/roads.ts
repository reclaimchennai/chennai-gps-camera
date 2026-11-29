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
}

/** Decoded, with a grid of ~550 m cells for lookups. */
interface Loaded {
  pack: RoadPack;
  lines: { name: number; xy: Float64Array }[];
  cells: Map<string, number[]>;
}

const CELL = 0.005;
let loaded: Loaded | null = null;
let loading: Promise<Loaded | null> | null = null;

function decode(pack: RoadPack): Loaded {
  const lines: Loaded["lines"] = [];
  const cells = new Map<string, number[]>();
  for (const w of pack.ways) {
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
    lines.push({ name: w[0], xy });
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
  }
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
      const key = `roads:${entry.id}`;
      const cached = await kvGet<RoadPack>(key);
      if (cached?.version === entry.roads.version) return decode(cached);
      try {
        const r = await fetch(`/data/packs/${entry.roads.file}?v=${entry.roads.version}`);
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
  /** metres from the point to the road's centreline */
  meters: number;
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
  const best = new Map<number, number>();
  for (let dc = -1; dc <= 1; dc++) {
    for (let dr = -1; dr <= 1; dr++) {
      for (const li of L.cells.get(`${c + dc}_${r + dr}`) ?? []) {
        const { name, xy } = L.lines[li];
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
          if (d <= radius && d < (best.get(name) ?? Infinity)) best.set(name, d);
        }
      }
    }
  }
  return [...best.entries()]
    .sort((a, b) => a[1] - b[1])
    .map(([i, meters]) => ({
      name: L.pack.names[i],
      localName: lang === "en" ? undefined : L.pack.local?.[lang]?.[String(i)],
      meters,
    }));
}
