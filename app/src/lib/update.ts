/**
 * "A new version is out", for people who don't update on their own.
 *
 * Play's auto-update is off on many phones, and copies installed from the
 * website or GitHub have nothing to update them at all. So the app asks
 * its own website, at most twice a day, which version is current
 * (public/download/latest.json, written by scripts/write-latest.mjs at
 * build) and offers it:
 *
 *  - installed from Google Play: the Play Store's page, one tap on
 *    Update there. Play reviews a release before it reaches phones, so
 *    the offer waits a few days after the website has it; otherwise the
 *    page would have nothing new yet.
 *  - installed any other way: the website's APK, which the browser
 *    downloads and hands to Android's installer.
 *
 * The app never installs anything itself (Play forbids an app updating
 * itself other than through Play). Nothing is sent but the request for
 * the file; the privacy policy says so.
 */
import { nativeAppInfo, nativeOpenExternal } from "./native";

const LATEST_URL = "https://cam.reclaimchennai.city/download/latest.json";
const APK_URL = "https://cam.reclaimchennai.city/download/chennai-gps-camera.apk";
const PLAY_URL = "market://details?id=city.reclaimchennai.cam";
const PLAY_INSTALLER = "com.android.vending";
const CHECK_EVERY_MS = 12 * 3600_000;
/** How long Play usually takes to review and roll out a release. */
const PLAY_LAG_MS = 3 * 86400_000;
/** "Later" hides an offer for this long. */
const SNOOZE_MS = 3 * 86400_000;

export interface UpdateOffer {
  versionName: string;
  versionCode: number;
  current: string;
  fromPlay: boolean;
  apk?: string;
}

interface Latest {
  versionName: string;
  versionCode: number;
  /** when the release went out, ISO */
  published: string;
  /** this version's APK */
  apk?: string;
}

const KEY = "gpscam-update";
interface Saved {
  checkedAt?: number;
  latest?: Latest;
  snoozed?: { versionCode: number; until: number };
}

function load(): Saved {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "{}") as Saved;
  } catch {
    return {};
  }
}
function save(s: Saved): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    // private mode or full storage: it asks again next time
  }
}

let offer: UpdateOffer | null = null;
const listeners = new Set<(o: UpdateOffer | null) => void>();

/** The current offer, and every change to it. */
export function onUpdateOffer(cb: (o: UpdateOffer | null) => void): () => void {
  listeners.add(cb);
  cb(offer);
  return () => listeners.delete(cb);
}

function setOffer(o: UpdateOffer | null): void {
  offer = o;
  for (const cb of listeners) cb(o);
}

/** Whether `latest` is something to offer this install, now. */
export function offerFor(
  latest: Latest | undefined,
  app: { versionName: string; versionCode: number; installer: string | null },
  now: number,
  snoozed?: Saved["snoozed"]
): UpdateOffer | null {
  if (!latest || !(latest.versionCode > app.versionCode)) return null;
  const fromPlay = app.installer === PLAY_INSTALLER;
  const out = Date.parse(latest.published);
  if (fromPlay && (!Number.isFinite(out) || now - out < PLAY_LAG_MS)) return null;
  if (snoozed && snoozed.versionCode >= latest.versionCode && now < snoozed.until) return null;
  const apk = latest.apk?.startsWith("https://") ? latest.apk : undefined;
  return { versionName: latest.versionName, versionCode: latest.versionCode, current: app.versionName, fromPlay, apk };
}

/**
 * Look for a newer version: from what was last fetched, and from the
 * website when that is older than CHECK_EVERY_MS (or `force`).
 */
export async function checkForUpdate(force = false): Promise<UpdateOffer | null> {
  const app = await nativeAppInfo();
  if (!app) return null; // the website is always current
  let saved = load();
  const now = Date.now();
  if (force || !saved.checkedAt || now - saved.checkedAt > CHECK_EVERY_MS) {
    try {
      const r = await fetch(LATEST_URL, { cache: "no-store" });
      if (r.ok) {
        const j = (await r.json()) as Latest;
        if (typeof j.versionCode === "number" && typeof j.versionName === "string") {
          saved = { ...saved, latest: j, checkedAt: now };
          save(saved);
        }
      }
    } catch {
      // offline: what was fetched before still counts
    }
  }
  const o = offerFor(saved.latest, app, now, force ? undefined : saved.snoozed);
  setOffer(o);
  return o;
}

/** Not now: hidden for a few days, or until a newer one comes. */
export function snoozeUpdate(): void {
  if (!offer) return;
  save({ ...load(), snoozed: { versionCode: offer.versionCode, until: Date.now() + SNOOZE_MS } });
  setOffer(null);
}

/** Take the user to the update. */
export async function startUpdate(o: UpdateOffer): Promise<boolean> {
  return nativeOpenExternal(o.fromPlay ? PLAY_URL : (o.apk ?? APK_URL));
}

/** Look at launch (after the camera is up) and whenever the app returns. */
export function initUpdateCheck(): void {
  window.setTimeout(() => void checkForUpdate(), 8000);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void checkForUpdate();
  });
}
