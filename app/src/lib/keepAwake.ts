/**
 * Keep the screen on while a video records.
 *
 * Users reported recordings "stopping at 15 seconds". Nothing in the app
 * limits a clip: the phone's own screen timeout (15 s on many phones)
 * turned the screen off, the page went hidden, and the camera screen
 * stops and files a recording when it is hidden — as it must when the
 * user really leaves. So the screen has to stay on for as long as the
 * recording runs, the way every camera app keeps it on.
 *
 * Android app: the window's FLAG_KEEP_SCREEN_ON (NativeBridge.keepScreenOn).
 * The WebView has no Screen Wake Lock API, and the flag needs no permission.
 * Browsers and the iPhone web app: the Screen Wake Lock API (Chrome 84+,
 * Safari 16.4+; in an iPhone home-screen app, iOS 18.4+). The browser
 * drops that lock whenever the page is hidden, so it is taken again when
 * the page comes back while still wanted.
 *
 * Best-effort throughout: where neither exists the phone's timeout
 * applies, as before.
 */
import { isNativeApp } from "./native";

interface KeepScreenOnBridge {
  keepScreenOn?(opts: { on: boolean }): Promise<void>;
}

interface WakeLockSentinelLike {
  released: boolean;
  release(): Promise<void>;
}

let wanted = false;
let sentinel: WakeLockSentinelLike | null = null;
let listening = false;

function nativeBridge(): KeepScreenOnBridge | undefined {
  return (window as unknown as { Capacitor?: { Plugins?: { NativeBridge?: KeepScreenOnBridge } } })
    .Capacitor?.Plugins?.NativeBridge;
}

async function takeWebLock(): Promise<void> {
  const wl = (navigator as Navigator & {
    wakeLock?: { request(type: "screen"): Promise<WakeLockSentinelLike> };
  }).wakeLock;
  if (!wl || document.hidden || (sentinel && !sentinel.released)) return;
  try {
    const s = await wl.request("screen");
    // switched off while the request was in flight
    if (!wanted) {
      void s.release().catch(() => {});
      return;
    }
    sentinel = s;
  } catch {
    // refused (battery saver, not allowed here) — the timeout applies
  }
}

function onVisible(): void {
  if (wanted && !document.hidden) void takeWebLock();
}

/** Hold the screen on (true) or hand it back to the phone's timeout. */
export async function keepScreenAwake(on: boolean): Promise<void> {
  if (on === wanted) return;
  wanted = on;
  if (isNativeApp()) {
    const b = nativeBridge();
    if (b?.keepScreenOn) {
      try {
        await b.keepScreenOn({ on });
        return;
      } catch {
        // an APK older than the method — try the web lock below
      }
    }
  }
  if (on) {
    if (!listening) {
      document.addEventListener("visibilitychange", onVisible);
      listening = true;
    }
    await takeWebLock();
  } else {
    const s = sentinel;
    sentinel = null;
    if (s && !s.released) await s.release().catch(() => {});
  }
}
