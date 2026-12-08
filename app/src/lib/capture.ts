/**
 * Photo capture pipeline (§4 step 3).
 *
 * Everything on the tap→saved path is local: frame grab, watermark
 * composite, EXIF, IndexedDB write. The shutter never waits for the
 * network. The background queue waits a few seconds at most for a fresh
 * fix after a resume and for this photo's own address (settleLocation).
 * Whatever is still missing after that keeps the raw frame, and the
 * backfill queue (backfill.ts) upgrades the photo later.
 */
import { camera } from "./camera";
import {
  nativeCamera,
  readNativeFile,
  readNativeStill,
  type NativeStill,
  type OverlayBand,
} from "./nativeCamera";
import { pinNear } from "./geo/addressPins";
import { renderWatermark, type WatermarkAssets } from "./watermark/render";
import { renderMiniMap } from "./watermark/minimap";
import { renderLocationQr } from "./watermark/qr";
import { sampleNoiseOnce } from "./audio/meter";
import { loadCrest } from "./watermark/crests";
import { ensureCardFont } from "./i18n/languages";
import { resetScriptCache } from "./watermark/signboard";
import { signStyle } from "./watermark/chennaiSign";

/** Emblems for the Chennai plate — resolved once, then handed to the
 *  renderer through `assets` so no draw path depends on load order. */
export async function chennaiSignAssets(
  config: { preset: string },
  data: { jurisdiction?: unknown }
): Promise<Partial<WatermarkAssets>> {
  if (config.preset !== "chennai") return {};
  const style = signStyle(data as never);
  if (!style) return {};
  // fetch only what this board draws — the crest set is ~540 KB and any
  // one user ever sees one of them
  const [gccEmblem, singaraLogo, corpLogo] = await Promise.all([
    loadCrest(style.leftLogo === "gcc" ? "gcc" : null),
    loadCrest(style.centreLogo === "singara" ? "singara" : null),
    loadCrest(
      style.leftLogo && style.leftLogo !== "gcc"
        ? style.leftLogo
        : style.centreLogo && style.centreLogo !== "singara"
          ? style.centreLogo
          : null
    ),
  ]);
  await ensureCardFont("ta", resetScriptCache); // the boards carry Tamil
  return { gccEmblem, singaraLogo, corpLogo };
}
import { writeExif, exifApp1 } from "./exif";
import { saveBlobToDevice, suggestedName } from "./share";
import { canvasToBlob, makeThumbnail, loadImage } from "./img";
import { newId, putBlob, putMedia, getBlob, SavedAsDownload } from "./db";
import { useLiveStore, useSettingsStore } from "../store";
import { physicalRotation } from "./orientation";
import { loadedPackFor } from "./geo/geodata";
import { lookup } from "./geo/lookup";
import { stationAt, stationTitle } from "./geo/rail";
import { isNativeApp } from "./native";
import { freshFix, fixIsFromBeforeResume } from "./location";
import { reverseGeocode } from "./geocode";
import type { PhotoRecord, WatermarkData } from "../types";
import { scheduleBackfill } from "./backfill";
import { awaitsFix, scheduleLateFix } from "./lateFix";
import { scheduleDownloads } from "./downloadQueue";
import { latLngToDigipin } from "./geo/digipin";
import { detectFaces } from "./detect/faces";
import { makeMosaic, blocksFor } from "./editor/shapes";

/** Live address is only baked in if it was resolved near the capture point. */
const ADDRESS_REUSE_METERS = 150;
/**
 * Nearer than this, the viewfinder's address is this photo's address.
 * Further, the queue looks up the photo's own spot. 150 m is a street or
 * two, and the user saw it: the same address carried across a whole
 * walk. The viewfinder refreshes by distance travelled, so it lags behind
 * someone walking.
 */
const ADDRESS_EXACT_METERS = 30;
/** How long a photo's save waits for its own address before the backfill
 *  takes over. Usually a cache hit or a fraction of a second. */
const ADDRESS_WAIT_MS = 4_000;
/** How long a photo taken just after a resume waits for a current fix. */
const FRESH_FIX_WAIT_MS = 10_000;
/**
 * How far a cached JURISDICTION may have been computed from.
 *
 * Far tighter than the address, because it is a different kind of claim.
 * An address 150 m away is imprecise; a ward 150 m away is simply a
 * different ward — scripts/check-location.mjs measures boundaries turning
 * over in as little as 50 m — and it names a police station a complaint
 * gets sent to. This only ever applies as a fallback: normally the
 * capture recomputes the answer for its own coordinate (see below).
 */
const JURISDICTION_REUSE_METERS = 20;
/** A platform envelope is tens of metres wide; a fix looser than this
 *  cannot honestly place someone on one. */
const STATION_ACCURACY_M = 60;

function metersApart(
  a: { lat: number; lng: number },
  b: { lat: number; lng: number }
): number {
  const dLat = (a.lat - b.lat) * 111_320;
  const dLng = (a.lng - b.lng) * 111_320 * Math.cos((a.lat * Math.PI) / 180);
  return Math.hypot(dLat, dLng);
}

function nearEnough(
  a: { lat: number; lng: number },
  b: { lat: number; lng: number }
): boolean {
  return metersApart(a, b) <= ADDRESS_REUSE_METERS;
}

/**
 * The jurisdiction for THIS capture's coordinate.
 *
 * The live tracker's answer is a convenience, not a source of truth: it
 * is computed asynchronously, only when the user has moved 8 m, and it
 * used to be handed to a capture with no record of where it came from. A
 * photo could therefore print its own coordinates beside a ward and a
 * police station resolved somewhere else entirely — and every row agreed
 * with every other row, so nothing on the card revealed it. That is how a
 * shot on Paper Mills Road came out stamped Ward 69 when the coordinate
 * printed underneath it is squarely in Ward 70.
 *
 * So resolve it here, for the exact point being photographed. The pack is
 * already in memory and the lookup is a grid-indexed point-in-polygon, so
 * this costs microseconds and keeps the shutter untouched. The cached
 * answer is used only when the pack is not loaded, and only if it was
 * computed close enough to still be the same ward.
 */
function jurisdictionFor(live: ReturnType<typeof useLiveStore.getState>) {
  const fix = live.fix;
  if (!fix) return null;
  const pack = loadedPackFor(fix.lat, fix.lng);
  if (pack) {
    try {
      return lookup(pack, fix.lat, fix.lng).jurisdiction;
    } catch {
      // fall through to the cached answer
    }
  }
  if (
    live.lookupFor &&
    metersApart(live.lookupFor, fix) <= JURISDICTION_REUSE_METERS
  ) {
    return live.lookupResult?.jurisdiction ?? null;
  }
  // Nothing we can stand behind. The card omits the rows rather than
  // printing a station that may be the wrong one.
  return null;
}

/**
 * The station this capture is at, if any.
 *
 * Same reasoning as jurisdictionFor: resolved here, for this photo's own
 * coordinate, from the pack already in memory — never inherited from a
 * fix the user has already walked away from.
 *
 * Gated on accuracy. A station's platform envelope is tens of metres
 * across, so a fix that cannot place you inside a ward certainly cannot
 * place you on a platform, and naming the wrong station is exactly the
 * kind of confident error this app has been fixing.
 */
function stationFor(
  live: ReturnType<typeof useLiveStore.getState>,
  lang: string
): string | undefined {
  const fix = live.fix;
  if (!fix) return undefined;
  if (fix.accuracy != null && fix.accuracy > STATION_ACCURACY_M) return undefined;
  const pack = loadedPackFor(fix.lat, fix.lng);
  if (!pack) return undefined;
  const st = stationAt(pack, fix.lat, fix.lng);
  return st ? stationTitle(st, lang) : undefined;
}

export function collectWatermarkData(): WatermarkData {
  const live = useLiveStore.getState();
  const { watermark } = useSettingsStore.getState();
  const now = Date.now();
  const addressUsable =
    live.address &&
    live.addressFor &&
    live.fix &&
    nearEnough(live.addressFor, live.fix);
  // An address the photographer chose for this spot beats any lookup —
  // and a station title too, since the choice may be a shop inside it.
  // Only the place NAMES change: coordinates, ward and police stay as
  // measured, and the card says the address was chosen.
  const pin = pinNear(live.fix);
  return {
    fix: live.fix,
    jurisdiction: jurisdictionFor(live),
    station: pin?.title ? undefined : stationFor(live, watermark.language),
    address: pin ? pin.address || (addressUsable ? live.address : undefined) : addressUsable ? live.address : undefined,
    locality: pin?.title ?? (addressUsable ? live.locality : undefined),
    addressChosen: pin ? true : undefined,
    bearing: live.bearing,
    digipin:
      watermark.fields.digipin && live.fix
        ? (latLngToDigipin(live.fix.lat, live.fix.lng) ?? undefined)
        : undefined,
    db: watermark.fields.soundLevel ? (live.db ?? undefined) : undefined,
    dbStats: watermark.fields.soundLevel ? (live.dbStats ?? undefined) : undefined,
    timestamp: now,
    tzOffsetMinutes: new Date(now).getTimezoneOffset(),
    // disclosure only — spoofing is allowed, but a photo made with a mock
    // location must never pass as a genuinely located one
    mockLocation: live.mockLocation || undefined,
    // location turned down: no fix is coming to wait for
    noFix: !live.fix && live.gpsStatus === "denied" ? true : undefined,
  };
}

export async function getProfilePhoto(): Promise<ImageBitmap | null> {
  const { profile } = useSettingsStore.getState();
  if (!profile.hasPhoto) return null;
  const blob = await getBlob("profile", "raw");
  if (!blob) return null;
  try {
    return await createImageBitmap(blob);
  } catch {
    return null;
  }
}

export interface CaptureResult {
  record: PhotoRecord;
  thumb: Blob;
}


/** A grabbed frame plus the world-state snapshot at the shutter moment —
 *  everything the background pipeline needs to finish the photo without
 *  touching the live camera again. */
export interface CaptureJob {
  canvas: HTMLCanvasElement; // raw sensor frame, zoom+mirror already applied
  w: number;
  h: number;
  data: WatermarkData;
  config: import("../types").WatermarkConfig;
  lookupResult: ReturnType<typeof useLiveStore.getState>["lookupResult"];
  liveBlur: boolean;
  wantsDeviceCopy: boolean;
  /**
   * A phone-camera (CameraX) still, still being written: the path of the
   * JPEG. `canvas` is empty until the queue reads it (materialize), so a
   * burst keeps its photos on disk, not decoded in memory. Already upright
   * for how the phone was held and zoomed by the camera itself.
   */
  still?: Promise<NativeStill>;
  /** the upright size the phone-camera still will have, when known at the
   *  press — so its card can be drawn while the camera writes it */
  size?: { w: number; h: number };
  /** mirror a front-camera still to match the mirrored preview */
  mirror?: boolean;
  /** where the address in `data` was looked up, if it came from the
   *  viewfinder's address */
  addressFor?: { lat: number; lng: number } | null;
  /**
   * Taken just after the screen came back on, so the held fix may be the
   * last place the phone was seen. Resolves to the watermark data at the
   * first fix measured after the resume, or at the newest fix to arrive
   * if none was measured in time, or null if no fix arrived at all.
   */
  relocated?: Promise<WatermarkData | null>;
  /**
   * A noise reading still in flight.
   *
   * Photo mode keeps the microphone released, so the level has to be
   * sampled at the shutter — but the reading takes about half a second
   * and the card was stamped within milliseconds of firing it, so the dB
   * never made it into the photo. The frame is still grabbed instantly;
   * the BACKGROUND queue waits for the reading before compositing, which
   * costs the user nothing.
   */
  noise?: Promise<number | null> | null;
}

/**
 * FAST path — sensor only. Grabs the frame, applies zoom/mirror, and
 * snapshots the moment's world-state. Returns immediately so the shutter
 * frees for the next shot; everything else runs in the background queue
 * (processCapture). Also returns a tiny preview for the fly animation.
 */
export async function grabFrame(): Promise<{
  job: CaptureJob;
  preview: string;
  /** the phone camera's viewfinder at the press, for the animation —
   *  arrives a few milliseconds after the shutter is free again */
  previewLater?: Promise<string>;
}> {
  const { watermark: config, settings } = useSettingsStore.getState();
  const live = useLiveStore.getState();
  const data = collectWatermarkData();
  const where = {
    addressFor: live.addressFor,
    // No fix measured since the resume within the wait: still take the
    // newest the phone has heard of, if one came after the press. It can
    // be a position from part-way along the walk, nearer than the held one.
    relocated: fixIsFromBeforeResume()
      ? freshFix(FRESH_FIX_WAIT_MS).then((fix) =>
          fix || useLiveStore.getState().fix !== live.fix ? collectWatermarkData() : null
        )
      : undefined,
  };

  // start the reading BEFORE the frame grab so the two overlap, and hand
  // the promise to the queue rather than waiting on it here
  const noise =
    config.fields.soundLevel && data.db == null && !data.dbStats
      ? sampleNoiseOnce()
      : null;

  // The phone camera: ask for the still and hand its promise to the
  // queue. The request goes out now — with zero shutter lag the camera
  // takes the frame of this press from its ring buffer — and nothing here
  // waits for the file, so the shutter is free again at once.
  if (camera.engine === "native") {
    // The still first. Both requests run on the phone's UI thread in the
    // order they are sent, and reading the viewfinder back for the
    // animation copies the whole preview picture — tens of milliseconds,
    // more on a slower phone — which used to come between the press and
    // the camera being asked. The animation's picture is a few
    // milliseconds later instead, which nobody can see.
    const held = physicalRotation();
    const still = camera.captureNative(held);
    const previewLater = camera.native.snapshot(220);
    // stillW x stillH is the sensor's landscape frame; a portrait grip
    // stands it upright
    const sw = camera.native.info?.stillW ?? 0;
    const sh = camera.native.info?.stillH ?? 0;
    const sideways = held === 90 || held === -90;
    const size = sw && sh
      ? { w: sideways ? Math.max(sw, sh) : Math.min(sw, sh), h: sideways ? Math.min(sw, sh) : Math.max(sw, sh) }
      : undefined;
    // an unread rejection would be reported as unhandled before the queue
    // gets to it; the queue still sees it through `still`
    still.catch(() => {});
    return {
      preview: "",
      previewLater,
      job: {
        canvas: document.createElement("canvas"),
        w: 0,
        h: 0,
        still,
        size,
        mirror: camera.facing === "user" && settings.mirrorFrontPhoto,
        data,
        config,
        lookupResult: live.lookupResult,
        liveBlur: settings.liveFaceBlur,
        wantsDeviceCopy: settings.autoSaveToDevice || isNativeApp(),
        noise,
        ...where,
      },
    };
  }

  const frame = await camera.captureFrame();
  const w = frame.width;
  const h = frame.height;

  /**
   * ONE pass, not three.
   *
   * Two rotations can apply to a capture: standing the sensor frame
   * upright (ImageCapture hands back the sensor's own landscape frame
   * however the phone is held), and turning it for a phone held sideways.
   * Doing each as its own canvas meant up to THREE full-resolution
   * allocations and draws per shot — around 12 MP each — which is what
   * put the lag between photos when the shutter is held down. They
   * compose into a single quarter-turn, so compose them and draw once.
   *
   * Quarter turns, clockwise-positive:
   *   upright  = +90 when the preview is portrait but the frame is not
   *   held UI  = -90 for uiRotation 90, +90 for -90 (see the old helper)
   */
  const uprightQ = camera.previewIsPortrait() && w > h ? 1 : 0;
  // How the phone is held NOW, not what the UI has caught up to: the UI
  // waits out wobble before turning its icons, and a photo taken in that
  // window used to come out laid out for the orientation just left.
  const held = physicalRotation();
  const uiQ = held === 90 ? -1 : held === -90 ? 1 : 0;
  const q = (((uprightQ + uiQ) % 4) + 4) % 4; // 0..3 clockwise quarter turns

  const swap = q === 1 || q === 3;
  const outW = swap ? h : w;
  const outH = swap ? w : h;

  const outCanvas = document.createElement("canvas");
  outCanvas.width = outW;
  outCanvas.height = outH;
  const ctx = outCanvas.getContext("2d");
  if (!ctx) {
    frame.close();
    throw new Error("2d context unavailable");
  }

  ctx.save();
  // rotation about the output centre
  ctx.translate(outW / 2, outH / 2);
  ctx.rotate((q * Math.PI) / 2);
  ctx.translate(-w / 2, -h / 2);
  const mirror = camera.facing === "user" && settings.mirrorFrontPhoto;
  if (mirror) {
    ctx.translate(w, 0);
    ctx.scale(-1, 1);
  }
  const dz = camera.captureZoom;
  if (dz > 1) {
    const cw = w / dz;
    const ch = h / dz;
    ctx.drawImage(frame, (w - cw) / 2, (h - ch) / 2, cw, ch, 0, 0, w, h);
  } else {
    ctx.drawImage(frame, 0, 0);
  }
  ctx.restore();
  frame.close();
  // CRITICAL: the watermark and face blur draw on this same context next —
  // leave it with the identity transform (ctx.restore above does that).

  // tiny preview for the fly-to-gallery animation (no watermark needed)
  const preview = flyPreview(outCanvas);

  return {
    preview,
    job: {
      canvas: outCanvas,
      w: outW,
      h: outH,
      data,
      config,
      lookupResult: live.lookupResult,
      liveBlur: settings.liveFaceBlur,
      wantsDeviceCopy: settings.autoSaveToDevice || isNativeApp(),
      noise,
      ...where,
    },
  };
}

/** A small JPEG of the frame for the fly-to-gallery animation. */
function flyPreview(src: HTMLCanvasElement): string {
  try {
    const pv = document.createElement("canvas");
    const scale = Math.min(1, 220 / Math.max(src.width, src.height));
    pv.width = Math.max(1, Math.round(src.width * scale));
    pv.height = Math.max(1, Math.round(src.height * scale));
    pv.getContext("2d")?.drawImage(src, 0, 0, pv.width, pv.height);
    return pv.toDataURL("image/jpeg", 0.6);
  } catch {
    return "";
  }
}

/**
 * Read a phone-camera still into the job's canvas — in the queue, one
 * photo at a time, which is what bounds a burst's memory to one decoded
 * frame.
 */
async function materialize(job: CaptureJob): Promise<void> {
  if (!job.still) return;
  const bmp = await readNativeStill((await job.still).path);
  try {
    job.w = bmp.width;
    job.h = bmp.height;
    job.canvas.width = bmp.width;
    job.canvas.height = bmp.height;
    const ctx = job.canvas.getContext("2d");
    if (!ctx) throw new Error("2d context unavailable");
    if (job.mirror) {
      ctx.save();
      ctx.translate(bmp.width, 0);
      ctx.scale(-1, 1);
      ctx.drawImage(bmp, 0, 0);
      ctx.restore();
    } else {
      ctx.drawImage(bmp, 0, 0);
    }
  } finally {
    bmp.close();
  }
}

/**
 * Where this photo was taken, and its address — settled in the queue,
 * so the shutter never waits for either.
 *
 * Two ways the shutter-time snapshot can be wrong. Just after the screen
 * comes back on, the held fix is where the phone was before it went off
 * (location.ts): the photo takes the first fix measured after the resume
 * instead. And the viewfinder's address may have been looked up a street
 * or more back: the photo then gets its own coordinate looked up, and
 * the viewfinder takes the answer too if the phone is still there.
 *
 * Returns the jurisdiction lookup to draw the mini map with.
 */
async function settleLocation(job: CaptureJob): Promise<CaptureJob["lookupResult"]> {
  const { data } = job;
  let lookupResult = job.lookupResult;
  if (job.relocated) {
    const at = await job.relocated;
    if (at?.fix) {
      // only the place moves; the moment, bearing and sound stay the press's
      data.fix = at.fix;
      data.jurisdiction = at.jurisdiction;
      data.station = at.station;
      data.address = at.address;
      data.locality = at.locality;
      data.addressChosen = at.addressChosen;
      data.digipin = at.digipin;
      data.mockLocation = at.mockLocation;
      const live = useLiveStore.getState();
      job.addressFor = live.addressFor;
      lookupResult =
        live.lookupFor && metersApart(live.lookupFor, at.fix) <= JURISDICTION_REUSE_METERS
          ? live.lookupResult
          : null;
    }
  }

  const fix = data.fix;
  const settings = useSettingsStore.getState().settings;
  if (!fix || data.addressChosen || !job.config.fields.address) return lookupResult;
  if (settings.geocoder === "off" || !navigator.onLine) return lookupResult;
  const off = data.address && job.addressFor ? metersApart(job.addressFor, fix) : Infinity;
  if (off <= ADDRESS_EXACT_METERS) return lookupResult;
  try {
    const r = await Promise.race([
      reverseGeocode(fix.lat, fix.lng),
      new Promise<null>((res) => window.setTimeout(() => res(null), ADDRESS_WAIT_MS)),
    ]);
    if (r?.address) {
      data.address = r.address;
      data.locality = r.locality;
      const live = useLiveStore.getState();
      if (live.fix && metersApart(live.fix, fix) <= ADDRESS_EXACT_METERS) {
        live.setAddress(r.address, r.locality, { lat: fix.lat, lng: fix.lng });
      }
    }
  } catch {
    // the shutter-time address stands; the backfill fills a missing one
  }
  return lookupResult;
}

/**
 * SLOW path — runs in the background queue, one job at a time. Face
 * blur, watermark composite, EXIF, thumbnail, IndexedDB write, download
 * scheduling. Never touches the live camera, so it can lag behind
 * rapid-fire shooting without ever stalling the shutter.
 */
export async function processCapture(job: CaptureJob): Promise<CaptureResult> {
  // A phone-camera still is finished natively — decoded, stamped, encoded
  // and put in the gallery by the phone — unless something here has to
  // read its pixels (live face blur) or the old path is all the APK has.
  if (job.still && !job.liveBlur && nativeCamera()?.composite) {
    try {
      return await finishNatively(job);
    } catch (e) {
      console.warn("native finish failed; finishing in the page", e);
    }
  }
  await materialize(job);
  const { profile } = useSettingsStore.getState();
  const { canvas, w, h, data, config, liveBlur } = job;
  // resolve the shutter-time noise reading into the card before it draws
  if (job.noise) {
    const db = await job.noise;
    if (db != null && data.db == null) data.db = db;
  }
  const lookupResult = await settleLocation(job);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("2d context unavailable");

  // EXPERIMENTAL live face blur: burn mosaic over detected heads BEFORE
  // the raw copy is taken, so no retained frame keeps unblurred faces.
  // Only runs (and only costs time) when the setting is on.
  if (liveBlur) {
    try {
      const boxes = await detectFaces(canvas);
      if (boxes?.length) {
        const mosaic = makeMosaic(canvas, w, h, blocksFor(undefined));
        for (const b of boxes) {
          const padX = b.width * 0.15;
          const padY = b.height * 0.2;
          const x = Math.max(0, b.x - padX);
          const y = Math.max(0, b.y - padY);
          const bw = Math.min(w - x, b.width + padX * 2);
          const bh = Math.min(h - y, b.height + padY * 2);
          ctx.drawImage(mosaic, x, y, bw, bh, x, y, bw, bh);
        }
      }
    } catch {
      // detector unavailable — photo saves unblurred (best-effort)
    }
  }

  // Does this capture need a later network upgrade? (§7)
  const settings = useSettingsStore.getState().settings;
  const wantsAddress = config.fields.address && !data.address;
  const wantsGoogleMap =
    config.fields.miniMap &&
    config.onlineMapUpgrade &&
    Boolean(settings.googleApiKey);
  // Taken before a fix that can name a ward: kept raw, for the first
  // good fix after it to place (lateFix.ts).
  const awaiting = awaitsFix(data);
  const needsBackfill =
    awaiting ||
    (Boolean(data.fix) &&
      settings.geocoder !== "off" &&
      (wantsAddress || wantsGoogleMap));

  // Raw copy retained only while a backfill re-composite is pending.
  let rawBlob: Blob | null = null;
  if (needsBackfill) {
    rawBlob = await canvasToBlob(canvas, "image/jpeg", 0.95);
  }

  const assets: WatermarkAssets = {};
  Object.assign(assets, await chennaiSignAssets(config, data));
  if (config.fields.miniMap && data.fix) {
    assets.miniMap = await renderMiniMap(data.fix.lat, data.fix.lng, lookupResult);
  }
  if (config.fields.qrCode && data.fix && !assets.qr) {
    assets.qr = await renderLocationQr({
      lat: data.fix.lat,
      lng: data.fix.lng,
      digipin: data.digipin,
    });
  }
  if (config.fields.profilePhoto) {
    assets.profilePhoto = await getProfilePhoto();
  }

  renderWatermark(ctx, w, h, data, config, profile, assets);

  const jpeg = await canvasToBlob(canvas, "image/jpeg", 0.92);
  const withExif = await writeExif(jpeg, data);
  const thumb = await makeThumbnail(canvas, w, h);

  const wantsDeviceCopy = job.wantsDeviceCopy;
  const record: PhotoRecord = {
    id: newId(),
    kind: "photo",
    createdAt: data.timestamp,
    width: w,
    height: h,
    data,
    config,
    backfill: needsBackfill ? "pending" : "not-needed",
    hasRaw: Boolean(rawBlob),
    awaitingFix: awaiting || undefined,
    // The device copy is QUEUED, not written now: it goes out only once
    // the watermark info is complete (backfill resolved), so files on
    // the device always carry the full card. Shooting never waits.
    download: wantsDeviceCopy ? "queued" : undefined,
  };

  try {
    await putBlob(record.id, "final", withExif);
    await putBlob(record.id, "thumb", thumb);
    if (rawBlob) await putBlob(record.id, "raw", rawBlob);
    await putMedia(record);
  } catch (e) {
    // The browser keeps nothing (a private tab): the photo is still here,
    // in memory, so it goes to the phone as a file rather than nowhere.
    try {
      await saveBlobToDevice(withExif, suggestedName("photo", record.createdAt, "image/jpeg"));
    } catch {
      throw e;
    }
    throw new SavedAsDownload("photo");
  }

  if (awaiting) scheduleLateFix();
  else if (needsBackfill) scheduleBackfill();
  // photos with complete info download right away (still one by one)
  if (wantsDeviceCopy) scheduleDownloads();
  // NOTE: plate OCR is user-initiated only (the Details ⓘ button) — no
  // automatic scanning of every capture.
  return { record, thumb };
}

/**
 * The card as strips of transparent PNG, for the phone to draw on a
 * still. Only the rows that hold something are sent: the card along the
 * bottom, the handles along an edge — a full-frame transparent PNG of a
 * 12 MP photo would be mostly nothing, and still costly to encode.
 */
async function inkedRects(canvas: HTMLCanvasElement): Promise<StripRect[]> {
  const W = canvas.width;
  const H = canvas.height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("2d context unavailable");
  // which cells of a coarse grid hold any ink, read a row of cells at a
  // time so no single read is the whole photo
  const cell = Math.max(8, Math.round(W / 96));
  const gw = Math.ceil(W / cell);
  const gh = Math.ceil(H / cell);
  const inked = new Uint8Array(gw * gh);
  const step = Math.max(2, Math.round(cell / 4));
  for (let gy = 0; gy < gh; gy++) {
    const y = gy * cell;
    const rh = Math.min(cell, H - y);
    const a = ctx.getImageData(0, y, W, rh).data;
    for (let yy = 0; yy < rh; yy += step) {
      const row = yy * W * 4;
      for (let x = 0; x < W; x += step) {
        if (a[row + x * 4 + 3] !== 0) inked[gy * gw + Math.floor(x / cell)] = 1;
      }
    }
    if (gy % 16 === 15) await nextFrame();
  }
  const ink = (x: number, y: number) => inked[y * gw + x] === 1;
  const rowHas = (y: number) => {
    for (let x = 0; x < gw; x++) if (ink(x, y)) return true;
    return false;
  };
  const runs: [number, number][] = [];
  for (let y = 0; y < gh; y++) {
    if (!rowHas(y)) continue;
    const last = runs[runs.length - 1];
    // a gap of a cell or two is the same element (between lines of text)
    if (last && y - last[1] <= 2) last[1] = y;
    else runs.push([y, y]);
  }
  const rects: StripRect[] = [];
  for (const [r0, r1] of runs) {
    let c0 = gw;
    let c1 = -1;
    for (let y = r0; y <= r1; y++) {
      for (let x = 0; x < gw; x++) {
        if (!ink(x, y)) continue;
        if (x < c0) c0 = x;
        if (x > c1) c1 = x;
      }
    }
    // a cell of margin all round: the sampling steps over thin strokes
    const x0 = Math.max(0, (c0 - 1) * cell);
    const x1 = Math.min(W, (c1 + 2) * cell);
    const y0 = Math.max(0, (r0 - 1) * cell);
    const y1 = Math.min(H, (r1 + 2) * cell);
    const bw = x1 - x0;
    const bh = y1 - y0;
    if (bw > 0 && bh > 0) rects.push({ x: x0, y: y0, w: bw, h: bh });
  }
  return rects;
}

/** The images a card draws: crest, mini map, QR, profile photo. */
export async function cardAssets(
  data: WatermarkData,
  config: import("../types").WatermarkConfig,
  lookupResult: CaptureJob["lookupResult"]
): Promise<WatermarkAssets> {
  const assets: WatermarkAssets = {};
  Object.assign(assets, await chennaiSignAssets(config, data));
  if (config.fields.miniMap && data.fix) {
    assets.miniMap = await renderMiniMap(data.fix.lat, data.fix.lng, lookupResult);
  }
  if (config.fields.qrCode && data.fix && !assets.qr) {
    assets.qr = await renderLocationQr({ lat: data.fix.lat, lng: data.fix.lng, digipin: data.digipin });
  }
  if (config.fields.profilePhoto) assets.profilePhoto = await getProfilePhoto();
  return assets;
}

/**
 * The card for a frame of w x h, as the strips that hold ink — for the
 * phone to draw on a still, or into every frame of a recording. Where it
 * was drawn last time can be passed in (`where`): a recording redraws
 * the card every second in the same place, and skipping the search for
 * it is most of the cost.
 */
export async function cardStrips(
  w: number,
  h: number,
  data: WatermarkData,
  config: import("../types").WatermarkConfig,
  profile: import("../types").Profile,
  assets: WatermarkAssets,
  where?: StripRect[]
): Promise<{ bands: OverlayBand[]; where: StripRect[] }> {
  await nextFrame();
  const overlay = document.createElement("canvas");
  overlay.width = w;
  overlay.height = h;
  // CPU-backed: the strips are read straight back out of it, and reading
  // a GPU canvas of a whole photo stalled the page for half a second
  const octx = overlay.getContext("2d", { willReadFrequently: true });
  if (!octx) throw new Error("2d context unavailable");
  renderWatermark(octx, w, h, data, config, profile, assets);
  await nextFrame();
  const rects = where ?? (await inkedRects(overlay));
  const bands: OverlayBand[] = [];
  for (const r of rects) {
    const band = document.createElement("canvas");
    band.width = r.w;
    band.height = r.h;
    band.getContext("2d")?.putImageData(octx.getImageData(r.x, r.y, r.w, r.h), 0, 0);
    // WebP, not PNG: Chrome encodes PNG on the page's own thread; WebP is
    // encoded on a worker. Near-lossless is plenty — the phone encodes the
    // photo as JPEG (or the frame as video) right after.
    const img = await canvasToBlob(band, "image/webp", 0.97);
    band.width = 0;
    bands.push({ x: r.x, y: r.y, png: await blobToBase64(img) });
    await nextFrame();
  }
  overlay.width = 0;
  return { bands, where: rects };
}

export interface StripRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Let the page draw a frame between heavy steps. */
function nextFrame(): Promise<void> {
  return new Promise((r) => requestAnimationFrame(() => r()));
}

function blobToBase64(b: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => {
      const s = String(fr.result);
      resolve(s.slice(s.indexOf(",") + 1));
    };
    fr.onerror = () => reject(fr.error);
    fr.readAsDataURL(b);
  });
}

/** Where the time went on the last native finish, for Diagnostics. */
export let lastNativeFinish: Record<string, number> | null = null;

/**
 * A phone-camera still, finished by the phone. The page draws the card on
 * a transparent canvas the size of the photo and builds the EXIF block;
 * the plugin turns the still upright, draws the card's strips on, encodes
 * once, writes it to the gallery and makes the thumbnail, off the page's
 * thread. The page then stores the finished file as it is, undecoded.
 */
async function finishNatively(job: CaptureJob): Promise<CaptureResult> {
  const t0 = performance.now();
  const plugin = nativeCamera();
  if (!plugin) throw new Error("native camera unavailable");
  const { profile } = useSettingsStore.getState();
  const { data, config } = job;

  // Everything the card needs is known at the press, including the
  // photo's size: draw it while the camera is still writing the photo,
  // instead of after.
  const prepared = (async () => {
    if (job.noise) {
      const db = await job.noise;
      if (db != null && data.db == null) data.db = db;
    }
    const lookupResult = await settleLocation(job);
    return cardAssets(data, config, lookupResult);
  })();
  const cardFor = async (w: number, h: number, assets: WatermarkAssets) => ({
    w,
    h,
    bands: (await cardStrips(w, h, data, config, profile, assets)).bands,
  });
  const early = job.size
    ? prepared.then((assets) => cardFor(job.size!.w, job.size!.h, assets))
    : null;
  early?.catch(() => {});
  const still = await job.still!;
  if (!still.width || !still.height) throw new Error("still size unknown");
  const w = still.width;
  const h = still.height;
  let card = early ? await early : null;
  // the camera chose another size than it said: draw the card again for it
  if (!card || card.w !== w || card.h !== h) card = await cardFor(w, h, await prepared);
  const bands = card.bands;
  const t1 = performance.now();
  const t2 = t1;

  const settings = useSettingsStore.getState().settings;
  const wantsAddress = config.fields.address && !data.address;
  const wantsGoogleMap =
    config.fields.miniMap && config.onlineMapUpgrade && Boolean(settings.googleApiKey);
  const awaiting = awaitsFix(data);
  const needsBackfill =
    awaiting ||
    (Boolean(data.fix) && settings.geocoder !== "off" && (wantsAddress || wantsGoogleMap));

  // Into the gallery now, unless the card is still waiting for its
  // address: device files always carry the whole card (downloadQueue).
  const toGallery = job.wantsDeviceCopy && !needsBackfill;
  // one name for both copies: with the time hidden it ends in random letters
  const name = suggestedName("photo", data.timestamp, "image/jpeg");
  const done = await plugin.composite({
    path: still.path,
    bands,
    mirror: job.mirror,
    exif: exifApp1(data) ?? "",
    quality: 92,
    galleryName: toGallery ? name : undefined,
    takenAt: data.timestamp,
    // the plain photo too, if asked for: copied natively, off the shutter
    originalName: settings.saveOriginals ? name.replace("_gpscam.", "_original.") : undefined,
    // and with the time hidden, the camera's own time tags out of that copy
    hideTime: settings.hideTime === true,
  });
  const t3 = performance.now();

  const [finalBlob, thumb, rawBlob] = await Promise.all([
    readNativeFile(done.path),
    readNativeFile(done.thumb),
    needsBackfill ? readNativeFile(still.path) : Promise.resolve(null),
  ]);
  for (const f of [done.path, done.thumb, still.path]) void plugin.release({ path: f });

  const record: PhotoRecord = {
    id: newId(),
    kind: "photo",
    createdAt: data.timestamp,
    width: done.width,
    height: done.height,
    data,
    config,
    backfill: needsBackfill ? "pending" : "not-needed",
    hasRaw: Boolean(rawBlob),
    awaitingFix: awaiting || undefined,
    // the camera's file, before the plugin mirrored it
    rawMirror: rawBlob && job.mirror ? true : undefined,
    download: done.saved ? "done" : job.wantsDeviceCopy ? "queued" : undefined,
  };
  await putBlob(record.id, "final", finalBlob);
  await putBlob(record.id, "thumb", thumb);
  if (rawBlob) await putBlob(record.id, "raw", rawBlob);
  await putMedia(record);
  if (awaiting) scheduleLateFix();
  else if (needsBackfill) scheduleBackfill();
  if (record.download === "queued") scheduleDownloads();
  const capMs = camera.native.lastCaptureMs;
  lastNativeFinish = {
    capture: capMs ?? -1,
    // from the press's job reaching the queue to the card's strips ready
    card: Math.round(t1 - t0),
    bands: Math.round(t2 - t1),
    bandCount: bands.length,
    native: Math.round(t3 - t2),
    decode: done.decodeMs,
    draw: done.drawMs,
    encode: done.encodeMs,
    save: done.saveMs,
    store: Math.round(performance.now() - t3),
    total: Math.round(performance.now() - t0),
  };
  (window as unknown as { __gpscamFinish?: unknown[] }).__gpscamFinish = [
    ...((window as unknown as { __gpscamFinish?: unknown[] }).__gpscamFinish ?? []).slice(-19),
    lastNativeFinish,
  ];
  return { record, thumb };
}

/** Re-composite an existing photo from its raw frame with updated data. */
export async function recompositePhoto(
  record: PhotoRecord,
  data: WatermarkData,
  extraAssets: Partial<WatermarkAssets> = {}
): Promise<PhotoRecord | null> {
  const raw = await getBlob(record.id, "raw");
  if (!raw) return null;
  const img = await loadImage(raw);
  const canvas = document.createElement("canvas");
  canvas.width = record.width;
  canvas.height = record.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  if (record.rawMirror) {
    ctx.translate(record.width, 0);
    ctx.scale(-1, 1);
  }
  ctx.drawImage(img, 0, 0);
  ctx.setTransform(1, 0, 0, 1, 0, 0);

  const { profile } = useSettingsStore.getState();
  const assets: WatermarkAssets = { ...extraAssets };
  Object.assign(assets, await chennaiSignAssets(record.config, data));
  if (record.config.fields.miniMap && data.fix && !assets.miniMap) {
    assets.miniMap = await renderMiniMap(data.fix.lat, data.fix.lng, null);
  }
  // independent of the map: the QR must appear even with the map off
  if (record.config.fields.qrCode && data.fix && !assets.qr) {
    assets.qr = await renderLocationQr({
      lat: data.fix.lat,
      lng: data.fix.lng,
      digipin: data.digipin,
    });
  }
  if (record.config.fields.profilePhoto && !assets.profilePhoto) {
    assets.profilePhoto = (await getProfilePhoto()) ?? undefined;
  }

  renderWatermark(
    ctx,
    record.width,
    record.height,
    data,
    record.config,
    profile,
    assets
  );

  const jpeg = await canvasToBlob(canvas, "image/jpeg", 0.92);
  const withExif = await writeExif(jpeg, data);
  const thumb = await makeThumbnail(canvas, record.width, record.height);

  const updated: PhotoRecord = { ...record, data };
  await putBlob(record.id, "final", withExif);
  await putBlob(record.id, "thumb", thumb);
  await putMedia(updated);
  return updated;
}
