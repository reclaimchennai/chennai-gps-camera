/**
 * Region-pack loader (multi-city coverage).
 *
 * Boundary data ships as bbox-indexed packs (data/packs/index.json).
 * The pack covering the current GPS fix is fetched lazily, cached in
 * IndexedDB, and refreshed when the server publishes a new version —
 * so coverage fixes reach installed users without an app release.
 * The Chennai pilot pack is precached with the app shell, keeping the
 * original fully-offline behavior there.
 *
 * Index order is PRIORITY order: the first bbox containing the fix
 * wins (the Chennai pack outranks the statewide Tamil Nadu pack).
 */
import { kvGet, kvSet } from "../db";
import type { FeatureCollection } from "geojson";

export interface PackLayers {
  ulb: FeatureCollection;
  lo: FeatureCollection;
  traffic: FeatureCollection;
  stations: FeatureCollection;
  /** village panchayats — statewide packs only (TN as of now) */
  villages?: FeatureCollection;
  /** railway stations with their platform envelopes (scripts/build-rail.mjs) */
  rail?: FeatureCollection;
}

/** Fixed-cell spatial index built at pack-build time (gazetteer-style):
 *  ~5.5 km cells → candidate feature indices, so a statewide lookup
 *  tests a handful of polygons instead of scanning all ~15k. */
export interface GridIndex {
  cell: number;
  minX: number;
  minY: number;
  cols: number;
  rows: number;
  cells: Record<string, number[]>;
}

export interface GeoPack {
  id: string;
  name: string;
  attribution: string;
  version: string;
  bbox: number[];
  layers: PackLayers;
  grids?: Record<string, GridIndex>;
}

export interface PackIndexEntry {
  id: string;
  name: string;
  file: string;
  bbox: number[];
  version: string;
  attribution: string;
  /** the street pack (scripts/build-roads.mjs), where there is one */
  roads?: RoadsEntry;
}

export interface PackIndex {
  version: string;
  packs: PackIndexEntry[];
}

let indexCache: PackIndex | null = null;
let indexPromise: Promise<PackIndex | null> | null = null;
let current: GeoPack | null = null;

/** Id of the pack covering the user's position, once one has loaded.
 *  Drives which card languages Settings offers. */
export function currentPackId(): string | null {
  return current?.id ?? null;
}

export async function loadIndex(): Promise<PackIndex | null> {
  if (indexCache) return indexCache;
  indexPromise ??= (async () => {
    try {
      const r = await fetch("/data/packs/index.json", { cache: "no-cache" });
      if (r.ok) {
        const idx = (await r.json()) as PackIndex;
        indexCache = idx;
        void kvSet("packs-index", idx);
        return idx;
      }
    } catch {
      // offline — fall through to the stored copy
    }
    const stored = await kvGet<PackIndex>("packs-index");
    if (stored) indexCache = stored;
    return stored ?? null;
  })();
  const result = await indexPromise;
  indexPromise = null;
  return result;
}

function containsPoint(box: number[], lng: number, lat: number): boolean {
  return lng >= box[0] && lng <= box[2] && lat >= box[1] && lat <= box[3];
}

/**
 * Return the geodata pack covering this location: memory → IndexedDB →
 * network, with a stale-cache fallback when offline. Null when the fix
 * is outside every pack (GPS-only mode).
 */
export async function loadGeodataFor(
  lat: number,
  lng: number
): Promise<GeoPack | null> {
  const idx = await loadIndex();
  if (!idx) return null;
  // The SMALLEST matching bbox wins, not the first listed. City bboxes
  // overlap — Delhi's covers Gurugram, and the statewide Tamil Nadu pack
  // covers Chennai — so first-match made coverage depend on the order of
  // the index. Gurugram resolved to the Delhi pack and found no ward at
  // all; Chennai only worked because it happened to be listed first.
  const area = (b: number[]) => (b[2] - b[0]) * (b[3] - b[1]);
  const entry = idx.packs
    .filter((p) => containsPoint(p.bbox, lng, lat))
    .sort((a, b) => area(a.bbox) - area(b.bbox))[0];
  if (!entry) return null;

  if (current?.id === entry.id && current.version === entry.version) {
    return current;
  }

  const cached = await kvGet<GeoPack>(`pack:${entry.id}`);
  if (cached?.version === entry.version) {
    current = cached;
    return cached;
  }

  try {
    const r = await fetch(`/data/packs/${entry.file}?v=${entry.version}`);
    if (!r.ok) throw new Error(`pack fetch ${r.status}`);
    const pack = (await r.json()) as GeoPack;
    current = pack;
    void kvSet(`pack:${entry.id}`, pack);
    return pack;
  } catch {
    // offline / fetch failed — a stale pack beats no pack
    if (cached) {
      current = cached;
      return cached;
    }
    return null;
  }
}

/** Warm the index (and IDB fallback copy) at boot. */
export function warmGeodata(): void {
  void loadIndex();
}

/**
 * The pack already in memory, if it covers this point — no await.
 *
 * A capture must resolve the jurisdiction for ITS OWN coordinate, at the
 * moment the shutter fires, and it cannot wait on a promise to do it: the
 * shutter path is ~6 ms end to end and nothing may be added to it. The
 * lookup itself is pure local compute against a grid index, so the only
 * asynchronous part is having the pack, and by capture time it has
 * essentially always been loaded by the live tracker.
 *
 * Returns null when the loaded pack does not cover the point (the user
 * has crossed into another pack's area since it loaded), which the caller
 * treats as "cannot attribute this from here" rather than guessing.
 */
export function loadedPackFor(lat: number, lng: number): GeoPack | null {
  if (!current) return null;
  return containsPoint(current.bbox, lng, lat) ? current : null;
}

/**
 * A street pack: one file for a city, or for a state, square tiles that
 * each also hold the roads just past their edges (build-roads.mjs --tile).
 */
export type RoadsEntry =
  | { file: string; version: string; bytes: number; tiles?: undefined }
  | { version: string; tiles: { file: string; version: string; bytes: number; bbox: number[] }[]; file?: undefined };
