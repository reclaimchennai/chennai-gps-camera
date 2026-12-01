/**
 * Background address / online-map backfill (§7).
 *
 * Capture never waits for the network: shoot with just a GPS lock and
 * whatever resolves offline (ward, DIGIPIN, mini-map from local packs).
 * Anything still missing queues here:
 *  - photos keep their raw frame and are re-composited with the full
 *    watermark once the address (or Google map) arrives;
 *  - videos DO carry a burned-in card (the recording is composited), and
 *    those pixels cannot be repainted afterwards. The queue fills
 *    record.data so the details pane, the share text and any later export
 *    carry the real address — but a clip recorded with no connectivity
 *    keeps whatever the card said while it was recording. The card is
 *    re-rendered twice a second DURING recording, so an address that
 *    arrives mid-clip does appear from that moment on.
 * The queue drains on capture, app start, connectivity return, tab
 * focus, and retries on a backoff while anything stays pending.
 */
import { listMedia, getMedia, putMedia, deleteBlob } from "./db";
import { reverseGeocode, fetchGoogleMiniMap } from "./geocode";
import { recompositePhoto } from "./capture";
import type { PhotoRecord, VideoRecord, WatermarkData } from "../types";

const RETRY_MS = 30_000;

let running = false;
let scheduled = false;
let scheduleTimer = 0;
let scheduledAt = Infinity;

/** Tell the gallery a queued item just gained its full watermark/address,
 *  so it can refresh that cell with a highlight animation. */
function announceUpdated(id: string): void {
  window.dispatchEvent(new CustomEvent("gpscam:media-updated", { detail: { id } }));
}

export function scheduleBackfill(delayMs = 1500): void {
  const at = Date.now() + delayMs;
  // a sooner request preempts a pending long retry — connectivity
  // returning must not sit behind the 30 s backoff timer
  if (scheduled && at >= scheduledAt) return;
  window.clearTimeout(scheduleTimer);
  scheduled = true;
  scheduledAt = at;
  scheduleTimer = window.setTimeout(() => {
    scheduled = false;
    scheduledAt = Infinity;
    void runBackfill();
  }, delayMs);
}

export function initBackfill(): void {
  window.addEventListener("online", () => scheduleBackfill(2000));
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) scheduleBackfill(1000);
  });
  scheduleBackfill(5000); // catch pending items from previous sessions
}

async function runBackfill(): Promise<void> {
  if (running || !navigator.onLine) return;
  running = true;
  try {
    // a photo still waiting for its fix is lateFix.ts's until it has one
    const pending = (await listMedia()).filter(
      (m) => m.backfill === "pending" && !(m.kind === "photo" && m.awaitingFix)
    );
    for (const rec of pending) {
      if (!navigator.onLine) break;
      if (rec.kind === "photo") await backfillOne(rec.id);
      else await backfillVideo(rec.id);
    }
    // whatever the geocoder couldn't answer this round retries later
    const stillPending = (await listMedia()).some(
      (m) => m.backfill === "pending" && !(m.kind === "photo" && m.awaitingFix)
    );
    if (stillPending) scheduleBackfill(RETRY_MS);
  } finally {
    running = false;
  }
}

async function backfillVideo(id: string): Promise<void> {
  const rec = (await getMedia(id)) as VideoRecord | undefined;
  if (!rec || rec.backfill !== "pending") return;
  const fix = rec.data.fix;
  if (!fix || rec.data.address) {
    await putMedia({ ...rec, backfill: "not-needed" });
    return;
  }
  const geo = await reverseGeocode(fix.lat, fix.lng);
  if (!geo) return; // stays pending for the next window
  await putMedia({
    ...rec,
    data: { ...rec.data, address: geo.address, locality: geo.locality },
    backfill: "done",
  });
  announceUpdated(id);
}

async function backfillOne(id: string): Promise<void> {
  const rec = (await getMedia(id)) as PhotoRecord | undefined;
  if (!rec || rec.backfill !== "pending" || rec.awaitingFix) return;
  const fix = rec.data.fix;
  if (!fix) {
    await putMedia({ ...rec, backfill: "not-needed" });
    return;
  }

  const wantsAddress = rec.config.fields.address && !rec.data.address;
  const geo = wantsAddress
    ? await reverseGeocode(fix.lat, fix.lng)
    : null;
  const googleMap = await fetchGoogleMiniMap(fix.lat, fix.lng);

  if (wantsAddress && !geo && !googleMap) {
    // Nothing gained; leave pending for the next connectivity window.
    return;
  }

  const data: WatermarkData = {
    ...rec.data,
    address: geo?.address ?? rec.data.address,
    locality: geo?.locality ?? rec.data.locality,
  };

  const updated = await recompositePhoto(rec, data, {
    miniMap: googleMap ?? undefined,
    miniMapIsGoogle: Boolean(googleMap),
  });
  if (updated) {
    await putMedia({ ...updated, backfill: "done", hasRaw: false });
    await deleteBlob(id, "raw");
    announceUpdated(id);
  } else {
    // Raw missing (e.g. annotated copy) — nothing to re-composite.
    await putMedia({ ...rec, backfill: "failed" });
  }
}
