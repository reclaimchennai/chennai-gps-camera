/**
 * "A new version is out", for people who don't update on their own.
 *
 * Play's auto-update is off on many phones, and copies installed from the
 * website or GitHub have nothing to update them at all. So the app offers
 * the update itself:
 *
 *  - installed from Google Play: Play's in-app update. Play says whether
 *    a newer version has reached this phone (it knows about review and
 *    staged rollout), shows its own "Update?" dialog, downloads in the
 *    background while the camera stays usable, and installs when the
 *    person taps Restart, after any photo still being saved is saved.
 *    Where Play can't answer (no Play Store, not signed in), the Play
 *    Store's page, a few days after the website has the release.
 *  - installed any other way: the website's latest.json, at most twice a
 *    day, and that release's APK, which the browser downloads and hands
 *    to Android's installer.
 *
 * Outside Play, the app never installs anything itself (Play forbids an
 * app updating itself other than through Play). Nothing is sent but the
 * request for the file; the privacy policy says so.
 */
import {
  nativeAppInfo,
  nativeOpenExternal,
  nativePlayUpdateCheck,
  nativePlayUpdateComplete,
  nativePlayUpdateStart,
  onNativePlayInstall,
  type PlayInstallState,
  type PlayUpdateInfo,
} from "./native";
import { pendingCaptures } from "./captureQueue";
import { listMedia } from "./db";

const LATEST_URL = "https://cam.reclaimchennai.city/download/latest.json";
const APK_URL = "https://cam.reclaimchennai.city/download/chennai-gps-camera.apk";
const PLAY_URL = "market://details?id=city.reclaimchennai.cam";
const PLAY_INSTALLER = "com.android.vending";
const CHECK_EVERY_MS = 12 * 3600_000;
/** How long Play usually takes to review and roll out a release. */
const PLAY_LAG_MS = 3 * 86400_000;
/** "Later" hides an offer for this long. */
const SNOOZE_MS = 3 * 86400_000;
/** Restart waits at most this long for photos still being finished
 *  (a photo waiting for its GPS fix waits up to a minute). */
const IDLE_WAIT_MS = 75_000;

export interface UpdateOffer {
  /** null when Play has it but the website doesn't name it yet */
  versionName: string | null;
  versionCode: number;
  current: string;
  /** "play": Play's in-app update; "store": the Play Store's page;
   *  "apk": the release's APK */
  via: "play" | "store" | "apk";
  apk?: string;
  /** offered; downloading (Play); downloaded and ready to install; saving
   *  photos, then restarting */
  stage: "offer" | "downloading" | "ready" | "installing";
  /** of the download, 0–1, when Play says */
  progress?: number;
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

const isSnoozed = (s: Saved["snoozed"], code: number, now: number) =>
  Boolean(s && s.versionCode >= code && now < s.until);

/** Whether `latest` (the website's) is something to offer this install, now. */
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
  if (isSnoozed(snoozed, latest.versionCode, now)) return null;
  const apk = latest.apk?.startsWith("https://") ? latest.apk : undefined;
  return {
    versionName: latest.versionName,
    versionCode: latest.versionCode,
    current: app.versionName,
    via: fromPlay ? "store" : "apk",
    apk,
    stage: "offer",
  };
}

const fraction = (s: PlayInstallState) => (s.total > 0 ? Math.min(1, s.bytes / s.total) : undefined);

/** What Play's answer makes of the offer. */
export function playOfferFor(
  p: PlayUpdateInfo,
  latest: Latest | undefined,
  app: { versionName: string; versionCode: number },
  now: number,
  snoozed?: Saved["snoozed"]
): UpdateOffer | null {
  // Play may not name the version of a download it already has
  const code = p.versionCode || (latest && latest.versionCode > app.versionCode ? latest.versionCode : 0);
  const base = {
    versionName: latest && latest.versionCode === code ? latest.versionName : null,
    versionCode: code,
    current: app.versionName,
    via: "play" as const,
  };
  // already said yes to it: its progress shows whatever "Later" said
  if (p.status === "downloading" || p.status === "pending") {
    return { ...base, stage: "downloading", progress: fraction(p) };
  }
  if (p.status === "downloaded") return isSnoozed(snoozed, code, now) ? null : { ...base, stage: "ready" };
  if (code <= app.versionCode) return null;
  if (isSnoozed(snoozed, code, now)) return null;
  if ((p.available || p.inProgress) && (p.flexible || p.immediate)) return { ...base, stage: "offer" };
  return null;
}

let checking: Promise<UpdateOffer | null> | null = null;

/**
 * Look for a newer version: Play's answer for a Play install; else what
 * was last fetched from the website, refreshed when older than
 * CHECK_EVERY_MS (or `force`).
 */
export function checkForUpdate(force = false): Promise<UpdateOffer | null> {
  // one at a time: launch, coming back and Settings can all ask at once
  checking ??= check(force).finally(() => {
    checking = null;
  });
  return checking;
}

async function check(force: boolean): Promise<UpdateOffer | null> {
  const app = await nativeAppInfo();
  if (!app) return null; // the website is always current
  // a download or restart under way is not undone by a look
  if (offer && offer.via === "play" && offer.stage === "installing") return offer;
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
  const snoozed = force ? undefined : saved.snoozed;
  let o: UpdateOffer | null;
  const play = app.installer === PLAY_INSTALLER ? await nativePlayUpdateCheck() : null;
  if (play) o = playOfferFor(play, saved.latest, app, now, snoozed);
  else o = offerFor(saved.latest, app, now, snoozed);
  setOffer(o);
  return o;
}

/** Not now: hidden for a few days, or until a newer one comes. */
export function snoozeUpdate(): void {
  if (!offer) return;
  save({ ...load(), snoozed: { versionCode: offer.versionCode, until: Date.now() + SNOOZE_MS } });
  setOffer(null);
}

/** Take the user to the update, or on with it. */
export async function startUpdate(o: UpdateOffer): Promise<boolean> {
  if (o.via !== "play") return nativeOpenExternal(o.via === "store" ? PLAY_URL : (o.apk ?? APK_URL));
  if (o.stage === "ready") return finishUpdate(o);
  if (o.stage !== "offer") return true;
  const r = await nativePlayUpdateStart();
  if (r.result === "accepted") {
    // flexible: the download runs on, the events say how far; immediate:
    // Play's screen until the new version opens
    if (r.type === "flexible") setOffer({ ...o, stage: "downloading", progress: offer?.progress });
    return true;
  }
  if (r.result === "canceled") {
    // "No thanks" in Play's own dialog
    snoozeUpdate();
    return false;
  }
  // Play couldn't: its store page still can
  return nativeOpenExternal(PLAY_URL);
}

/** Nothing the restart would cut short: photos being saved, or waiting
 *  for their GPS fix. */
async function busy(): Promise<boolean> {
  if (pendingCaptures() > 0) return true;
  try {
    return (await listMedia()).some((m) => m.kind === "photo" && m.awaitingFix);
  } catch {
    return false;
  }
}

async function finishUpdate(o: UpdateOffer): Promise<boolean> {
  setOffer({ ...o, stage: "installing" });
  const until = Date.now() + IDLE_WAIT_MS;
  while ((await busy()) && Date.now() < until) {
    await new Promise((r) => window.setTimeout(r, 500));
  }
  const ok = await nativePlayUpdateComplete();
  // Play restarts the app on the new version; if it didn't, offer again
  if (!ok) setOffer({ ...o, stage: "ready" });
  return ok;
}

function onPlayInstall(s: PlayInstallState): void {
  if (s.status === "installed") {
    setOffer(null);
    return;
  }
  if (!offer || offer.via !== "play") {
    void checkForUpdate();
    return;
  }
  if (offer.stage === "installing" && s.status !== "failed" && s.status !== "canceled") return;
  if (s.status === "downloading" || s.status === "pending") {
    setOffer({ ...offer, stage: "downloading", progress: fraction(s) ?? offer.progress });
  } else if (s.status === "downloaded") {
    setOffer({ ...offer, stage: "ready", progress: 1 });
  } else if (s.status === "failed" || s.status === "canceled") {
    setOffer({ ...offer, stage: "offer", progress: undefined });
  }
}

/** Look at launch (after the camera is up) and whenever the app returns. */
export function initUpdateCheck(): void {
  onNativePlayInstall(onPlayInstall);
  window.setTimeout(() => void checkForUpdate(), 8000);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void checkForUpdate();
  });
}
