/**
 * Continuous location + jurisdiction tracking.
 *
 * watchPosition starts at app launch (alongside camera pre-warm) so a
 * fix is normally already in hand before the first shutter tap. The
 * jurisdiction lookup re-runs only when the device has moved far enough
 * to possibly change the answer — it is pure local compute either way.
 */
import { loadGeodataFor } from "./geo/geodata";
import { lookup, type LookupResult } from "./geo/lookup";
import { useLiveStore } from "../store";
import { isNativeApp, nativeMockLocation } from "./native";
import type { Fix } from "../types";

const RELOOKUP_MIN_METERS = 8;
/** Once a real GPS fix lands, coarse fixes stay ignored this long. */
const FINE_FRESH_MS = 10_000;

/**
 * How well a point must be known before it can name a place.
 *
 * This is the number that matters most in the app. Ward, zone and police
 * boundaries are drawn from our own polygons using the fix, so the fix's
 * error IS the attribution's error: a ward in a city is often under a
 * kilometre across and a panchayat boundary can be tighter still, so a
 * point known to ±800 m does not merely give a vague answer, it gives a
 * confident WRONG one — a photo addressed to the wrong police station,
 * which is the one mistake this app must not make.
 *
 * 100 m is small against any ward, village or ULB boundary we carry, and
 * comfortably inside what a real GNSS fix delivers outdoors.
 */
const ATTRIBUTABLE_M = 100;

/**
 * How fast someone might be moving, for judging a stale fix.
 *
 * Used to compare a known-good fix that is a few seconds old against a
 * fresh but coarse one: a GPS fix from 5 s ago is wrong by at most a few
 * tens of metres, which still beats a cell-tower fix that is honestly
 * ±1200 m. Roughly city-traffic speed, deliberately pessimistic.
 */
const DRIFT_M_PER_S = 15;

let watchId: number | null = null;
let coarseWatchId: number | null = null;
let lastFineAt = 0;
/** The last high-accuracy fix, kept so a coarse one can be judged
 *  against it rather than simply replacing it on age. */
let lastFineFix: { accuracy?: number; t: number } | null = null;
let lastLookupAt: { lat: number; lng: number } | null = null;
/** Guards against two in-flight lookups finishing out of order. */
let lookupSeq = 0;
let retryTimer = 0;
let retries = 0;
const MAX_RETRIES = 20;

function metersBetween(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const dLat = (a.lat - b.lat) * 111_320;
  const dLng =
    (a.lng - b.lng) * 111_320 * Math.cos((a.lat * Math.PI) / 180);
  return Math.hypot(dLat, dLng);
}

async function onFix(pos: GeolocationPosition): Promise<void> {
  const fix: Fix = {
    lat: pos.coords.latitude,
    lng: pos.coords.longitude,
    accuracy: pos.coords.accuracy ?? undefined,
    altitude: pos.coords.altitude,
    heading: pos.coords.heading,
    speed: pos.coords.speed,
    timestamp: pos.timestamp,
  };
  const store = useLiveStore.getState();
  store.setFix(fix);
  noteFix(fix);
  /**
   * "ok" means "good enough to name a place", not "a number arrived".
   *
   * The viewfinder badge is the only warning a user gets before pressing
   * the shutter, so it must not go green on a cell-tower estimate.
   */
  store.setGpsStatus(
    fix.accuracy != null && fix.accuracy > ATTRIBUTABLE_M ? "approximate" : "ok"
  );

  if (
    !lastLookupAt ||
    metersBetween(lastLookupAt, fix) >= RELOOKUP_MIN_METERS ||
    !store.lookupResult
  ) {
    lastLookupAt = { lat: fix.lat, lng: fix.lng };
    const seq = ++lookupSeq;
    try {
      const pack = await loadGeodataFor(fix.lat, fix.lng);
      // Two fixes a few metres apart can both start a lookup, and the
      // pack fetch means they can finish in either order. Without this,
      // the older answer could land last and sit in the store as the
      // current one.
      if (seq !== lookupSeq) return;
      const result: LookupResult = pack
        ? lookup(pack, fix.lat, fix.lng)
        : {
            jurisdiction: { scope: "out" },
            wardFeature: null,
            loFeature: null,
            nearestStation: null,
          };
      useLiveStore.getState().setLookupResult(result, { lat: fix.lat, lng: fix.lng });
    } catch {
      // Geodata unavailable. Retry on the next fix — but do NOT leave the
      // previous answer standing, because the fix has already moved on
      // and the pair would be a ward from one place printed under the
      // coordinates of another. Better to show nothing than the wrong
      // station.
      lastLookupAt = null;
    }
  }
}

/**
 * Mock/spoofed-GPS disclosure. Never a restriction: spoofing stays
 * possible, it only gets LABELLED so a fake-located capture can't pass as
 * genuine. Android is authoritative (the OS's own isMock() flag, via the
 * native bridge).
 *
 * The web has no such API, and a false accusation on a civic photo is a
 * real harm, so the browser check is deliberately conservative: ONLY a
 * physically impossible jump (faster than an airliner) between two
 * *high-accuracy* fixes counts. Requiring good accuracy on both ends is
 * what keeps a wildly-off network/IP fix followed by a real GPS lock —
 * routine on the web — from being called spoofing. Anything less certain
 * stays unlabelled.
 */
let lastFixForMock: { lat: number; lng: number; t: number } | null = null;
const IMPLAUSIBLE_KMH = 1500;
const TRUST_ACC_M = 50;

async function assessMock(pos: GeolocationPosition): Promise<void> {
  const c = pos.coords;
  let mock = false;
  if (isNativeApp()) {
    mock = (await nativeMockLocation()) === true;
  } else if (c.accuracy != null && c.accuracy <= TRUST_ACC_M) {
    const prev = lastFixForMock;
    if (prev) {
      const dtH = (pos.timestamp - prev.t) / 3600_000;
      if (dtH > 0) {
        const dLat = (c.latitude - prev.lat) * 111.32;
        const dLng =
          (c.longitude - prev.lng) *
          111.32 *
          Math.cos((c.latitude * Math.PI) / 180);
        if (Math.hypot(dLat, dLng) / dtH > IMPLAUSIBLE_KMH) mock = true;
      }
    }
  }
  // only remember trustworthy fixes as the baseline for the jump test
  if (c.accuracy != null && c.accuracy <= TRUST_ACC_M) {
    lastFixForMock = { lat: c.latitude, lng: c.longitude, t: pos.timestamp };
  }
  // sticky within a session: once a spoof is seen, keep disclosing it
  // (fake-GPS apps are usually toggled on for a whole shooting session)
  if (mock || isNativeApp()) useLiveStore.getState().setMockLocation(mock);
}

let startedAt = 0;

/**
 * Coming back after the screen was off.
 *
 * The fix the app holds then is wherever the phone last was with the
 * screen on — often a different street. Android sends no fixes to a
 * hidden WebView, so nothing replaced it, and the first photo at the new
 * place was stamped with the old place's coordinates, ward and address.
 * From a resume until a fix taken AFTER it arrives, the held fix is
 * stale: a photo taken in that window waits for the new one (freshFix).
 */
const AWAY_MS = 8_000;
/** However the clocks disagree, the held fix stops being suspect this
 *  long after a resume: past it, the newest fix is the best there is, and
 *  holding the viewfinder's address back any longer only hides the place. */
const STALE_MAX_MS = 15_000;
let hiddenAt = 0;
let resumedAt = 0;
let stale = false;
let staleTimer = 0;
const freshWaiters = new Set<(fix: Fix) => void>();

/** Whether the fix in the store may be from somewhere the phone has left. */
export function fixIsFromBeforeResume(): boolean {
  return stale;
}

/**
 * A fix that is known to be current: the held one, unless the app has
 * just come back from the screen being off, in which case the first one
 * taken after that — or null if none comes within `timeoutMs`.
 */
export function freshFix(timeoutMs: number): Promise<Fix | null> {
  const held = useLiveStore.getState().fix;
  if (!stale) return Promise.resolve(held);
  return new Promise((resolve) => {
    const done = (fix: Fix | null) => {
      window.clearTimeout(t);
      freshWaiters.delete(done);
      resolve(fix);
    };
    const t = window.setTimeout(() => done(null), timeoutMs);
    freshWaiters.add(done);
  });
}

function noteFix(fix: Fix): void {
  if (!stale) return;
  // Android can hand back its last known position first, stamped with
  // when it was measured: only one measured since the resume counts.
  // A little slack for the GPS clock against the phone's.
  if (fix.timestamp < resumedAt - 2_000) return;
  stale = false;
  window.clearTimeout(staleTimer);
  for (const w of [...freshWaiters]) w(fix);
}

export function startLocation(): void {
  if (watchId != null || !("geolocation" in navigator)) return;
  startedAt = Date.now();
  useLiveStore.getState().setGpsStatus("waiting");
  watchId = navigator.geolocation.watchPosition(
    (pos) => {
      retries = 0;
      lastFineAt = Date.now();
      lastFineFix = { accuracy: pos.coords.accuracy ?? undefined, t: lastFineAt };
      void assessMock(pos);
      void onFix(pos);
    },
    (err) => {
      useLiveStore
        .getState()
        .setGpsStatus(err.code === err.PERMISSION_DENIED ? "denied" : "waiting");
      // Fresh-install race: on a first launch the OS permission dialog
      // may still be open when this first fails — a denied watch never
      // recovers on its own, so re-arm it a few times until the grant
      // lands (harmlessly cheap if the user truly denied).
      if (err.code === err.PERMISSION_DENIED && retries < MAX_RETRIES) {
        retries++;
        window.clearTimeout(retryTimer);
        retryTimer = window.setTimeout(() => {
          stopLocation();
          startLocation();
        }, 6000);
      }
    },
    // maximumAge 0: only positions measured now. 2 s was a fix taken up
    // to 2 s ago — 20–30 m behind a vehicle, which is a different house
    // number or the previous junction on the card.
    { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 }
  );
  // Fast first fix: a parallel low-accuracy watch rides the OS
  // network/fused provider (WiFi + cell), which answers in a second or
  // two indoors where GPS can take minutes. Its fixes carry an honest
  // ±accuracy and step aside whenever real GPS is fresh.
  coarseWatchId = navigator.geolocation.watchPosition(
    (pos) => {
      if (Date.now() - lastFineAt < FINE_FRESH_MS) return;
      /**
       * A coarse fix may only take over when it is genuinely better than
       * what we already hold.
       *
       * It used to take over on age alone: ten seconds without GPS and a
       * cell-tower estimate became THE fix, silently, reported as "ok".
       * Riding through a city that happens constantly — under a flyover,
       * between tall buildings, in a station — and the result is not a
       * vaguer photo but a wrong one, because the ward, zone and police
       * station are all derived from the fix. A point half a kilometre
       * away lands in the next ward and names the next station, and every
       * part of the card agrees with every other part, so nothing looks
       * amiss.
       *
       * So compare expected error: what this coarse fix admits to,
       * against how far the last good fix could have drifted since.
       */
      const acc = pos.coords.accuracy ?? Infinity;
      const lastGood = lastFineFix;
      if (lastGood) {
        const staleS = Math.max(0, (Date.now() - lastGood.t) / 1000);
        const drifted = (lastGood.accuracy ?? 0) + staleS * DRIFT_M_PER_S;
        if (acc >= drifted) return; // the old GPS fix is still the better guess
      }
      void onFix(pos);
    },
    () => {
      // coarse provider unavailable — the GPS watch still stands
    },
    { enableHighAccuracy: false, maximumAge: 30_000, timeout: 15_000 }
  );

  window.clearInterval(watchdog);
  watchdog = window.setInterval(reviveIfStalled, 10_000);
  document.addEventListener("visibilitychange", onVisible);
}

/** Coming back to the app is the moment a stalled watch is most likely,
 *  and the moment the user is about to shoot. Check immediately rather
 *  than waiting up to the next interval. */
function onVisible(): void {
  if (document.hidden) {
    hiddenAt = Date.now();
    return;
  }
  if (hiddenAt && Date.now() - hiddenAt >= AWAY_MS) {
    stale = true;
    resumedAt = Date.now();
    hiddenAt = 0;
    window.clearTimeout(staleTimer);
    staleTimer = window.setTimeout(() => {
      stale = false;
    }, STALE_MAX_MS);
    // Don't wait for the watch to wake up by itself, or for the watchdog:
    // start over, so the first fix is asked for now.
    stopLocation();
    startLocation();
    return;
  }
  hiddenAt = 0;
  reviveIfStalled();
}

/**
 * Revive a watch that has stopped delivering.
 *
 * `watchPosition` is not reliable across a background/resume on Android
 * WebView: the callback simply stops firing and never resumes, and
 * `startLocation()` is idempotent, so nothing could bring it back. The
 * app kept whatever fix it last held — which is worse than holding none,
 * because ward, zone and police station are all derived from it, so the
 * card stayed confidently precise about a place the user had left. The
 * only cure users found was to force-close and reopen the app, which is
 * exactly the report.
 *
 * So: while the screen is visible, if no fix has arrived for a while,
 * tear the watches down and start them again.
 */
const STALE_FIX_MS = 25_000;
let watchdog = 0;

function fixIsStale(): boolean {
  const at = useLiveStore.getState().fix?.timestamp ?? 0;
  return Date.now() - Math.max(at, startedAt) > STALE_FIX_MS;
}

function reviveIfStalled(): void {
  if (document.hidden || watchId == null) return;
  if (!fixIsStale()) return;
  // Deliberately not just re-arming: a dead watch id still needs
  // clearing, or the OS keeps a registration we can never hear from.
  stopLocation();
  startLocation();
}

export function stopLocation(): void {
  window.clearInterval(watchdog);
  watchdog = 0;
  document.removeEventListener("visibilitychange", onVisible);
  window.clearTimeout(retryTimer);
  if (watchId != null) {
    navigator.geolocation.clearWatch(watchId);
    watchId = null;
  }
  if (coarseWatchId != null) {
    navigator.geolocation.clearWatch(coarseWatchId);
    coarseWatchId = null;
  }
}

// ---- Compass bearing (best-effort) ---------------------------------

let compassStarted = false;

export function startCompass(): void {
  if (compassStarted) return;
  compassStarted = true;
  const handler = (e: DeviceOrientationEvent): void => {
    // webkitCompassHeading (iOS) or absolute alpha (Android Chrome)
    const webkit = (e as unknown as { webkitCompassHeading?: number })
      .webkitCompassHeading;
    let bearing: number | undefined;
    if (typeof webkit === "number") bearing = webkit;
    else if (e.absolute && e.alpha != null) bearing = 360 - e.alpha;
    if (bearing != null && Number.isFinite(bearing)) {
      useLiveStore.getState().setBearing(((bearing % 360) + 360) % 360);
    }
  };
  window.addEventListener("deviceorientationabsolute", handler as EventListener);
  window.addEventListener("deviceorientation", handler as EventListener);
}
