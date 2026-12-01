import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { registerSW } from "virtual:pwa-register";
import "./index.css";
// Self-hosted open-source fonts for text annotations (offline-friendly;
// latin subsets only to keep the offline precache lean).
import "@fontsource/roboto/latin-400.css";
import "@fontsource/roboto/latin-500.css";
import "@fontsource/open-sans/latin-400.css";
import "@fontsource/montserrat/latin-400.css";
import "@fontsource/oswald/latin-400.css";
import "@fontsource/caveat/latin-400.css";
import App from "./App";
import { hydrateSettings } from "./store";
import { stopMeter } from "./lib/audio/meter";
import { camera } from "./lib/camera";
import { nativeAudioFocus } from "./lib/native";
import { startLocation, startCompass } from "./lib/location";
import { startLiveAddress } from "./lib/liveAddress";
import { initBackfill } from "./lib/backfill";
import { initLateFix } from "./lib/lateFix";
import { initUpdateCheck } from "./lib/update";
import { initDownloadQueue } from "./lib/downloadQueue";
import { warmGeodata } from "./lib/geo/geodata";
import { loadAddressPins } from "./lib/geo/addressPins";
import { initTheme, applyTheme } from "./lib/theme";
import { startOrientationWatch } from "./lib/orientation";
import { isNativeApp } from "./lib/native";

// Auto-update for installed PWAs: the service worker is registered in
// autoUpdate mode (new versions skipWaiting + claim + reload the page).
// Update checks run on launch, every 15 minutes, whenever the app comes
// back to the foreground, and when connectivity returns — installed users
// pick up deploys without any manual cache clearing.
//
// NATIVE APP: NO service worker, ever. The APK bundles all assets locally
// (offline is inherent, updates ship as APKs), so a SW adds nothing — and
// its first-install activate+claim RELOADED the WebView a few seconds
// after boot (the "flicker"): grants arriving into that mid-teardown page
// were the last first-run crash, and the post-reload boot was the gate
// screen appearing twice. Also unregister any SW left by older versions.
console.info(`Chennai GPS Camera build ${__BUILD_TS__}`);
if (isNativeApp()) {
  void navigator.serviceWorker
    ?.getRegistrations?.()
    .then((rs) => {
      for (const r of rs) void r.unregister();
    })
    .catch(() => {});
} else {
  registerSW({
    immediate: true,
    onRegisteredSW(_url, registration) {
      if (!registration) return;
      const check = () => void registration.update().catch(() => {});
      check();
      window.setInterval(check, 15 * 60 * 1000);
      document.addEventListener("visibilitychange", () => {
        if (!document.hidden) check();
      });
      window.addEventListener("online", check);
    },
  });
}

// Kick off everything the first shutter tap depends on, in parallel with
// the first render — camera pre-warm happens in CameraView's mount effect.
initTheme(); // system theme immediately; re-applied once settings hydrate
startOrientationWatch(); // in-place UI rotation for landscape shooting

// Releasing the microphone is not enough to bring a user's music back, and
// the camera screen's own handler only runs while that screen is mounted.
// This is global and covers the gallery, settings, and a swipe-away that
// never delivers a visibilitychange.
function releaseAudioOnBackground(): void {
  const release = () => {
    stopMeter();
    // the meter usually rides the CAMERA's audio track, which stopMeter
    // deliberately does not stop because the camera owns it — so the mic
    // stayed open unless the camera view itself happened to be mounted
    camera.stop();
    void nativeAudioFocus(false);
  };
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) release();
  });
  window.addEventListener("pagehide", release);
  window.addEventListener("freeze", release);
}
releaseAudioOnBackground();

void hydrateSettings().then(() => {
  applyTheme();
  // addresses chosen by hand for particular spots (geo/addressPins.ts)
  void loadAddressPins();
  // Recordings the app was killed in the middle of are rebuilt from their
  // stored chunks (lib/video/recover.ts). After hydration: saving needs
  // the settings, and it must run before the user can start a new one.
  void import("./lib/video/recover").then((m) => m.recoverInterruptedRecordings());
  // Native: geolocation NEVER starts before the location grant is
  // confirmed — an ungranted watchPosition fires the WebView geolocation
  // relay, whose grant callback was the first-run crash. FAIL-SAFE: an
  // unknown state (null) also waits rather than risking the relay.
  // Web: immediate as always (the browser prompt is fine there).
  void (async () => {
    const { isNativeApp, checkNativePermissions } = await import("./lib/native");
    if (!isNativeApp()) {
      startLocation();
      return;
    }
    // grant events from either the native ActivityCompat result or any
    // legacy path; startLocation() is idempotent so both may fire
    window.addEventListener("gpscamLocationGranted", () => startLocation());
    window.addEventListener("gpscam:perms-granted", () => startLocation());
    const s = await checkNativePermissions();
    if (s?.location) startLocation();
  })();
  startCompass();
  startLiveAddress();
  initBackfill();
  initLateFix();
  initUpdateCheck();
  initDownloadQueue();
});
warmGeodata();

// Ask the browser to never evict this origin's storage — the in-app
// gallery lives in IndexedDB and must survive storage pressure.
void navigator.storage?.persist?.().catch(() => {});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
