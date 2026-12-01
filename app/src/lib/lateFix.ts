/**
 * Photos taken before the GPS had a fix get their place from the first
 * good fix after them.
 *
 * The shutter never waits for the GPS, so a photo taken in the first
 * seconds after the app opens (or with only a cell-tower estimate) used
 * to keep "GPS: acquiring…" for good: the backfill only ever filled in an
 * address for coordinates the photo already had. Testers reported many.
 *
 * Phone cameras write the last position the phone knew, however old, or
 * none; a fix from where the phone was minutes ago would name the wrong
 * ward here, which is the one mistake this app must not make. So the
 * photo is saved at once and kept raw, and placed only by a fix that
 * could not be far from where it was taken:
 *
 *   accuracy of the fix + seconds between them × how fast the phone
 *   could have moved   ≤ 100 m (what it takes to name a ward)
 *
 * The speed is the fix's own (GPS measures it), or what the fixes around
 * it show, and never less than walking pace. Standing still with a 10 m
 * fix, a photo can be placed up to a minute later; in a moving vehicle,
 * only by a fix of the same moment. The card prints the fix's accuracy
 * with that distance added, and says how many seconds later it was
 * measured. A photo no such fix comes for says "no fix", not
 * "acquiring", and nothing is made up.
 */
import { listMedia, getMedia, putMedia, deleteBlob } from "./db";
import { useLiveStore, useSettingsStore } from "../store";
import { loadGeodataFor } from "./geo/geodata";
import { lookup } from "./geo/lookup";
import { stationAt, stationTitle } from "./geo/rail";
import { latLngToDigipin } from "./geo/digipin";
import { pinNear } from "./geo/addressPins";
import { recompositePhoto } from "./capture";
import { scheduleBackfill } from "./backfill";
import { scheduleDownloads } from "./downloadQueue";
import type { Fix, PhotoRecord, WatermarkData } from "../types";

/** What it takes to name a ward (ATTRIBUTABLE_M in location.ts). */
export const PLACE_M = 100;
/** Slower than anyone moves who is not standing still. */
const WALK_M_S = 1.5;
/** However good the fix, a photo longer ago than this is not placed by
 *  it: at walking pace it is past PLACE_M anyway. */
export const LATE_FIX_MAX_MS = 60_000;
/** After the first fix that could place a photo, wait this long for a
 *  better one before drawing the card again. */
const SETTLE_MS = 3_000;
/** A platform envelope is tens of metres wide (STATION_ACCURACY_M). */
const STATION_M = 60;
/** Unknown accuracy: as good as a network fix claims, not better. */
const UNKNOWN_ACC_M = 50;

/** Does this photo still need a fix that can name its ward? */
export function awaitsFix(data: WatermarkData): boolean {
  if (data.noFix) return false;
  return !data.fix || (data.fix.accuracy != null && data.fix.accuracy > PLACE_M);
}

/** The fixes of the last couple of minutes, oldest first. */
const ring: Fix[] = [];
const RING_MS = 2 * LATE_FIX_MAX_MS;

function remember(fix: Fix | null): void {
  if (!fix) return;
  const last = ring[ring.length - 1];
  if (last && last.timestamp === fix.timestamp && last.lat === fix.lat && last.lng === fix.lng) return;
  ring.push(fix);
  const keep = Date.now() - RING_MS;
  while (ring.length && ring[0].timestamp < keep) ring.shift();
}

function metres(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const kx = 111_320 * Math.cos((a.lat * Math.PI) / 180);
  return Math.hypot((a.lng - b.lng) * kx, (a.lat - b.lat) * 110_574);
}

/** How fast the phone was going at ring[i], as best the fixes tell. */
function speedAt(i: number): number {
  const f = ring[i];
  if (f.speed != null && Number.isFinite(f.speed) && f.speed >= 0) return f.speed;
  // no velocity (a network fix): the distance to a neighbouring fix
  for (const j of [i + 1, i - 1]) {
    const g = ring[j];
    if (!g) continue;
    const dt = Math.abs(g.timestamp - f.timestamp) / 1000;
    if (dt >= 1 && dt <= 15) return metres(f, g) / dt;
  }
  return 0;
}

export interface Placement {
  fix: Fix;
  /** the fix's accuracy plus how far the phone could have gone */
  within: number;
  /** seconds from the photo to the fix */
  afterS: number;
}

/**
 * The best fix to place a photo taken at `at`, if any is good enough and
 * better than the `own` accuracy it already has.
 */
export function placementFor(at: number, own: number, fixes: Fix[] = ring): Placement | null {
  let best: Placement | null = null;
  for (let i = 0; i < fixes.length; i++) {
    const f = fixes[i];
    const dt = Math.abs(f.timestamp - at);
    if (dt > LATE_FIX_MAX_MS) continue;
    const v = Math.max(WALK_M_S, fixes === ring ? speedAt(i) : (f.speed ?? 0));
    const within = (f.accuracy ?? UNKNOWN_ACC_M) + (dt / 1000) * v;
    if (within > PLACE_M || within >= own) continue;
    if (!best || within < best.within) {
      best = { fix: f, within, afterS: Math.max(0, Math.round((f.timestamp - at) / 1000)) };
    }
  }
  return best;
}

/** When each waiting photo first had a fix that could place it. */
const firstSeen = new Map<string, number>();
let timer = 0;
let running = false;
let again = false;

export function scheduleLateFix(delayMs = 0): void {
  window.clearTimeout(timer);
  timer = window.setTimeout(() => void run(), delayMs);
}

export function initLateFix(): void {
  remember(useLiveStore.getState().fix);
  useLiveStore.subscribe((s, prev) => {
    if (s.fix === prev.fix) return;
    // no fix held any more: nothing earlier speaks for where the phone is
    if (!s.fix) ring.length = 0;
    remember(s.fix);
    if (s.fix) scheduleLateFix(0);
  });
  scheduleLateFix(3000); // photos from a session that ended waiting
}

async function run(): Promise<void> {
  if (running) {
    again = true;
    return;
  }
  running = true;
  let waiting = false;
  try {
    const recs = (await listMedia()).filter(
      (m): m is PhotoRecord => m.kind === "photo" && Boolean(m.awaitingFix)
    );
    for (const rec of recs) {
      const own = rec.data.fix ? (rec.data.fix.accuracy ?? 0) : Infinity;
      const got = placementFor(rec.data.timestamp, own);
      const now = Date.now();
      if (got) {
        const seen = firstSeen.get(rec.id) ?? now;
        firstSeen.set(rec.id, seen);
        // a better fix may still come; past the window none can
        if (now - seen < SETTLE_MS && now - rec.data.timestamp < LATE_FIX_MAX_MS) {
          waiting = true;
          continue;
        }
        firstSeen.delete(rec.id);
        await place(rec.id, got);
      } else if (now - rec.data.timestamp > LATE_FIX_MAX_MS) {
        firstSeen.delete(rec.id);
        await giveUp(rec.id);
      } else {
        waiting = true;
      }
    }
  } catch (e) {
    console.warn("late fix", e);
    waiting = true;
  } finally {
    running = false;
  }
  if (again) {
    again = false;
    scheduleLateFix(0);
  } else if (waiting) {
    scheduleLateFix(1000);
  }
}

/** What the photo still wants from the network once it has a place. */
function wantsNetwork(rec: PhotoRecord, data: WatermarkData): boolean {
  const { settings } = useSettingsStore.getState();
  if (!data.fix || settings.geocoder === "off") return false;
  const c = rec.config;
  return (
    (c.fields.address && !data.address) ||
    (c.fields.miniMap && c.onlineMapUpgrade && Boolean(settings.googleApiKey))
  );
}

async function place(id: string, got: Placement): Promise<void> {
  const rec = (await getMedia(id)) as PhotoRecord | undefined;
  if (!rec?.awaitingFix) return;
  const { settings } = useSettingsStore.getState();
  const fix: Fix = { ...got.fix, accuracy: Math.round(got.within) };
  const data: WatermarkData = { ...rec.data, fix, fixAfterS: got.afterS >= 2 ? got.afterS : undefined };
  data.noFix = undefined;

  // the ward and station for this fix, from our own boundaries, as at the
  // shutter (capture.ts jurisdictionFor / stationFor)
  data.jurisdiction = null;
  data.station = undefined;
  try {
    const pack = await loadGeodataFor(fix.lat, fix.lng);
    if (pack) {
      data.jurisdiction = lookup(pack, fix.lat, fix.lng).jurisdiction;
      if ((fix.accuracy ?? Infinity) <= STATION_M) {
        const st = stationAt(pack, fix.lat, fix.lng);
        data.station = st ? stationTitle(st, rec.config.language) : undefined;
      }
    } else {
      data.jurisdiction = { scope: "out" };
    }
  } catch {
    // boundaries unavailable: the card leaves the rows off rather than
    // guess, as at the shutter
  }
  data.digipin = rec.config.fields.digipin ? (latLngToDigipin(fix.lat, fix.lng) ?? undefined) : undefined;
  data.mockLocation = rec.data.mockLocation || useLiveStore.getState().mockLocation || undefined;

  // an address the photographer chose for this spot, else the one for
  // this fix — looked up by the backfill; an approximate fix's address
  // is for somewhere else
  const pin = pinNear(fix);
  if (pin) {
    data.address = pin.address || undefined;
    data.locality = pin.title;
    data.addressChosen = true;
    data.station = pin.title ? undefined : data.station;
  } else if (settings.geocoder !== "off") {
    data.address = undefined;
    data.locality = undefined;
    data.addressChosen = undefined;
  }

  const updated = await recompositePhoto(rec, data);
  if (!updated) {
    // no raw frame to draw on: the record at least says where it was
    await putMedia({ ...rec, data, awaitingFix: undefined, backfill: "failed" });
    return;
  }
  const more = wantsNetwork(updated, data);
  await putMedia({ ...updated, awaitingFix: undefined, backfill: more ? "pending" : "done", hasRaw: more });
  if (!more) await deleteBlob(id, "raw");
  window.dispatchEvent(new CustomEvent("gpscam:media-updated", { detail: { id } }));
  if (more) scheduleBackfill(500);
  scheduleDownloads();
}

async function giveUp(id: string): Promise<void> {
  const rec = (await getMedia(id)) as PhotoRecord | undefined;
  if (!rec?.awaitingFix) return;
  if (rec.data.fix) {
    // an approximate fix stands, with its warning, as before
    const more = wantsNetwork(rec, rec.data);
    await putMedia({ ...rec, awaitingFix: undefined, backfill: more ? "pending" : "not-needed", hasRaw: more });
    if (more) scheduleBackfill(500);
    else await deleteBlob(id, "raw");
  } else {
    // "acquiring" was true at the press; now it is "no fix"
    const data: WatermarkData = { ...rec.data, noFix: true };
    const updated = await recompositePhoto(rec, data);
    await putMedia({ ...(updated ?? { ...rec, data }), awaitingFix: undefined, backfill: "not-needed", hasRaw: false });
    await deleteBlob(id, "raw");
  }
  window.dispatchEvent(new CustomEvent("gpscam:media-updated", { detail: { id } }));
  scheduleDownloads();
}
