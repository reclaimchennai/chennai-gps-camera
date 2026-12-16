import { UpdateBanner } from "./UpdateBanner";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { camera, type CameraEngine } from "../lib/camera";
import { qualityPlan } from "../lib/quality";
import { startMeter, stopMeter } from "../lib/audio/meter";
import {
  fileNativeRecording,
  startNativeRecording,
  stopNativeRecording,
  type NativeSession,
} from "../lib/video/nativeRecording";
import { nativeCamera } from "../lib/nativeCamera";
import { grabFrame, collectWatermarkData, getProfilePhoto } from "../lib/capture";
import { enqueueCapture, onPendingChange } from "../lib/captureQueue";
import { renderWatermark, type WatermarkAssets } from "../lib/watermark/render";
import { renderMiniMap } from "../lib/watermark/minimap";
import { renderLocationQr } from "../lib/watermark/qr";
import { loadCrest } from "../lib/watermark/crests";
import { nativeAudioFocus } from "../lib/native";
import { keepScreenAwake } from "../lib/keepAwake";
import { signStyle } from "../lib/watermark/chennaiSign";
import { latLngToDigipin } from "../lib/geo/digipin";
import { useLiveStore, useSettingsStore } from "../store";
import { physicalRotation } from "../lib/orientation";
import { attachHidden, canvasRecordMode, probeCanvasRecording } from "../lib/video/canvasRecordProbe";
import { addressPinsVersion } from "../lib/geo/addressPins";
import AddressPicker from "./AddressPicker";
import {
  isNativeApp,
  checkNativePermissions,
  ensureCameraPermissions,
  requestLocationPermissionNative,
  setShutterKeys,
} from "../lib/native";
import { navigate } from "../nav";
import { hapticTap, hapticDouble } from "../lib/haptics";
import { listMedia, getBlob, newId, SavedAsDownload, storageWorks } from "../lib/db";
import { detectFaces, type DetectedBox } from "../lib/detect/faces";
import { BoxTracker } from "../lib/detect/tracker";
import { pickRecordingMime } from "../lib/video/postprocess";
import { DurableRecording } from "../lib/video/durableRecording";
import { saveRecording } from "../lib/video/saveRecording";
import {
  Zap,
  ZapOff,
  SwitchCamera,
  Settings,
  Images,
  Camera,
  Lock,
  LockOpen,
  MapPinOff,
} from "lucide-react";

type Mode = "photo" | "video";

// 1×1 black PNG — used as the viewfinder <video> poster so the
// pre-stream gap renders dark instead of the UA play-button overlay.
const BLACK_POSTER =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC";

/** ".6×", "1×", "3×", "2.5×" — trims the pointless trailing zero. */
function fmtZoom(z: number): string {
  const s = z < 1 ? z.toFixed(1).replace(/^0/, "") : z.toFixed(1);
  return `${s.endsWith(".0") ? s.slice(0, -2) : s}×`;
}

export default function CameraView({ active }: { active: boolean }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const overlayRef = useRef<HTMLCanvasElement>(null);
  /** Blur only. Separate from the card so it can follow a face at frame
   *  rate without paying to re-render the watermark sixty times a second. */
  const blurRef = useRef<HTMLCanvasElement>(null);
  const freezeRef = useRef<HTMLCanvasElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);

  const [mode, setMode] = useState<Mode>("photo");
  // true once the stream is genuinely painting, so the viewfinder zone can
  // stay flat black until then instead of showing a stray couple of pixels
  const [videoLive, setVideoLive] = useState(false);
  const livePollRef = useRef(0);
  // Poll instead of trusting media events: in the Android WebView the
  // 'emptied'/'loadeddata' pair does not fire reliably across srcObject
  // swaps, which left the collapsed <video> visible as a white speck in
  // the middle of the launch screen.
  const armLivePoll = useCallback(() => {
    // hide the stale element SYNCHRONOUSLY — the React state lands a frame
    // later, and that frame is the milliseconds-long flash of old picture
    // still visible on resume
    if (boxRef.current) boxRef.current.dataset.live = "false";
    setVideoLive(false);
    cancelAnimationFrame(livePollRef.current);
    const poll = () => {
      // the web <video>, or the native preview's own stream state
      if (camera.previewLive(videoRef.current)) setVideoLive(true);
      else livePollRef.current = requestAnimationFrame(poll);
    };
    livePollRef.current = requestAnimationFrame(poll);
  }, []);
  const [ready, setReady] = useState(false);
  // false once the browser is known to keep nothing (a private tab):
  // said on screen, before anything is taken, not after it is lost
  const rawToldRef = useRef(false);
  const [storageOk, setStorageOk] = useState(true);
  const [storageNoted, setStorageNoted] = useState(false);
  useEffect(() => {
    void storageWorks().then(setStorageOk);
  }, []);
  /** which camera is running — the native one draws behind the page */
  const [engine, setEngine] = useState<CameraEngine>("web");
  // Video mode in the browser: find out, once per browser, whether it can
  // record the composited canvas at all (iOS has recorded it black). Not
  // during a recording, and not before the camera shows frames.
  useEffect(() => {
    if (mode !== "video" || engine !== "web" || !ready || canvasRecordMode()) return;
    const t = window.setTimeout(() => {
      const v = videoRef.current;
      if (v?.videoWidth && !recorderRef.current) void probeCanvasRecording(v);
    }, 1500);
    return () => window.clearTimeout(t);
  }, [mode, engine, ready]);

  /**
   * The viewfinder's size. It never exceeds the zone, whatever the screen
   * or system-bar sizes: the real space is measured, not guessed, so the
   * watermark card (anchored to the video bottom) is always visible.
   *
   * Video fills the zone, cropping what does not fit (the owner's call).
   * A photo shows its whole frame. A 4:3 frame filling a tall phone screen
   * would lose almost half its width off the sides, and the point of the
   * 4:3 frame is to see what the phone's own camera sees.
   */
  useEffect(() => {
    const vp = viewportRef.current;
    const box = boxRef.current;
    if (!vp || !box) return;
    const apply = () => {
      // while the screen is display:none everything measures 0; writing that
      // in would collapse the viewfinder on the way back
      if (!vp.clientHeight || !vp.clientWidth) return;
      let w = vp.clientWidth;
      let h = vp.clientHeight;
      let aspect = mode === "photo" ? frameAspect() : 0;
      // short over long: the viewfinder is upright with the screen. A
      // browser that has turned the page to landscape turns the camera's
      // frames with it, so there the frame is long over short; kept
      // portrait, it was a small upright box in the middle of a wide
      // screen (reported on an iPhone with rotation unlocked).
      if (aspect && vp.clientWidth > vp.clientHeight) aspect = 1 / aspect;
      if (aspect) {
        w = Math.min(w, h * aspect);
        h = w / aspect;
      }
      box.style.setProperty("--vph", `${Math.round(h)}px`);
      box.style.setProperty("--vpw", `${Math.round(w)}px`);
      // A 4:3 photo frame on a tall phone is shorter than the zone. Pinned
      // to the very top it sat under the status bar and the flash and
      // settings buttons, and left a black band of a quarter of the screen
      // above the controls. Like the phone's own camera, the frame starts
      // below the top buttons when there is room for that, and the band
      // shrinks by as much.
      const top = document.querySelector(".cam-top");
      const room = vp.clientHeight - h;
      let drop = 0;
      if (top && room > 0) {
        const below = top.getBoundingClientRect().bottom - vp.getBoundingClientRect().top + 8;
        drop = Math.max(0, Math.min(room, below));
      }
      const was = box.style.marginTop;
      box.style.marginTop = drop ? `${Math.round(drop)}px` : "";
      // a move is not a resize: the native preview follows by hand
      if (box.style.marginTop !== was) camera.syncViewport();
    };
    const frameAspect = (): number => {
      let a = 0;
      let b = 0;
      if (camera.engine === "native") {
        a = camera.native.info?.stillW ?? 0;
        b = camera.native.info?.stillH ?? 0;
      } else {
        a = videoRef.current?.videoWidth ?? 0;
        b = videoRef.current?.videoHeight ?? 0;
      }
      return a && b ? Math.min(a, b) / Math.max(a, b) : 0;
    };
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(vp);
    // the frame's shape is known once the stream's first frame is
    const v = videoRef.current;
    v?.addEventListener("resize", apply);
    v?.addEventListener("loadedmetadata", apply);
    // the phone camera changed mode in place: its frame shape is new
    window.addEventListener("gpscam:frame-shape", apply);
    return () => {
      ro.disconnect();
      v?.removeEventListener("resize", apply);
      v?.removeEventListener("loadedmetadata", apply);
      window.removeEventListener("gpscam:frame-shape", apply);
    };
  }, [mode, engine]);

  // A phone-camera recording that ended without the stop button — an
  // error, or the app leaving the screen — is still in the gallery (the
  // phone put it there); file it in the app too.
  useEffect(() => {
    const p = nativeCamera();
    if (!p) return;
    let handle: { remove(): Promise<void> | void } | null = null;
    let gone = false;
    void Promise.resolve(
      p.addListener("recorded", (d) => {
        const res = d as unknown as Parameters<typeof fileNativeRecording>[0];
        if (res.asked) return;
        nativeRecRef.current?.stopFeed();
        nativeRecRef.current = null;
        setRecording(false);
        void fileNativeRecording(res).then((saved) => {
          if (saved?.thumb) updateThumbRef.current?.(saved.record.id, saved.thumb);
        });
      })
    ).then((h) => {
      if (gone) void h.remove();
      else handle = h;
    });
    return () => {
      gone = true;
      void handle?.remove();
    };
  }, []);
  const [camError, setCamError] = useState<string | null>(null);
  /** Whether the lamp is actually burning — derived, not the setting. */
  const [torch, setTorch] = useState(false);
  const liveBlur = useSettingsStore((st) => st.settings.liveFaceBlur);
  const flashMode = useSettingsStore((st) => st.settings.flashMode);
  const setSettings = useSettingsStore((st) => st.setSettings);
  const [zoomLabel, setZoomLabel] = useState<string | null>(null);
  // Lens stops (.6 / 1 / 3 …) shown ONLY while zooming, then faded out —
  // a permanent chip row would sit on top of the social-handle watermark.
  const [zoomStops, setZoomStops] = useState<number[]>([]);
  const [zoomNow, setZoomNow] = useState(1);
  // The stop list itself; the row lives in the controls bar and is always
  // visible, so there is no longer anything to show and hide.
  const showZoomBar = useCallback(() => {
    setZoomStops(camera.zoomStops());
  }, []);
  const [thumbUrl, setThumbUrl] = useState<string | null>(null);
  const [flashFx, setFlashFx] = useState(0);
  /** The lamp state last asked of the camera (see the flash effect). */
  const torchAsked = useRef(false);
  const torchBusy = useRef(0);
  const [focusPos, setFocusPos] = useState<{ x: number; y: number; key: number } | null>(null);
  // Samsung-style focus UI: exposure slider under the ring + AF lock
  const [evInfo, setEvInfo] = useState<{ min: number; max: number; step: number } | null>(null);
  const [evVal, setEvVal] = useState(0);
  const [afLocked, setAfLocked] = useState(false);
  // Confirmation, not a permanent badge: two seconds, then it clears —
  // and the two seconds start when the focus cluster gets out of the way,
  // because the chip is hidden while that is on screen (the padlock there
  // is already showing the state). Counting from the tap instead meant the
  // window expired before the chip could ever be seen.
  const [afChip, setAfChip] = useState(false);
  const afChipPending = useRef(false);
  const afChipTimer = useRef(0);
  const flashAfChip = useCallback(() => {
    afChipPending.current = true;
  }, []);
  const focusHideTimer = useRef(0);
  const pinching = useRef(false);
  const tapCandidate = useRef<{ x: number; y: number } | null>(null);
  const lastZoomApply = useRef(0);

  /** Restart the auto-hide timer (any interaction keeps the UI alive). */
  const keepFocusUi = useCallback(() => {
    window.clearTimeout(focusHideTimer.current);
    focusHideTimer.current = window.setTimeout(() => setFocusPos(null), 2500);
  }, []);

  const evDragging = useRef(false);
  /**
   * Exposure from a pointer position, projected onto the slider's own axis.
   * Works at any rotation: the cluster turns with the device, so "along the
   * slider" is not "along the screen".
   */
  const applyEvFromPointer = useCallback(
    (clientX: number, clientY: number, el: HTMLElement) => {
      const info = camera.exposureInfo();
      if (!info) return;
      const r = el.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const rot = (useLiveStore.getState().uiRotation * Math.PI) / 180;
      const ax = Math.cos(rot);
      const ay = Math.sin(rot);
      // half the slider's VISUAL length along its own axis
      const half = (Math.abs(ax) > 0.5 ? r.width : r.height) / 2;
      if (half <= 0) return;
      const proj = (clientX - cx) * ax + (clientY - cy) * ay;
      const t = Math.min(1, Math.max(-1, proj / half));
      const raw = info.min + ((t + 1) / 2) * (info.max - info.min);
      const step = info.step || 0.1;
      const v = Math.round(raw / step) * step;
      const clamped = Math.min(info.max, Math.max(info.min, v));
      setEvVal(clamped);
      void camera.setExposure(clamped);
      keepFocusUi();
    },
    [keepFocusUi]
  );

  useEffect(() => {
    if (!afLocked) {
      afChipPending.current = false;
      setAfChip(false);
      return;
    }
    if (focusPos || !afChipPending.current) return;
    afChipPending.current = false;
    setAfChip(true);
    window.clearTimeout(afChipTimer.current);
    afChipTimer.current = window.setTimeout(() => setAfChip(false), 2000);
  }, [afLocked, focusPos]);

  const showFocusUi = useCallback(
    (x: number, y: number) => {
      // The group is ring + brightness + zoom stops stacked downward, so
      // a tap near an edge would push the lower rows off-screen. Keep the
      // whole cluster inside the viewport instead of just the ring.
      const box = boxRef.current?.getBoundingClientRect();
      const halfW = 105; // widest row (the stops) is ~200px
      const below = 150; // ring centre to the bottom of the stops
      const above = 46; // ring centre to the top of the padlock
      if (box) {
        const rot =
          ((useLiveStore.getState().uiRotation % 360) + 360) % 360;
        if (rot === 90 || rot === 270) {
          // the cluster is rotated: it now extends along screen-X
          const lead = rot === 90 ? below : above;
          const tail = rot === 90 ? above : below;
          x = Math.min(box.right - tail, Math.max(box.left + lead, x));
          y = Math.min(box.bottom - halfW, Math.max(box.top + halfW, y));
        } else {
          x = Math.min(box.right - halfW, Math.max(box.left + halfW, x));
          y = Math.min(box.bottom - below, Math.max(box.top + above, y));
        }
      }
      setFocusPos({ x, y, key: Date.now() });
      const info = camera.exposureInfo();
      setEvInfo(info ? { min: info.min, max: info.max, step: info.step } : null);
      if (info) setEvVal(info.value);
      keepFocusUi();
    },
    [keepFocusUi, showZoomBar]
  );
  const [toast, setToast] = useState<string | null>(null);
  /** the "Address here" chooser (Settings → Choose the address by hand) */
  const [addrOpen, setAddrOpen] = useState(false);
  const [recording, setRecording] = useState(false);
  const [recSeconds, setRecSeconds] = useState(0);
  // live watermark card rect (rotated drawing space) from the overlay loop
  const cardInfoRef = useRef<{
    rect: { x: number; y: number; width: number; height: number } | null;
    rot: number;
    w: number;
    h: number;
  } | null>(null);
  const [recPos, setRecPos] = useState<{ left: number; top: number } | null>(null);
  // capture-in-flight UX: a preview that flies into the gallery button
  // and a pulse on the button while the real file finishes saving
  const [flyImg, setFlyImg] = useState<{ src: string; key: number } | null>(null);
  const [saving, setSaving] = useState(0);

  const settings = useSettingsStore((s) => s.settings);
  // physical device rotation → in-place icon/overlay rotation (camera-app
  // style; the layout itself never reflows)
  const uiRot = useLiveStore((s) => s.uiRotation);
  // subscribed, not read from getState(): this has to re-render the moment
  // the fix degrades, which is the only warning before the shutter
  const gpsStatus = useLiveStore((s) => s.gpsStatus);
  const fixAccuracy = useLiveStore((s) => s.fix?.accuracy);

  const recorderRef = useRef<MediaRecorder | null>(null);
  /** a recording on the phone camera (lib/video/nativeRecording.ts) */
  const nativeRecRef = useRef<NativeSession | null>(null);
  const finishNativeRef = useRef<((s: NativeSession) => Promise<void>) | null>(null);
  const updateThumbRef = useRef<((id: string, blob: Blob) => void) | null>(null);
  const recStartRef = useRef(0);
  const modeRef = useRef<Mode>("photo");
  modeRef.current = mode;

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast((t) => (t === msg ? null : t)), 2200);
  }, []);

  // ---- camera lifecycle (pre-warm on mount, §2) ---------------------
  // One stream serves both modes — startCam only runs on mount, camera
  // flip, and visibility restore. Photo/video switching never touches it.
  // iOS browser-tab sessions cannot persist camera/mic/location grants
  // across reloads (WebKit policy — Firefox/Chrome on iOS inherit it), so
  // those users get re-prompted every visit. Installing to the Home
  // Screen fixes it (standalone apps keep grants) — surface that once.
  const [iosHint, setIosHint] = useState(false);
  useEffect(() => {
    if (isNativeApp()) return;
    const standalone =
      window.matchMedia?.("(display-mode: standalone)").matches ||
      (navigator as { standalone?: boolean }).standalone === true;
    const isIos =
      /iPad|iPhone|iPod/.test(navigator.userAgent) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    if (isIos && !standalone && !localStorage.getItem("gpscam-ios-a2hs")) {
      setIosHint(true);
    }
  }, []);

  // First-run permission gate (native): NOTHING camera-related runs until
  // the Android permissions are actually held. getUserMedia racing the OS
  // dialogs is what poisoned the first launch (WebView caches the denial
  // for the page's lifetime — black camera until restart, capacitor#6881),
  // so the ONLY first-run prompt source is the explicit gate button below.
  //   "unknown"  → still checking (native boot)
  //   "needed"   → show the Enable-camera gate instead of a black box
  //   "denied"   → user refused; point at system settings
  //   "granted"  → normal camera lifecycle
  const [permState, setPermState] = useState<
    "unknown" | "needed" | "denied" | "granted"
  >(() => (isNativeApp() ? "unknown" : "granted"));
  useEffect(() => {
    if (!isNativeApp()) return;
    void (async () => {
      // The bridge can answer null — plugin not ready yet, or an older
      // build. Treating that as "granted" was catastrophic on a FRESH
      // INSTALL: the gate never rendered, nothing ever asked for
      // permissions, and the camera simply failed. Never infer a grant
      // from a missing answer; retry, then find out for real.
      let s = await checkNativePermissions();
      for (let i = 0; i < 5 && s === null; i++) {
        await new Promise((r) => window.setTimeout(r, 400));
        s = await checkNativePermissions();
      }
      if (s === null) {
        // no usable bridge: ask the camera itself. A refusal means we must
        // show the gate; anything else means we can proceed.
        try {
          const probe = await navigator.mediaDevices.getUserMedia({ video: true });
          for (const t of probe.getTracks()) t.stop();
          setPermState("granted");
        } catch (e) {
          const name = (e as { name?: string })?.name;
          setPermState(
            name === "NotAllowedError" || name === "SecurityError"
              ? "needed"
              : "granted"
          );
        }
        return;
      }
      setPermState(s.camera ? "granted" : "needed");
      // resume an interrupted first-run flow: camera already granted but
      // location missing (e.g. the app died between the split steps) →
      // finish the solo location request once the camera is up
      if (s.camera && !s.location) {
        window.setTimeout(() => void requestLocationPermissionNative(), 1500);
      }
    })();
  }, []);
  const permRequesting = useRef(false);
  const [permBusy, setPermBusy] = useState(false);
  const requestPermissions = useCallback(async () => {
    // SPLIT flow — camera + mic first (viewfinder comes alive), location
    // solo afterwards. Two hard-won rules encoded here:
    //  1. NEVER trust the request promise alone: fast grants can lose the
    //     plugin callback (field report: gate reappeared, needed a second
    //     tap). A state POLL runs alongside, so the UI converges on the
    //     truth no matter what happened to the callback.
    //  2. NEVER start the camera inside the result-dispatch window: fast
    //     grants crashed there. A settle delay lets the activity finish
    //     resuming before getUserMedia runs.
    if (permRequesting.current) return;
    permRequesting.current = true;
    setPermBusy(true);
    try {
      const req = ensureCameraPermissions().then(
        (s) => s === null || s.camera
      );
      const poll = (async () => {
        for (let i = 0; i < 40; i++) {
          await new Promise((r) => window.setTimeout(r, 1000));
          const s = await checkNativePermissions();
          if (s?.camera) return true;
        }
        return false;
      })();
      let granted = await Promise.race([req, poll]);
      if (!granted) {
        // request path said no (or timed out) — trust a fresh state check
        granted = (await checkNativePermissions())?.camera ?? false;
      }
      if (granted) {
        // settle: let the permission dialogs fully dismiss and the
        // activity resume before the first getUserMedia
        await new Promise((r) => window.setTimeout(r, 700));
        setPermState("granted");
        window.setTimeout(() => void requestLocationPermissionNative(), 2000);
      } else {
        setPermState("denied");
      }
    } finally {
      permRequesting.current = false;
      setPermBusy(false);
    }
  }, []);

  const pendingShots = useRef(0);
  /**
   * How many taps may stack up behind a grab.
   *
   * Not a taste value: every remembered shot becomes a full-resolution
   * canvas waiting in the background queue, so this is a memory ceiling
   * wearing a count. Roughly 8 MB a frame at 1080p, ~33 MB at 4K — 24 is
   * generous for a thumb and survivable on a low-RAM phone because the
   * queue frees each frame the moment its photo is written.
   */
  const MAX_QUEUED_SHOTS = 24;
  const doCaptureRef = useRef<(() => Promise<void>) | null>(null);
  const camStarting = useRef(false);
  /** last seen video time, and since when — for the stall watchdog */
  const stallRef = useRef({ t: -1, since: 0 });
  const startCamRef = useRef<((m?: Mode) => Promise<void>) | null>(null);
  const startCam = useCallback(async (_m?: Mode) => {
    if (camStarting.current) return;
    camStarting.current = true;
    setReady(false);
    setCamError(null);
    // Only claim the microphone when this session needs it (video mode or
    // the noise-level watermark field). In photo mode without that field,
    // other apps keep their access to the mic while our viewfinder is up.
    // Video needs the microphone. Photo mode does NOT hold it just to keep
    // a live noise reading on screen — recording audio stops other apps'
    // music on Android, and a viewfinder sitting idle has no business
    // silencing the user's music. A short reading is taken at capture
    // instead (see doCapture).
    const forMode = _m ?? modeRef.current;
    // The noise field does not count: photo mode samples it once at the
    // shutter (sampleNoiseOnce). Holding the mic for it stopped music, and
    // every switch back from video restarts the camera through here.
    camera.audioWanted = forMode === "video";
    // photos from the phone's own camera; recordings, and live face blur,
    // composite from the web stream
    // The phone camera for photos, and for video when this APK records
    // natively; live face blur samples the web stream, so it keeps the
    // web camera for both.
    camera.nativeWanted =
      !useSettingsStore.getState().settings.liveFaceBlur &&
      (forMode === "photo" || camera.native.recordsVideo);
    // full 4:3 frame for photos, the stabilised 16:9 profile for video
    camera.frameShape = forMode;
    // The box must be known before the first start, or that start cannot
    // choose the phone camera: launch then opened the web camera, closed
    // it and opened the phone camera — twice the wait for a viewfinder.
    // (Refs are attached before any effect runs; the effect below keeps
    // it current after that.)
    camera.setViewport(boxRef.current);
    // cover the zone NOW: the old stream's element keeps its last size, so
    // without this the poll still thought the picture was live and the
    // collapsed/stale <video> showed as the white speck on every resume
    armLivePoll();
    try {
      await camera.start();
      if (videoRef.current) camera.attach(videoRef.current);
      setEngine(camera.engine);
      setReady(true);
      setTorch(false);
      // fresh stream = fresh AF/exposure state
      setAfLocked(false);
      setFocusPos(null);
    } catch (e) {
      const name = (e as { name?: string })?.name;
      if (name === "NotAllowedError" || name === "SecurityError") {
        // A refusal USUALLY means the permission is not held — that is why
        // the gate reappears here (v1.12.7, where a fresh install could
        // otherwise never be granted anything). But the browser also
        // refuses transiently: a tab reopened before the previous camera
        // has been released answers NotAllowedError once and succeeds a
        // moment later. Flipping straight to the gate on that made the web
        // app demand "Enable camera" on every launch when the permission
        // was already granted. So ask the browser what it actually holds
        // before concluding anything.
        let held = false;
        try {
          const st = await navigator.permissions?.query({
            name: "camera" as PermissionName,
          });
          held = st?.state === "granted";
        } catch {
          // no Permissions API for camera — trust the error
        }
        if (held) {
          // transient: retry shortly, do not accuse the user of a denial
          window.setTimeout(() => {
            if (!camStarting.current) void startCamRef.current?.(modeRef.current);
          }, 400);
        } else {
          setPermState((p) => (p === "granted" ? "needed" : p));
        }
      } else {
        setCamError(
          "Camera unavailable. Check that permission is granted and no other app is using it."
        );
      }
    } finally {
      camStarting.current = false;
    }
  }, [armLivePoll]);
  startCamRef.current = startCam;

  // Self-heal: transient start failures (camera busy after a phone call,
  // slow HAL) retry quietly. Only runs once permissions are held, so it
  // can no longer race a permission dialog.
  useEffect(() => {
    if (!active || ready || permState !== "granted") return;
    let tries = 0;
    const t = window.setInterval(() => {
      if (tries++ >= 10) {
        window.clearInterval(t);
        return;
      }
      if (!camStarting.current) void startCam(modeRef.current);
    }, 3000);
    return () => window.clearInterval(t);
  }, [active, ready, permState, startCam]);

  useEffect(() => {
    if (permState !== "granted") return;
    void startCam(modeRef.current);
    const onVis = () => {
      if (document.hidden) {
        recorderRef.current?.stop();
        // a phone-camera recording is stopped (and filed) before the
        // camera closes under it
        const ns = nativeRecRef.current;
        if (ns) {
          nativeRecRef.current = null;
          void finishNativeRef.current?.(ns);
        }
        camera.stop();
        stopMeter();
        // hand the music back on the way out; stopMeter covers the meter's
        // own mic, this covers a recording's
        void nativeAudioFocus(false);
      } else {
        void startCam(modeRef.current);
      }
    };
    document.addEventListener("visibilitychange", onVis);
    // capture-quality change in Settings: restart so the new preview size
    // takes effect without the user having to leave and come back
    const onRestart = () => void startCam(modeRef.current);
    window.addEventListener("gpscam:restart-camera", onRestart);
    return () => {
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("gpscam:restart-camera", onRestart);
      camera.stop();
    };
  }, [permState, startCam]);

  // ---- live sound meter (watermark "Sound level" field) ---------------
  const soundOn = useSettingsStore((s) => s.watermark.fields.soundLevel);
  // Only VIDEO mode meters continuously. The noise field is on by default,
  // and metering it in photo mode held the microphone for the whole
  // session — which is what stopped the user's music the moment the app
  // opened. Photo mode takes a ~0.6 s reading at capture instead
  // (sampleNoiseOnce), so the saved card still carries a level and the
  // mic is handed straight back.
  useEffect(() => {
    if (!active || !ready || !soundOn || mode !== "video") {
      stopMeter();
      return;
    }
    startMeter(camera.stream);
    return () => stopMeter();
  }, [active, ready, soundOn, mode]);

  // Photos are a 4:3 frame (or the phone's camera), recordings a 16:9 web
  // stream: when the mode (or live blur, or the engine setting) asks for
  // the other camera or shape, swap. Re-checked whenever a start finishes,
  // so a switch tapped while the camera was still starting is not lost.
  const engineSetting = useSettingsStore((st) => st.settings.cameraEngine);
  /**
   * The last frame, held (softly blurred) over the viewfinder while one
   * camera hands over to the other. The handover itself takes a moment —
   * photos and video run on different cameras — but it no longer shows
   * as a black screen: the picture stays and the live one fades in.
   */
  const [swapImg, setSwapImg] = useState<{ src: string; mirror: boolean } | null>(null);
  const [swapOut, setSwapOut] = useState(false);
  const grabSwapFrame = useCallback(async (): Promise<{ src: string; mirror: boolean } | null> => {
    if (camera.engine === "native") {
      const src = await camera.native.snapshot(720);
      return src ? { src, mirror: false } : null;
    }
    const v = videoRef.current;
    if (!v || !v.videoWidth) return null;
    try {
      const c = document.createElement("canvas");
      const k = Math.min(1, 720 / v.videoWidth);
      c.width = Math.round(v.videoWidth * k);
      c.height = Math.round(v.videoHeight * k);
      c.getContext("2d")?.drawImage(v, 0, 0, c.width, c.height);
      return { src: c.toDataURL("image/jpeg", 0.7), mirror: camera.facing === "user" };
    } catch {
      return null;
    }
  }, []);
  useEffect(() => {
    if (!active || !ready || camStarting.current) return;
    const nativeWanted = !liveBlur && (mode === "photo" || camera.native.recordsVideo);
    // the phone camera changes mode in place, behind its own last frame
    if (camera.canSwitchInPlace(mode, nativeWanted)) {
      camera.nativeWanted = nativeWanted;
      camera.audioWanted = mode === "video";
      void (async () => {
        if (!(await camera.switchModeInPlace(mode))) void startCam(mode);
        else window.dispatchEvent(new Event("gpscam:frame-shape"));
      })();
      return;
    }
    if (!camera.needsRestartFor(mode, nativeWanted)) return;
    void (async () => {
      const frame = await grabSwapFrame();
      if (frame) {
        setSwapOut(false);
        setSwapImg(frame);
      }
      void startCam(mode);
    })();
  }, [active, ready, mode, liveBlur, engineSetting, startCam, grabSwapFrame]);
  // the new camera is live: let the held frame go
  useEffect(() => {
    if (!swapImg || !videoLive) return;
    setSwapOut(true);
    const t = window.setTimeout(() => setSwapImg(null), 260);
    return () => window.clearTimeout(t);
  }, [swapImg, videoLive]);

  // The native preview is a view behind the page, laid under the
  // viewfinder box: keep it there, show it only with the camera screen,
  // and make the page see-through above it while it is up.
  useEffect(() => {
    const box = boxRef.current;
    camera.setViewport(box);
    if (!box) return;
    const ro = new ResizeObserver(() => camera.syncViewport());
    ro.observe(box);
    return () => {
      ro.disconnect();
      camera.setViewport(null);
    };
  }, []);
  useEffect(() => {
    const on = active && engine === "native";
    document.documentElement.classList.toggle("native-cam", on);
    camera.setPreviewVisible(active);
    if (on) camera.syncViewport();
    return () => document.documentElement.classList.remove("native-cam");
  }, [active, engine]);

  const switchMode = useCallback(
    (m: Mode) => {
      if (m === modeRef.current || recording) return;
      // On the web camera, no restart: the shared stream keeps running, so
      // the switch is instant and torch/zoom/meter state all survive. With
      // the phone camera taking photos, the effect above swaps cameras —
      // the price of real zoom and focus, paid once per switch.
      setMode(m);
    },
    [recording]
  );

  // ---- last-capture thumbnail ----------------------------------------
  useEffect(() => {
    void (async () => {
      const items = await listMedia();
      if (items[0]) {
        const t = await getBlob(items[0].id, "thumb");
        if (t) setThumbUrl(URL.createObjectURL(t));
      }
    })();
  }, []);

  const updateThumb = useCallback((_id: string, blob: Blob) => {
    setThumbUrl((old) => {
      if (old) URL.revokeObjectURL(old);
      return URL.createObjectURL(blob);
    });
  }, []);
  updateThumbRef.current = updateThumb;

  // ---- live watermark overlay (§4 step 2) -----------------------------
  const assetsRef = useRef<WatermarkAssets>({});
  // EXPERIMENTAL live face blur: latest detection results in video-natural
  // pixels (padded); detection runs throttled and never blocks drawing
  const liveBoxesRef = useRef<DetectedBox[]>([]);
  /** Carries the boxes forward between detections — see detect/tracker.ts. */
  const trackerRef = useRef(new BoxTracker());
  /** Ticks since the pose fallback last ran. */
  const poseTickRef = useRef(0);
  const detectBusyRef = useRef(false);
  const detectCanvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    if (!active) return;
    let stop = false;

    void getProfilePhoto().then((p) => {
      assetsRef.current.profilePhoto = p;
    });

    let lastSig: unknown[] = [];
    const draw = () => {
      if (stop) return;
      // Pinching: the card can't change meaningfully mid-gesture, and a
      // full-canvas watermark re-render per zoom step is what made the
      // overlay stutter in the Android WebView. Skip redraws entirely
      // while two fingers are down; the gesture end triggers a fresh one.
      if (pinching.current) return;
      const canvas = overlayRef.current;
      const video = videoRef.current;
      if (!canvas || !video) return;
      if (camera.engine === "native" ? !camera.native.streaming : video.videoWidth === 0) return;
      // Size from the BOX, never the video element: getBoundingClientRect
      // on the video includes the digital-zoom scale() transform, so the
      // card grew with every pinch and snapped back on release.
      const rect = (boxRef.current ?? video).getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.round(rect.width * dpr);
      const h = Math.round(rect.height * dpr);
      const { watermark, profile, settings: s } = useSettingsStore.getState();
      const live = useLiveStore.getState();

      // Skip repaints when nothing visible changed — a full-canvas
      // watermark render several times a second is what WebViews choke
      // on. Live blur patches sample the moving video, so they always
      // repaint.
      // Projected to NOW, not to the last detection: see detect/tracker.ts
      if (s.liveFaceBlur) {
        liveBoxesRef.current = trackerRef.current.at(performance.now());
      } else if (liveBoxesRef.current.length) {
        liveBoxesRef.current = [];
        trackerRef.current.clear();
      }
      const blurLive = s.liveFaceBlur && liveBoxesRef.current.length > 0;
      const sig: unknown[] = [
        w, h, Math.floor(Date.now() / 1000), live.db, live.fix,
        live.bearing == null ? null : Math.round(live.bearing),
        live.gpsStatus, live.address, live.lookupResult, watermark,
        profile, assetsRef.current.miniMap, assetsRef.current.profilePhoto,
        live.uiRotation, addressPinsVersion(),
      ];
      if (
        !blurLive &&
        sig.length === lastSig.length &&
        sig.every((v, i) => v === lastSig[i])
      ) {
        return;
      }
      lastSig = sig;

      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      const data = collectWatermarkData();
      ctx.clearRect(0, 0, w, h);

      // Held landscape: rotate the drawing space the same way the icons
      // rotate (CSS --ui-rot), so the card previews upright and in its
      // true landscape layout — exactly what the capture will bake in.
      const rot = live.uiRotation;
      let cardRect: { x: number; y: number; width: number; height: number } | null = null;
      if (rot === 90 || rot === -90) {
        ctx.save();
        if (rot === 90) {
          ctx.translate(w, 0);
          ctx.rotate(Math.PI / 2);
        } else {
          ctx.translate(0, h);
          ctx.rotate(-Math.PI / 2);
        }
        cardRect = renderWatermark(
          ctx, h, w, data, watermark, profile, assetsRef.current,
          { preview: true }
        );
        ctx.restore();
      } else {
        cardRect = renderWatermark(
          ctx, w, h, data, watermark, profile, assetsRef.current,
          { preview: true }
        );
      }
      // the recording timer positions itself off the live card (never over
      // it); rects are in the ROTATED drawing space, dims in canvas px
      cardInfoRef.current = { rect: cardRect, rot, w, h };
    };

    // throttled on-device detection for the live blur preview
    const detectTick = () => {
      const video = videoRef.current;
      if (!useSettingsStore.getState().settings.liveFaceBlur) {
        liveBoxesRef.current = [];
        trackerRef.current.clear();
        return;
      }
      if (detectBusyRef.current || !video || video.videoWidth === 0) return;
      detectBusyRef.current = true;
      // Stamp the frame, not the result: inference takes tens of
      // milliseconds and charging that to the velocity would make every
      // face look slower than it is.
      const grabbedAt = performance.now();
      // BlazeFace every tick to follow movement; the pose fallback — which
      // is full-body landmark estimation and the expensive one — every
      // fourth, so a face in profile is still found without paying for it
      // sixty times a minute.
      const withPose = poseTickRef.current++ % 4 === 0;
      // 512 (was 384): distant faces need more pixels to register in the
      // live preview too; still cheap enough for the 300 ms cadence
      const scale = 512 / Math.max(video.videoWidth, video.videoHeight);
      const dc = (detectCanvasRef.current ??= document.createElement("canvas"));
      dc.width = Math.max(1, Math.round(video.videoWidth * scale));
      dc.height = Math.max(1, Math.round(video.videoHeight * scale));
      dc.getContext("2d")?.drawImage(video, 0, 0, dc.width, dc.height);
      void detectFaces(dc, { thorough: false, pose: withPose })
        .then((boxes) => {
          const inv = 1 / scale;
          const scaled = (boxes ?? []).map((b) => {
            const padX = b.width * 0.15;
            const padY = b.height * 0.2;
            return {
              x: Math.max(0, b.x - padX) * inv,
              y: Math.max(0, b.y - padY) * inv,
              width: (b.width + padX * 2) * inv,
              height: (b.height + padY * 2) * inv,
              score: b.score,
            };
          });
          // A pose-less tick finding nothing is not evidence that a face
          // in profile has gone — BlazeFace could not see it in the first
          // place. Let the track age out instead of dropping it, or the
          // blur would flicker off three ticks in four.
          if (scaled.length === 0 && !withPose && liveBoxesRef.current.length) {
            return;
          }
          trackerRef.current.update(scaled, grabbedAt);
        })
        .finally(() => {
          detectBusyRef.current = false;
        });
    };

    // Refresh the cached mini-map when position/jurisdiction changes.
    const refreshMap = () => {
      const { fix, lookupResult } = useLiveStore.getState();
      const { watermark } = useSettingsStore.getState();
      if (!fix) return;
      if (watermark.fields.miniMap) {
        void renderMiniMap(fix.lat, fix.lng, lookupResult).then((m) => {
          if (m) assetsRef.current.miniMap = m;
        });
      }
      if (watermark.fields.qrCode) {
        void renderLocationQr({
          lat: fix.lat,
          lng: fix.lng,
          digipin: latLngToDigipin(fix.lat, fix.lng) ?? undefined,
        }).then(
          (q) => {
            if (q) assetsRef.current.qr = q;
          }
        );
      } else {
        assetsRef.current.qr = null;
      }
      // the Chennai plate's emblems, resolved on the same cadence so the
      // live card matches what a capture will burn
      if (watermark.preset === "chennai") {
        const { lookupResult } = useLiveStore.getState();
        const style = lookupResult?.jurisdiction
          ? signStyle({ jurisdiction: lookupResult.jurisdiction } as never)
          : null;
        const corpSlot =
          style?.leftLogo && style.leftLogo !== "gcc"
            ? style.leftLogo
            : style?.centreLogo && style.centreLogo !== "singara"
              ? style.centreLogo
              : null;
        void Promise.all([
          loadCrest(style?.leftLogo === "gcc" ? "gcc" : null),
          loadCrest(style?.centreLogo === "singara" ? "singara" : null),
          loadCrest(corpSlot),
        ]).then(([g, sg, corp]) => {
          assetsRef.current.gccEmblem = g;
          assetsRef.current.singaraLogo = sg;
          assetsRef.current.corpLogo = corp;
        });
      }
    };

    refreshMap();
    draw();
    // 300 ms keeps the watermark's seconds display ticking smoothly;
    // the mini-map refresh stays at its old 600 ms cadence
    let evenTick = false;
    const interval = window.setInterval(() => {
      evenTick = !evenTick;
      if (evenTick) refreshMap();
      // watchdog: a viewfinder that ended up paused (WebView play()
      // races) restarts itself — no tap on the overlay button needed
      const v = videoRef.current;
      if (v && v.srcObject && v.paused) void v.play().catch(() => {});
      // A feed that is "playing" but no longer advancing — a camera that
      // stopped delivering frames after a handover — restarts itself,
      // rather than waiting for the user to leave and come back.
      // Never mid-recording: a restart there would cut the recording.
      if (
        v && v.srcObject && !v.paused && v.readyState >= 2 &&
        camera.engine === "web" && !recorderRef.current && !document.hidden &&
        // A lens switch stops one camera before the next opens, and on
        // Samsung the next can take seconds to come: restarting under it
        // broke the switch and left zoom stuck between lenses.
        !camera.switchingLens
      ) {
        const now = performance.now();
        if (v.currentTime !== stallRef.current.t) {
          stallRef.current = { t: v.currentTime, since: now };
        } else if (now - stallRef.current.since > 3000 && !camStarting.current) {
          stallRef.current = { t: -1, since: now };
          void startCamRef.current?.(modeRef.current);
        }
      } else {
        stallRef.current = { t: -1, since: performance.now() };
      }
      // the native preview follows the box through any layout shift the
      // resize observer cannot see (a bar above it changing height)
      camera.syncViewport();
      draw();
    }, 300);

    /**
     * Detection runs on its OWN clock, faster than the card's.
     *
     * It used to share the 300 ms card tick, which set how far a face
     * could travel unseen — and the first sighting of a face is the worst
     * case, because there is no velocity yet to project from and nothing
     * but a margin covering it.
     *
     * Halving that window costs nothing overall: the pose fallback, the
     * expensive model, now runs every fourth detection instead of every
     * one. Twice the update rate for slightly less work than before.
     */
    const detectEvery = window.setInterval(detectTick, 150);
    const unsubLive = useLiveStore.subscribe(draw);
    const onRedraw = () => draw();
    window.addEventListener("gpscam:redraw-overlay", onRedraw);
    const unsubSettings = useSettingsStore.subscribe(() => {
      void getProfilePhoto().then((p) => {
        assetsRef.current.profilePhoto = p;
        draw();
      });
    });
    return () => {
      stop = true;
      window.clearInterval(interval);
      window.clearInterval(detectEvery);
      window.removeEventListener("gpscam:redraw-overlay", onRedraw);
      unsubLive();
      unsubSettings();
    };
  }, [active]);

  // ---- capture ----------------------------------------------------------
  // A tiny lock around the sensor grab ONLY, so back-to-back shots are
  // limited only by how fast the camera returns a frame. All the heavy
  // work (watermark, encode, save) runs off-thread in the queue, so the
  // shutter is ready again almost immediately.
  const grabbing = useRef(false);
  const noFixToldAt = useRef(0);
  const doCapture = useCallback(async () => {
    if (!ready) return;
    // BURST: a tap landing while the previous capture is still grabbing is
    // remembered and fired the moment the camera is free, rather than
    // thrown away.
    //
    // The bound used to be 4, which meant bashing the button ten times
    // saved five photos — one in flight plus four remembered — and said
    // nothing about the five it dropped. It is now high enough that no
    // human thumb reaches it, and each held frame is released as soon as
    // its photo is written. If it is ever hit, that is said out loud:
    // silently losing a shot someone thought they had taken is the worst
    // thing this screen can do.
    if (grabbing.current) {
      if (pendingShots.current < MAX_QUEUED_SHOTS) {
        pendingShots.current += 1;
      } else {
        showToast("Too fast — give it a moment");
      }
      return;
    }
    grabbing.current = true;
    hapticTap(); // confirm the shutter fired, before any of the slow work
    setFlashFx((k) => k + 1);
    // the noise reading is started inside grabFrame() and awaited by the
    // background queue, so it lands in the card without delaying the
    // shutter — firing it here left the reading racing the stamp
    try {
      const { job, preview, previewLater } = await grabFrame();
      if (preview) setFlyImg({ src: preview, key: Date.now() });
      // the phone camera's viewfinder at the press: the animation keeps
      // pace with the shutter instead of trailing the save queue
      else void previewLater?.then((src) => src && setFlyImg({ src, key: Date.now() }));
      enqueueCapture(
        job,
        ({ record, thumb }) => updateThumb(record.id, thumb),
        (err) =>
          showToast(
            err instanceof SavedAsDownload
              ? "Saved as a download — this browser isn't letting the app keep photos"
              : "Couldn't save that photo. Try again"
          ),
        preview || previewLater
      );
      // Saved without a place: it takes the first good fix after it
      // (lateFix.ts), which a person who walks off at once never gets.
      // Once per wait, not on every shot of a burst.
      if (!job.data.fix && !job.data.noFix && !job.relocated && Date.now() - noFixToldAt.current > 15_000) {
        noFixToldAt.current = Date.now();
        showToast("No GPS fix yet — stay here a moment and the photo gets its location");
      }
    } catch {
      showToast("Capture failed. Try again");
    } finally {
      grabbing.current = false;
      if (pendingShots.current > 0) {
        pendingShots.current -= 1;
        // let the queue drain without recursing into a deep stack
        window.setTimeout(() => void doCaptureRef.current?.(), 0);
      }
    }
  }, [ready, showToast, updateThumb]);
  doCaptureRef.current = doCapture;

  // "saving" pulse reflects the background queue depth
  useEffect(() => onPendingChange(setSaving), []);

  // A recording the app was killed in the middle of has been rebuilt at
  // launch — say so, once, wherever the user is when it lands.
  useEffect(() => {
    const announce = (n: number) => {
      if (n > 0) {
        showToast(
          n === 1
            ? "Recovered a video that was interrupted — it's in your gallery"
            : `Recovered ${n} interrupted videos — they're in your gallery`
        );
      }
      try {
        localStorage.removeItem("gpscam-recovered");
      } catch {
        // nothing to clear
      }
    };
    try {
      const pending = Number(localStorage.getItem("gpscam-recovered") ?? 0);
      if (pending) announce(pending);
    } catch {
      // storage unavailable
    }
    const onRecovered = (e: Event) => announce((e as CustomEvent<number>).detail);
    window.addEventListener("gpscam:recovered", onRecovered);
    return () => window.removeEventListener("gpscam:recovered", onRecovered);
  }, [showToast]);

  // ---- video record -------------------------------------------------------
  const finishNative = useCallback(
    async (ns: NativeSession) => {
      setRecording(false);
      try {
        const saved = await stopNativeRecording(ns);
        if (saved?.thumb) updateThumb(saved.record.id, saved.thumb);
        if (!saved) showToast("This recording could not be saved");
      } catch {
        showToast("This recording could not be saved");
      }
    },
    [updateThumb, showToast]
  );
  finishNativeRef.current = finishNative;
  const stopRecording = useCallback(() => {
    hapticDouble(); // two pulses: stopping, distinct from starting
    const ns = nativeRecRef.current;
    if (ns) {
      nativeRecRef.current = null;
      void finishNative(ns);
      return;
    }
    recorderRef.current?.stop();
  }, [finishNative]);

  const startRecording = useCallback(async () => {
    if (camera.engine === "native" && camera.native.recordsVideo) {
      if (nativeRecRef.current) return;
      try {
        const ns = await startNativeRecording(physicalRotation());
        nativeRecRef.current = ns;
        recStartRef.current = ns.startedAt;
        hapticTap(); // recording is starting
        setRecording(true);
        setRecSeconds(0);
        if (!ns.audio) showToast("No microphone permission — this recording will be silent");
      } catch {
        showToast("Couldn't start recording — try again");
      }
      return;
    }
    const stream = camera.stream;
    if (!stream) return;
    // A MediaStream can hold an ENDED microphone track — Android can kill it
    // when a camera session is torn down — and that records flawless video
    // with no sound at all. Nothing is recoverable afterwards, so make sure
    // the mic is live before the recorder starts.
    if (!(await camera.ensureAudio())) {
      showToast("No microphone available — this recording will be silent");
    }
    const liveVideo = videoRef.current;
    const liveBlurOn = useSettingsStore.getState().settings.liveFaceBlur;

    // The saved video must match what the viewfinder shows: the watermark
    // card (ticking clock, dB, jurisdiction) and — when enabled — face
    // blur are composited into the recorded frames, so the file on disk
    // carries them without any export step. We record that composite
    // canvas rather than the raw camera stream.
    let recStream: MediaStream = stream;
    let stopComposite: (() => void) | null = null;
    let burned = false; // blur burned in
    let watermarked = false;
    let burnW = 0;
    let burnH = 0;
    // what this browser's own test said about recording a canvas
    // (lib/video/canvasRecordProbe.ts): "raw" — it records black — means
    // the plain camera stream, without the card burned in
    const canvasMode = canvasRecordMode();
    if (canvasMode === "raw" && !rawToldRef.current) {
      rawToldRef.current = true;
      showToast("This browser records blank video with the card drawn in, so this records the plain camera — the card's details stay with it in the app");
    }
    if (liveVideo && liveVideo.videoWidth && canvasMode !== "raw") {
      try {
        // physical rotation at record START decides the file's orientation
        // for the whole clip (standard camera-app behaviour): held
        // landscape → a true landscape recording, frame + card upright
        // the hand's orientation at the press, not the UI's catching-up one
        const recRot = physicalRotation();
        // Recording resolution comes from the device-tier plan (Settings →
        // Advanced can override): compositing full-size frames at 30 fps
        // is what stutters on low-RAM phones, so entry devices record 720p
        // while high-end ones go to 1080p+.
        const REC_LONG_EDGE = qualityPlan().recordLongEdge;
        const srcW = liveVideo.videoWidth;
        const srcH = liveVideo.videoHeight;
        const recScale = Math.min(1, REC_LONG_EDGE / Math.max(srcW, srcH));
        const vw = Math.floor((srcW * recScale) / 2) * 2;
        const vh = Math.floor((srcH * recScale) / 2) * 2;
        burnW = recRot === 0 ? vw : vh;
        burnH = recRot === 0 ? vh : vw;
        const cc = document.createElement("canvas");
        cc.width = burnW;
        cc.height = burnH;
        // Opaque: every frame covers it, and WebKit records a canvas's
        // transparent pixels as black (bug 229611). Kept in the page
        // where this browser only records a canvas that is in it.
        const cctx = cc.getContext("2d", { alpha: false })!;
        const detachCanvas = canvasMode === "dom" ? attachHidden(cc) : null;
        const tiny = document.createElement("canvas");
        const tctx = tiny.getContext("2d")!;

        // watermark burned at full recording resolution, re-rendered
        // ~2×/s so the seconds and dB tick without re-rendering every
        // frame (that is what makes WebViews stutter)
        const wmCanvas = document.createElement("canvas");
        wmCanvas.width = burnW;
        wmCanvas.height = burnH;
        const wmCtx = wmCanvas.getContext("2d")!;
        const { watermark, profile } = useSettingsStore.getState();
        let lastWmTick = -1;
        // How the phone is held NOW versus at record start. The file's
        // dimensions are fixed for the whole clip (MediaRecorder cannot
        // resize mid-stream), but the card can still turn inside them —
        // and it must, because the viewfinder turns. Without this the
        // overlay rotated on screen while the recording kept the card at
        // whatever angle the clip started on.
        let wmDelta = 0;
        const deltaNow = () => {
          // same source as recRot, or the card would twitch for the
          // moment between the hand turning and the UI following it
          const cur = physicalRotation();
          return (((cur - recRot) % 360) + 360) % 360;
        };
        const renderWm = () => {
          wmDelta = deltaNow();
          const swap = wmDelta === 90 || wmDelta === 270;
          const w = swap ? burnH : burnW;
          const h = swap ? burnW : burnH;
          if (wmCanvas.width !== w || wmCanvas.height !== h) {
            wmCanvas.width = w;
            wmCanvas.height = h;
          }
          wmCtx.clearRect(0, 0, w, h);
          renderWatermark(
            wmCtx,
            w,
            h,
            collectWatermarkData(),
            watermark,
            profile,
            assetsRef.current
          );
        };
        renderWm();

        let rafId = 0;
        let compositeDone = false;
        // true once at least one real camera frame has been composited, so
        // a gap can hold that frame instead of writing black
        let lastGoodFrame = false;
        const paint = () => {
          if (compositeDone) return;
          // frame + blur draw in the camera's own (portrait) pixel space;
          // when recording landscape the whole space is rotated upright
          // first, then the (already landscape) watermark goes on top
          cctx.save();
          if (recRot === 90) {
            cctx.translate(0, cc.height);
            cctx.rotate(-Math.PI / 2);
          } else if (recRot === -90) {
            cctx.translate(cc.width, 0);
            cctx.rotate(Math.PI / 2);
          }
          // While a lens switch has the camera closed the <video> has no
          // frame, and painting it burned a black stretch into the saved
          // recording. Hold the previous composited frame instead — the
          // canvas already contains it, so simply skip this paint.
          if (!liveVideo.videoWidth || liveVideo.readyState < 2) {
            if (lastGoodFrame) {
              cctx.restore(); // balance the save() above
              return;
            }
          }
          // match digital zoom by cropping the centre of the frame
          const dz = camera.captureZoom;
          if (dz > 1) {
            const sw = liveVideo.videoWidth / dz;
            const sh = liveVideo.videoHeight / dz;
            cctx.drawImage(
              liveVideo,
              (liveVideo.videoWidth - sw) / 2,
              (liveVideo.videoHeight - sh) / 2,
              sw, sh, 0, 0, vw, vh
            );
          } else {
            cctx.drawImage(liveVideo, 0, 0, vw, vh);
          }
          lastGoodFrame = true;
          if (liveBlurOn) {
            // Per frame, projected — a recording composited at 30 fps from
            // boxes refreshed a few times a second is where the trailing
            // blur showed up worst, because every frame of it is kept.
            for (const b of trackerRef.current.at(performance.now())) {
              const cells = 9;
              tiny.width = cells;
              tiny.height = cells;
              // sample from the FULL-res video, paint into the (possibly
              // downscaled) composite space — recScale keeps the mosaic
              // aligned with the face when the two differ
              tctx.drawImage(liveVideo, b.x, b.y, b.width, b.height, 0, 0, cells, cells);
              cctx.imageSmoothingEnabled = false;
              cctx.drawImage(
                tiny,
                0, 0, cells, cells,
                b.x * recScale, b.y * recScale,
                b.width * recScale, b.height * recScale
              );
              cctx.imageSmoothingEnabled = true;
            }
          }
          cctx.restore();
          const wmTick = Math.floor(Date.now() / 500);
          // re-render on the clock tick, and immediately when the phone
          // turns — waiting up to half a second to follow a flip reads as
          // the card being stuck
          if (wmTick !== lastWmTick || deltaNow() !== wmDelta) {
            lastWmTick = wmTick;
            renderWm();
          }
          cctx.save();
          if (wmDelta === 90) {
            cctx.translate(cc.width, 0);
            cctx.rotate(Math.PI / 2);
          } else if (wmDelta === 270) {
            cctx.translate(0, cc.height);
            cctx.rotate(-Math.PI / 2);
          } else if (wmDelta === 180) {
            cctx.translate(cc.width, cc.height);
            cctx.rotate(Math.PI);
          }
          cctx.drawImage(wmCanvas, 0, 0);
          cctx.restore();
        };
        // Drive compositing on a steady requestAnimationFrame clock, NOT
        // the video's requestVideoFrameCallback. rVFC stops firing the
        // moment the source <video> briefly stops *presenting* frames
        // (which happens even while the camera is still delivering them,
        // notably in desktop/mobile web near the end of a clip) — the
        // canvas then froze and captureStream kept emitting that frozen
        // frame, so the recording's last seconds were a freeze-frame over
        // live audio. rAF keeps pulling the current live frame every tick,
        // throttled to ~30 fps to match the capture rate, so the tail
        // never freezes. (The Android WebView didn't hit the rVFC stall,
        // which is why it looked fine there.)
        let lastPaintTs = 0;
        const loop = (ts: number) => {
          if (compositeDone) return;
          if (ts - lastPaintTs >= 1000 / 30 - 1) {
            lastPaintTs = ts;
            paint();
          }
          rafId = requestAnimationFrame(loop);
        };
        paint();
        rafId = requestAnimationFrame(loop);
        const tracks = [
          ...cc.captureStream(30).getVideoTracks(),
          ...stream.getAudioTracks(),
        ];
        recStream = new MediaStream(tracks);
        stopComposite = () => {
          compositeDone = true;
          cancelAnimationFrame(rafId);
          detachCanvas?.();
        };
        burned = liveBlurOn;
        watermarked = true;
      } catch {
        // compositing unavailable — record the raw stream as before
        recStream = stream;
        burned = false;
        watermarked = false;
      }
    }

    // MP4 preferred where supported: phone galleries read its duration
    // and GPS metadata, and editors accept it (webm often reads as
    // "corrupted or unsupported" outside the browser)
    let mimeType = pickRecordingMime();
    let rec: MediaRecorder;
    // canvas captureStream defaults to a low bitrate — keep the
    // composited recording at camera-like quality
    //
    // A keyframe every second, too. MediaRecorder only hands over data
    // when a fragment closes, and a fragment only closes at a keyframe —
    // so with the encoder's default (long, and on some phones' hardware
    // encoders very long) keyframe spacing, the recording piles up INSIDE
    // MediaRecorder, in memory, out of reach of storage. Measured in
    // Chromium: chunks 1-2.4 s apart by default, and one chunk in six
    // seconds from the app's composited stream. With this they arrive
    // every second, so memory stays flat however long the recording runs
    // and the most a killed app can lose is about a second. Browsers that
    // do not know the option ignore it.
    const recOpts = {
      ...(watermarked ? { videoBitsPerSecond: qualityPlan().videoBitsPerSecond } : {}),
      videoKeyFrameIntervalDuration: 1000,
    } as MediaRecorderOptions;
    try {
      rec = new MediaRecorder(
        recStream,
        mimeType ? { mimeType, ...recOpts } : recOpts
      );
    } catch {
      // some devices accept the mp4 type probe but fail with this track
      // combination — fall back to webm
      mimeType = "video/webm";
      rec = new MediaRecorder(recStream, { mimeType, ...recOpts });
    }
    // Chunks go to storage as they arrive, never into memory: a long
    // recording held in memory until Stop is what the app used to lose
    // when Android killed it (lib/video/durableRecording.ts). If the
    // session cannot even be opened, recording still goes ahead — a
    // memory-only recording beats refusing to record.
    const video0 = videoRef.current;
    const s0 = camera.track?.getSettings();
    const startedAt = Date.now();
    let durable: DurableRecording | null = null;
    try {
      durable = await DurableRecording.begin({
        id: newId(),
        mimeType: mimeType || "video/webm",
        startedAt,
        lastChunkAt: startedAt,
        chunks: 0,
        width: watermarked ? burnW : (s0?.width ?? video0?.videoWidth ?? 0),
        height: watermarked ? burnH : (s0?.height ?? video0?.videoHeight ?? 0),
        data: collectWatermarkData(),
        config: useSettingsStore.getState().watermark,
        liveBlur: liveBlurOn || undefined,
        blurBurned: burned || undefined,
        watermarkBurned: watermarked || undefined,
      });
    } catch {
      durable = null;
    }
    const memoryOnly: Blob[] = [];
    rec.ondataavailable = (e) => {
      if (!e.data.size) return;
      if (durable) durable.append(e.data);
      else memoryOnly.push(e.data);
    };
    rec.onstop = () => {
      if (recorderRef.current === rec) recorderRef.current = null;
      setRecording(false);
      stopComposite?.();
      const durationMs = Date.now() - recStartRef.current;
      const session = durable;
      void (async () => {
        try {
          const raw = session
            ? await session.assemble()
            : new Blob(memoryOnly, { type: mimeType || "video/webm" });
          memoryOnly.length = 0;
          const s = camera.track?.getSettings();
          const live = videoRef.current;
          const { record, thumb } = await saveRecording({
            raw,
            durationMs,
            createdAt: recStartRef.current,
            data: collectWatermarkData(),
            config: useSettingsStore.getState().watermark,
            width: watermarked ? burnW : (s?.width ?? live?.videoWidth ?? 0),
            height: watermarked ? burnH : (s?.height ?? live?.videoHeight ?? 0),
            liveBlur: liveBlurOn,
            blurBurned: burned,
            watermarkBurned: watermarked,
            thumbFrom: live,
          });
          if (thumb) updateThumb(record.id, thumb);
          if (session?.incomplete) {
            showToast("Storage ran low while recording — part of this video may be missing");
          }
          // only now is the video safe elsewhere; the chunks can go
          await session?.discard();
        } catch (err) {
          // Saving failed. The chunks are still stored, so the next launch
          // rebuilds this recording instead of it being lost.
          session?.release();
          showToast(
            err instanceof SavedAsDownload
              ? "Saved as a download — this browser isn't letting the app keep videos"
              : session
                ? "Couldn't finish saving — the video will be recovered next time the app opens"
                : "Couldn't save this video — this browser isn't letting the app keep anything"
          );
        }
      })();
    };
    recStartRef.current = Date.now();
    hapticTap(); // recording is starting
    rec.start(1000);
    recorderRef.current = rec;
    setRecording(true);
    setRecSeconds(0);
  }, [updateThumb, showToast]);

  // The screen stays on for as long as a clip records, however long that
  // is. The phone's own screen timeout used to switch it off (15 s on many
  // phones), and a hidden page stops and files its recording — users read
  // that as "video stops at 15 seconds". See lib/keepAwake.ts.
  useEffect(() => {
    if (!recording) return;
    void keepScreenAwake(true);
    return () => void keepScreenAwake(false);
  }, [recording]);

  useEffect(() => {
    if (!recording) return;
    const t = window.setInterval(
      () => setRecSeconds(Math.floor((Date.now() - recStartRef.current) / 1000)),
      500
    );
    return () => window.clearInterval(t);
  }, [recording]);

  const onShutter = useCallback(() => {
    if (mode === "photo") void doCapture();
    else if (recording) stopRecording();
    else void startRecording();
  }, [mode, recording, doCapture, startRecording, stopRecording]);

  // Desktop convenience: space/enter as shutter.
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.code === "Space" || e.code === "Enter") {
        const tag = (e.target as HTMLElement)?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "BUTTON") return;
        e.preventDefault();
        onShutter();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, onShutter]);

  // Coming back to the camera (from the gallery or the background):
  // - the element can be left paused by display:none (shows the WebView's
  //   play overlay), so play it;
  //  - the WebView may have killed the camera track while it was hidden —
  //   restart if so, which also re-applies the remembered zoom;
  // - and whatever happened, make the chips read what the controller is
  //   actually doing, so the label can never disagree with the picture.
  useEffect(() => {
    if (!active) return;
    const v = videoRef.current;
    if (v && v.srcObject && v.paused) void v.play().catch(() => {});
    if (ready && permState === "granted" && !camera.running) {
      void startCam(modeRef.current);
    }
    setZoomNow(camera.zoom);
    setZoomStops(camera.zoomStops());
  }, [active, ready, permState, startCam]);

  // give the controller the canvas it holds the last frame on during a
  // lens switch
  useEffect(() => {
    camera.setFreezeSurface(freezeRef.current);
    return () => camera.setFreezeSurface(null);
  }, []);

  // calibration finished renaming a lens (.6x vs .5x, 3x vs 5x): refresh
  // the stop chips so they read what this phone actually has
  useEffect(() => {
    const onLenses = () => setZoomStops(camera.zoomStops());
    window.addEventListener("gpscam:lenses-updated", onLenses);
    return () => window.removeEventListener("gpscam:lenses-updated", onLenses);
  }, []);

  // Android app: volume buttons fire the shutter (MainActivity intercepts
  // the key events and relays them as this window event). Debounced so
  // key auto-repeat can't machine-gun the camera.
  useEffect(() => {
    if (!active) return;
    let last = 0;
    const onVolumeShutter = () => {
      const now = Date.now();
      if (now - last < 350) return;
      last = now;
      onShutter();
    };
    window.addEventListener("gpscamShutterKey", onVolumeShutter);
    // Claim the rocker only while the viewfinder is actually up. Holding it
    // app-wide meant the gallery couldn't set playback volume on a video.
    void setShutterKeys(true);
    return () => {
      window.removeEventListener("gpscamShutterKey", onVolumeShutter);
      void setShutterKeys(false);
    };
  }, [active, onShutter]);

  // The phone camera moved between lenses (the ultrawide below 1x on phones
  // that list it as a camera of its own): its chips, and its focus, are the
  // new lens's now. One that will not open is said out loud rather than
  // leaving a .6 chip that does nothing.
  useEffect(() => {
    const onLens = (e: Event) => {
      setZoomStops(camera.zoomStops());
      setZoomNow(camera.zoom);
      setAfLocked(false);
      if ((e as CustomEvent<{ failed: boolean }>).detail?.failed) {
        showToast("This phone doesn't let apps use its wide lens");
      }
    };
    window.addEventListener("gpscam:native-lens", onLens);
    return () => window.removeEventListener("gpscam:native-lens", onLens);
  }, [showToast]);

  // the stream restarted (minimise/restore) and the controller put the zoom
  // back: follow it, so the chips and the indicator match the picture
  useEffect(() => {
    const onZoom = (e: Event) => {
      const z = (e as CustomEvent<{ zoom: number }>).detail?.zoom;
      if (typeof z !== "number") return;
      setZoomNow(z);
      setZoomStops(camera.zoomStops());
    };
    window.addEventListener("gpscam:zoom-changed", onZoom);
    return () => window.removeEventListener("gpscam:zoom-changed", onZoom);
  }, []);

  /**
   * Dynamic placement for the recording timer pill and the free-floating
   * zoom chips, from the live card rect, in BOTH orientations:
   * - portrait: pill top-left ON THE FLASH/SETTINGS LINE (not up against
   *   the status bar); chips just above the card. Card anchored top-left
   *   instead: pill drops below the card, chips below the pill.
   * - landscape: pill directly below the card (above it when the card hugs
   *   the rotated bottom edge); chips on the OPPOSITE side of the card, so
   *   pill, chips and card can never cover each other.
   */
  const [toastPos, setToastPos] = useState<{ left: number; top: number } | null>(null);
  useEffect(() => {
    const wantToast = !!toast || !!zoomLabel || (afLocked && afChip);
    if (!recording && !wantToast) {
      setRecPos(null);
      setToastPos(null);
      return;
    }
    const tick = () => {
      const info = cardInfoRef.current;
      const canvas = overlayRef.current;
      const vp = viewportRef.current;
      if (!info || !canvas || !vp) return;
      const cr = canvas.getBoundingClientRect();
      const br = vp.getBoundingClientRect();
      if (!cr.width || !info.w) return;
      const kx = cr.width / info.w;
      const ky = cr.height / info.h;
      const { rect, rot, w, h } = info;
      const landscape = rot === 90 || rot === -90;
      const rotH = landscape ? w : h;
      const gap = 8 / ky;
      const M = 12 / kx;
      const PILL_H = 34 / ky;
      const toScreen = (u: number, v: number) => {
        let x = u;
        let y = v;
        if (rot === 90) {
          x = w - v;
          y = u;
        } else if (rot === -90) {
          x = v;
          y = h - u;
        }
        return {
          left: cr.left - br.left + x * kx,
          top: cr.top - br.top + y * ky,
        };
      };
      const cardIsTop = !!rect && rect.y < rotH / 2;

      // ---- recording pill ----
      if (recording) {
        let pill: { left: number; top: number };
        const PILL_W = 88 / kx; // canvas px, generous "00:00" + dot
        if (!landscape) {
          // portrait home: ON the flash/settings line, left edge — used
          // unless the card actually covers that spot
          const icon = document.querySelector(".cam-top button");
          const ir = icon?.getBoundingClientRect();
          const homeTop = ir ? ir.top + ir.height / 2 - 17 - br.top : 12;
          const cardCovers =
            !!rect &&
            rect.y * ky + (cr.top - br.top) < homeTop + 34 &&
            rect.x * kx + (cr.left - br.left) < 12 + 96;
          if (!cardCovers) {
            pill = { left: 12, top: homeTop };
          } else if (rect) {
            pill = toScreen(rect.x, rect.y + rect.height + gap);
          } else {
            pill = { left: 12, top: 12 };
          }
        } else {
          // landscape: centred at the TOP of the rotated view (the line
          // the social strip runs along); when the user anchors the card
          // at the top, take the opposite edge — the bottom — instead
          const rotW = w === rotH ? h : w; // width of the rotated space
          const u = Math.max(M, (rotW - PILL_W) / 2);
          const v = cardIsTop ? rotH - M - PILL_H : M;
          pill = toScreen(u, v);
        }
        setRecPos((p) =>
          p && Math.abs(p.left - pill.left) < 2 && Math.abs(p.top - pill.top) < 2
            ? p
            : pill
        );
      }

      // ---- messages ----
      // Always on the edge OPPOSITE the watermark card, centred along it,
      // and below the recording pill when that shares the edge. In
      // landscape this puts them above the focus ring, upright with the
      // rest of the rotated UI — they used to stay horizontal at the
      // bottom, on top of the card.
      {
        const TOAST_H = 44 / ky;
        const rotW = landscape ? h : w;
        const atTop = !rect || !cardIsTop; // card at the bottom (or none)
        // The CENTRE of the notice, in rotated space — the element then
        // centres itself on it with translate(-50%, -50%), so chips and
        // messages of different widths all sit in the same place. Anchoring
        // by top-left is what threw the "AF locked" chip off-centre.
        let v = atTop ? M + TOAST_H : rotH - M - TOAST_H / 2;
        // the recording pill owns the very top edge: sit under it
        if (recording && atTop) v += PILL_H + gap;
        const t2 = toScreen(rotW / 2, v);
        setToastPos((p) =>
          p && Math.abs(p.left - t2.left) < 3 && Math.abs(p.top - t2.top) < 3
            ? p
            : t2
        );
      }
    };
    // drop the stale position the moment orientation changes, so the pill
    // vanishes for a frame instead of flashing at its previous corner
    setRecPos(null);
    tick();
    const t = window.setInterval(tick, 400);
    return () => window.clearInterval(t);
  }, [recording, focusPos, uiRot, toast, zoomLabel, afLocked, afChip]);

  // Acquire or release the microphone as the need changes, without
  // restarting the camera: entering video mode needs it, going back to
  // photo (with the noise field off) hands it back to other apps.
  useEffect(() => {
    if (!active || !ready) return;
    // NOT `|| soundOn`: the noise field defaults on, so that clause meant
    // the microphone was held from the moment the viewfinder appeared
    const need = mode === "video";
    camera.audioWanted = need;
    if (need) void camera.ensureAudio();
    else camera.releaseAudio();
  }, [active, ready, mode, soundOn]);

  // an AF lock does not survive the track it was applied to (a lens switch
  // opens a new one), so drop the padlock rather than show a dead one
  useEffect(() => {
    const onTrack = () => {
      setAfLocked(false);
      setTorch(false);
      armLivePoll();
      // the meter was listening to the previous stream's audio track
      const wantsMeter =
        useSettingsStore.getState().watermark.fields.soundLevel;
      if (wantsMeter && camera.stream) {
        stopMeter();
        startMeter(camera.stream);
      }
    };
    window.addEventListener("gpscam:track-changed", onTrack);
    return () => {
      window.removeEventListener("gpscam:track-changed", onTrack);
    };
  }, [armLivePoll]);

  /** Is a screen point on the live card? Its rect is kept in the overlay's
   *  rotated drawing space, in canvas pixels (see the overlay loop). */
  const onCard = (clientX: number, clientY: number): boolean => {
    const info = cardInfoRef.current;
    const canvas = overlayRef.current;
    if (!info?.rect || !canvas) return false;
    const cr = canvas.getBoundingClientRect();
    if (!cr.width || !info.w) return false;
    const kx = cr.width / info.w;
    const ky = cr.height / info.h;
    const { rect, rot, w, h } = info;
    const corner = (u: number, v: number) => {
      let x = u;
      let y = v;
      if (rot === 90) {
        x = w - v;
        y = u;
      } else if (rot === -90) {
        x = v;
        y = h - u;
      }
      return { x: cr.left + x * kx, y: cr.top + y * ky };
    };
    const a = corner(rect.x, rect.y);
    const b = corner(rect.x + rect.width, rect.y + rect.height);
    const pad = 8; // a fingertip, not a stylus
    return (
      clientX >= Math.min(a.x, b.x) - pad &&
      clientX <= Math.max(a.x, b.x) + pad &&
      clientY >= Math.min(a.y, b.y) - pad &&
      clientY <= Math.max(a.y, b.y) + pad
    );
  };

  // ---- gestures: tap-to-focus + pinch-to-zoom -----------------------------
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinchBase = useRef<{ dist: number; zoom: number } | null>(null);

  // A tap that starts on a control (flash, settings, zoom pills, …)
  // must not trigger tap-to-focus.
  const onControl = (target: EventTarget | null) =>
    Boolean(
      (target as HTMLElement | null)?.closest(
        "button, a, input, select, .cam-top, .cam-zoombar, .cam-controls"
      )
    );

  const onPointerDown = useCallback((e: React.PointerEvent) => {
    if (onControl(e.target)) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      pinchBase.current = {
        dist: Math.hypot(a.x - b.x, a.y - b.y),
        zoom: camera.zoom,
      };
    }
    // a second finger = pinch, never a focus tap: hide any focus UI that
    // a first-finger tap may have just shown (it must not appear during
    // zooming) and cancel the pending tap
    if (pointers.current.size >= 2) {
      pinching.current = true;
      tapCandidate.current = null;
      window.clearTimeout(focusHideTimer.current);
      setFocusPos(null);
    } else {
      tapCandidate.current = { x: e.clientX, y: e.clientY };
    }
  }, []);

  const onPointerMove = useCallback((e: React.PointerEvent) => {
    if (!pointers.current.has(e.pointerId)) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    // real movement means a drag/pinch, not a tap
    const tc = tapCandidate.current;
    if (tc && Math.hypot(e.clientX - tc.x, e.clientY - tc.y) > 10) {
      tapCandidate.current = null;
    }
    if (pointers.current.size === 2 && pinchBase.current) {
      const [a, b] = [...pointers.current.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      const target = pinchBase.current.zoom * (dist / pinchBase.current.dist);
      // Throttle the zoom applications themselves: every setZoom triggers
      // a constraint apply (and a store write via the label), and in the
      // Android WebView that firehose is what made the watermark overlay
      // stutter during a pinch. ~60 ms is imperceptible to the gesture.
      //
      // The phone camera is not a constraint firehose: a zoom there is one
      // cheap call the camera applies on its next frame, so it follows the
      // fingers on every move, and only the labels keep the 60 ms pace.
      const now = performance.now();
      const native = camera.engine === "native";
      if (native) void camera.setZoom(target);
      if (now - lastZoomApply.current < 60) return;
      lastZoomApply.current = now;
      void (native ? Promise.resolve(camera.zoom) : camera.setZoom(target)).then((z) => {
        setZoomLabel(fmtZoom(z));
        setZoomNow(z);
        showZoomBar();
      });
    }
  }, []);

  const onPointerUp = useCallback(
    (e: React.PointerEvent) => {
      const start = pointers.current.get(e.pointerId);
      pointers.current.delete(e.pointerId);
      if (pointers.current.size < 2) pinchBase.current = null;
      if (pointers.current.size === 0) {
        // a pinch just ended: swallow this release entirely so no focus
        // ring/slider pops up after zooming
        if (pinching.current) {
          pinching.current = false;
          tapCandidate.current = null;
          // repaint the overlay now that redraws are unblocked
          window.dispatchEvent(new Event("gpscam:redraw-overlay"));
          window.setTimeout(() => setZoomLabel(null), 1200);
          return;
        }
        if (start && tapCandidate.current) {
          const dx = e.clientX - start.x;
          const dy = e.clientY - start.y;
          if (
            Math.hypot(dx, dy) < 8 &&
            useSettingsStore.getState().settings.addressChooser &&
            onCard(e.clientX, e.clientY)
          ) {
            // the card is the address: tapping it chooses the address
            setAddrOpen(true);
          } else if (Math.hypot(dx, dy) < 8) {
            // single tap = focus here (and drop any existing AF lock)
            if (afLocked) {
              setAfLocked(false);
              void camera.unlockFocus();
            }
            showFocusUi(e.clientX, e.clientY);
            // aim the camera at the tapped point, not just anywhere: the
            // video's rect already includes the digital-zoom transform, so
            // this maps the tap straight into frame coordinates
            //
            // The native preview is laid exactly over the box and maps its
            // own taps — cropping and the front camera's mirror included —
            // so it gets plain box coordinates.
            const native = camera.engine === "native";
            const vr = (native ? boxRef.current : videoRef.current)?.getBoundingClientRect();
            let point: { x: number; y: number } | undefined;
            if (vr && vr.width > 0 && vr.height > 0) {
              let nx = (e.clientX - vr.left) / vr.width;
              const ny = (e.clientY - vr.top) / vr.height;
              if (!native && camera.facing === "user") nx = 1 - nx; // preview is mirrored
              point = { x: nx, y: ny };
            }
            void camera.focusAt(point);
          }
        }
        tapCandidate.current = null;
      }
      window.setTimeout(() => setZoomLabel(null), 1200);
    },
    [afLocked, showFocusUi]
  );

  /**
   * Cycle off -> auto -> on.
   *
   * The mode is the setting; whether the LED is actually burning is
   * decided by the effect below. Tapping "auto" in daylight therefore
   * does nothing visible, which is correct and is why the button labels
   * the MODE rather than the lamp.
   */
  const cycleFlash = useCallback(() => {
    if (!camera.capabilities().torch) {
      showToast("This camera has no flash");
      return;
    }
    const next =
      flashMode === "off" ? "auto" : flashMode === "auto" ? "on" : "off";
    setSettings({ flashMode: next });
    hapticTap();
  }, [flashMode, showToast]);

  /**
   * Keep the lamp in step with the mode.
   *
   * "on" holds it lit; "off" holds it dark; "auto" polls the light meter
   * and holds it lit while the scene is too dark to shoot without it.
   *
   * Deliberately NOT per-shot. The platform gives us `torch`, a steady
   * lamp, not a shutter-synchronised flash — so a per-shot flash would
   * mean switching the LED on, waiting for exposure to settle, capturing,
   * and switching it off, which is several hundred milliseconds between
   * every tap. That is the exact cost that was just taken out of the
   * shutter, and it would come back worst at night, when bursts matter
   * most. A steady lamp also means the viewfinder shows the lit scene, so
   * what you frame is what you get.
   */
  useEffect(() => {
    if (!active || !ready) return;
    let cancelled = false;
    let timer = 0;

    // Compared against the last state ASKED for, not camera.torch: the
    // flash button cycles off -> auto -> on, so at night "on" is reached
    // from an "auto" that has the lamp lit. Auto's cleanup asks for it off;
    // camera.torch still said lit until that answer came back, so "on"
    // saw nothing to do and the lamp went dark under it. Requests reach
    // the camera in order, so the later "on" wins.
    // Once nothing is in flight camera.torch is the truth again, so a lamp
    // the camera put out by itself (a new lens's stream) is relit by
    // auto's next tick.
    const apply = async (want: boolean) => {
      if (cancelled) return;
      if (want === torchAsked.current && (torchBusy.current > 0 || camera.torch === want)) return;
      torchAsked.current = want;
      torchBusy.current++;
      const ok = await camera.setTorch(want).finally(() => torchBusy.current--);
      if (!cancelled && ok) setTorch(want);
    };
    const dark = () => {
      torchAsked.current = false;
      torchBusy.current++;
      void camera.setTorch(false).finally(() => torchBusy.current--);
    };

    if (flashMode === "on") {
      // re-checked on the same slow tick as auto: whatever puts the lamp
      // out (a new lens's stream), "on" lights it again within a second
      const hold = () => {
        if (cancelled) return;
        void apply(true);
        timer = window.setTimeout(hold, 900);
      };
      hold();
      return () => {
        cancelled = true;
        window.clearTimeout(timer);
        dark();
      };
    }
    if (flashMode === "off") {
      void apply(false);
      return () => {
        cancelled = true;
      };
    }

    // auto: sample on a slow tick. Fast enough to catch walking indoors,
    // slow enough that it costs nothing and cannot strobe.
    const tick = () => {
      if (cancelled) return;
      void camera.lightReading(videoRef.current).then((l) => apply(l.dark));
      timer = window.setTimeout(tick, 900);
    };
    tick();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      dark();
    };
  }, [active, ready, flashMode]);

  /**
   * Paint the blur, at frame rate.
   *
   * Its own loop and its own canvas. The card is redrawn a few times a
   * second because a full watermark render is the thing WebViews choke
   * on, and that cadence used to set the blur's cadence too — so the blur
   * moved in 300 ms steps while the face moved continuously. Splitting
   * them lets the blur follow at sixty frames a second and costs nothing
   * extra, because a handful of 9x9 mosaics is trivial work next to
   * rendering the card.
   */
  useEffect(() => {
    if (!active || !liveBlur) return;
    let raf = 0;
    const tiny = document.createElement("canvas");
    const tctx = tiny.getContext("2d");
    tiny.width = 9;
    tiny.height = 9;

    const paint = () => {
      raf = requestAnimationFrame(paint);
      const canvas = blurRef.current;
      const video = videoRef.current;
      if (!canvas || !video || !tctx || !video.videoWidth) return;
      const rect = (boxRef.current ?? video).getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.round(rect.width * dpr);
      const h = Math.round(rect.height * dpr);
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.clearRect(0, 0, w, h);
      const boxes = trackerRef.current.at(performance.now());
      liveBoxesRef.current = boxes;
      if (!boxes.length) return;
      const kx = w / video.videoWidth;
      const ky = h / video.videoHeight;
      for (const b of boxes) {
        tctx.drawImage(video, b.x, b.y, b.width, b.height, 0, 0, 9, 9);
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(tiny, 0, 0, 9, 9, b.x * kx, b.y * ky, b.width * kx, b.height * ky);
        ctx.imageSmoothingEnabled = true;
      }
    };
    raf = requestAnimationFrame(paint);
    return () => {
      cancelAnimationFrame(raf);
      const canvas = blurRef.current;
      const ctx = canvas?.getContext("2d");
      if (canvas && ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
    };
  }, [active, liveBlur]);

  const flipCamera = useCallback(async () => {
    camera.facing = camera.facing === "environment" ? "user" : "environment";
    await startCam(modeRef.current);
  }, [startCam]);

  const mirrored = camera.facing === "user";
  const fmtRec = (s: number) =>
    `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;

  return (
    <div
      className="cam-screen"
      style={
        {
          visibility: active ? "visible" : "hidden",
          // display:none, not just hidden. The live viewfinder is a
          // hardware-composited video layer in the Android WebView, and
          // leaving it in the render tree behind the gallery made every
          // open/close of a photo flicker. `visibility` keeps compositing;
          // `display` removes it. The stream itself keeps running, so
          // coming back is still instant.
          display: active ? undefined : "none",
          "--ui-rot": `${uiRot}deg`,
        } as React.CSSProperties
      }
    >
      {/* Viewfinder zone — the live watermark card anchors to the bottom
          of the video box, which ends ABOVE the opaque controls bar, so
          nothing ever covers it (GPS-Map-Camera-style layout). */}
      {/* a landmark, so a screen reader can reach the viewfinder as
          content rather than as an unlabelled div among the controls */}
      <main
        ref={viewportRef}
        className="cam-viewport"
        aria-label="Viewfinder"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        style={{ touchAction: "none" }}
      >
        <div
          ref={boxRef}
          className={`cam-video-box${mirrored ? " mirrored" : ""}`}
          data-live={videoLive}
          data-engine={engine}
          // long-pressing a live preview must not open the WebView's media
          // context menu (downloadfile.bin / Copy video frame / PiP)
          onContextMenu={(e) => e.preventDefault()}
        >
          {/* Black poster: a paused WebView <video> shows the play-button
              overlay only when it has NO poster. With one, the pre-stream
              gap and every mode switch render as a black frame instead. */}
          <video
            ref={videoRef}
            playsInline
            muted
            autoPlay
            poster={BLACK_POSTER}
            onLoadedData={(e) => {
              // same bar as the poll: 2 px junk streams must not count
              if (e.currentTarget.videoWidth >= 32) setVideoLive(true);
            }}
            onEmptied={() => setVideoLive(false)}
          />
          {swapImg && (
            <img
              className="cam-swap"
              src={swapImg.src}
              alt=""
              data-out={swapOut ? "1" : "0"}
              style={swapImg.mirror ? { transform: "scale(1.04) scaleX(-1)" } : undefined}
            />
          )}
          {/* Holds the last frame while a lens switch releases one camera
              and opens another, so crossing 0.6x→1x fades instead of
              flashing black. */}
          <canvas ref={freezeRef} className="cam-freeze" />
          {settings.gridLines && (
            <div
              className="cam-grid"
              style={{
                backgroundImage:
                  "linear-gradient(to right, rgba(255,255,255,0.3) 1px, transparent 1px)," +
                  "linear-gradient(to bottom, rgba(255,255,255,0.3) 1px, transparent 1px)",
                backgroundSize: "33.4% 33.4%",
                backgroundPosition: "-1px -1px",
              }}
            />
          )}
          {/* the card is drawn, so its content is invisible to a screen
              reader — describe what it carries rather than leaving a bare
              canvas that reads as nothing at all */}
          <canvas
            ref={blurRef}
            className="cam-blur"
            aria-hidden="true"
          />
          <canvas
            ref={overlayRef}
            className="cam-overlay"
            role="img"
            aria-label="Location watermark preview: the card stamped onto your photo"
          />
          {/* Lens stops, OVER the picture: living in the controls strip
                resized that strip as they came and went, so the viewfinder
                kept growing and shrinking. With a focus group on screen
                they ride along underneath it instead (see below). */}

        </div>

        {/* Black fill over the whole viewfinder zone until the stream
            paints. Must sit outside .cam-video-box: that box is sized by
            the <video>, so it has no size to fill before the first frame. */}
        {!videoLive && !swapImg && permState === "granted" && <div className="cam-prefill" />}

        {(permState === "needed" || permState === "denied") && (
          <div
            className="empty-note"
            style={{ position: "absolute", inset: "26% 24px auto", zIndex: 9 }}
          >
            <Camera size={34} style={{ opacity: 0.8 }} />
            <div style={{ marginTop: 10, fontWeight: 600 }}>
              Camera &amp; location access
            </div>
            <div style={{ marginTop: 8, fontSize: 13, lineHeight: 1.5 }}>
              Photos are stamped with your location entirely on this phone —
              nothing is uploaded anywhere.
            </div>
            {permState === "denied" && (
              <div style={{ marginTop: 8, fontSize: 13, color: "var(--danger, #f87171)" }}>
                Permission was declined. Enable Camera and Microphone for
                this app in your phone&apos;s Settings, then try again.
              </div>
            )}
            <div style={{ marginTop: 16 }}>
              <button
                className="primary-btn"
                disabled={permBusy}
                onClick={() => void requestPermissions()}
              >
                {permBusy
                  ? "Waiting for permission…"
                  : permState === "denied"
                    ? "Try again"
                    : "Enable camera"}
              </button>
            </div>
          </div>
        )}

        {camError && permState === "granted" && (
          <div
            className="empty-note"
            style={{ position: "absolute", inset: "30% 20px auto", zIndex: 9 }}
          >
            {camError}
            <div style={{ marginTop: 16 }}>
              <button className="primary-btn" onClick={() => void startCam(mode)}>
                Retry
              </button>
            </div>
          </div>
        )}

        {/* Top-right cluster is exactly [flash][settings]; the grid toggle
            lives in Settings and the Chennai coverage chip is retired
            (pan-India expansion planned). */}
        {/* Only ever visible when the fix is too coarse to name a ward.
            NOT a status chip — the top bar is deliberately bare (see the
            note above) and a permanent GPS readout is exactly the clutter
            that was removed. This is an exception, and the only chance a
            user gets to wait two seconds instead of filing a complaint
            against the wrong police station. */}
        {gpsStatus === "approximate" && (
          <div className="gps-coarse" role="status">
            <MapPinOff size={14} />
            <span>
              Approximate location{fixAccuracy ? ` — ±${Math.round(fixAccuracy)} m` : ""}
              . Ward and station may be wrong.
            </span>
          </div>
        )}
        {!storageOk && !storageNoted ? (
          <div className="update-banner storage-banner" role="alert">
            <span>
              This browser won't let the app keep photos or videos
              <small>
                Private tabs do this. Each one will download as a file instead, and
                won't be in the app's gallery. Open the app in a normal tab to keep them here.
              </small>
            </span>
            <button type="button" className="update-later" onClick={() => setStorageNoted(true)}>
              OK
            </button>
          </div>
        ) : (
          <UpdateBanner hidden={gpsStatus === "approximate" || recording} />
        )}
        <div className="cam-top">
          <span />
          <div className="cluster">
            {/* Three states on one button, so it must say which it is in
                by more than a highlight: the icon changes shape (struck
                through / A / filled), a letter rides beside it in auto,
                and the accessible name spells the mode out and what
                comes next. `data-lit` is the LAMP, which in auto is not
                the same thing as the MODE. */}
            <button
              className="cam-round flash-btn"
              data-active={flashMode !== "off"}
              data-lit={torch}
              onClick={cycleFlash}
              aria-label={
                flashMode === "off"
                  ? "Flash off. Tap for automatic"
                  : flashMode === "auto"
                    ? `Flash automatic${torch ? ", currently lit" : ", not needed"}. Tap to keep it on`
                    : "Flash on. Tap to turn off"
              }
            >
              {flashMode === "off" ? (
                <ZapOff size={19} />
              ) : (
                <Zap size={19} fill={flashMode === "on" ? "currentColor" : "none"} />
              )}
              {flashMode === "auto" && (
                <span className="flash-auto" aria-hidden="true">
                  A
                </span>
              )}
            </button>
            <button
              className="cam-round"
              onClick={() => navigate("/settings")}
              aria-label="Settings"
            >
              <Settings size={19} />
            </button>
          </div>
        </div>

        {iosHint && (
          <div className="ios-a2hs-hint">
            <span>
              Tired of re-granting permissions each visit? Add this app to
              your Home Screen (Share&nbsp;→&nbsp;Add to Home Screen) — the
              installed app remembers them.
            </span>
            <button
              aria-label="Dismiss"
              onClick={() => {
                localStorage.setItem("gpscam-ios-a2hs", "1");
                setIosHint(false);
              }}
            >
              ✕
            </button>
          </div>
        )}

        {zoomLabel && !toast && (
          <div
            className="cam-toast"
            style={
              (toastPos
                ? {
                    left: toastPos.left,
                    top: toastPos.top,
                    bottom: "auto",
                    transform: `translate(-50%, -50%) rotate(${uiRot}deg)`,
                  }
                : { bottom: "auto", top: "12%" }) as React.CSSProperties
            }
          >
            {zoomLabel}
          </div>
        )}
        {toast && (
          <div
            className="cam-toast"
            style={
              (toastPos
                ? {
                    left: toastPos.left,
                    top: toastPos.top,
                    bottom: "auto",
                    transform: `translate(-50%, -50%) rotate(${uiRot}deg)`,
                  }
                : { bottom: "auto", top: "12%" }) as React.CSSProperties
            }
          >
            {toast}
          </div>
        )}
        {recording && recPos && (
          <div
            className="rec-timer"
            style={
              {
                left: recPos.left,
                top: recPos.top,
                "--ui-rot": `${uiRot}deg`,
              } as React.CSSProperties
            }
          >
            {fmtRec(recSeconds)}
          </div>
        )}

      </main>

      <div key={flashFx} className={`flash-fx${flashFx ? " animate" : ""}`} />
      {flyImg && (
        <img
          key={flyImg.key}
          className="capture-fly"
          src={flyImg.src}
          alt=""
          onAnimationEnd={() => setFlyImg(null)}
        />
      )}
      {/* Samsung-style focus UI: compact square-ish ring, a tappable
          padlock above it (tap to lock/unlock — the icon closes when
          locked), and a thin exposure slider beside it. */}
      {focusPos && (
        <div
          className="focus-ui"
          style={
            {
              left: focusPos.x,
              top: focusPos.y,
              "--ui-rot": `${uiRot}deg`,
            } as React.CSSProperties
          }
        >
          <div
            key={focusPos.key}
            className={`focus-ring hold${afLocked ? " locked" : ""}`}
          />
          <button
            className={`focus-lock-btn${afLocked ? " on" : ""}`}
            aria-label={afLocked ? "Unlock focus" : "Lock focus"}
            onPointerDown={(e) => e.stopPropagation()}
            onPointerUp={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              keepFocusUi();
              if (afLocked) {
                setAfLocked(false);
                void camera.unlockFocus();
              } else {
                void camera.lockFocus().then((ok) => {
                  if (ok) {
                    setAfLocked(true);
                    flashAfChip();
                  }
                  else showToast("Couldn't hold focus — try again");
                });
              }
            }}
          >
            {afLocked ? <Lock size={12} /> : <LockOpen size={12} />}
          </button>
          {evInfo && (
            <div
              className="ev-slider"
              // 0 at the far left, 1 at the far right, 0.5 in the middle:
              // the sun grows and brightens as it travels right, so the
              // control shows what it does before you let go
              style={
                {
                  "--ev-t":
                    evInfo.max > evInfo.min
                      ? (evVal - evInfo.min) / (evInfo.max - evInfo.min)
                      : 0.5,
                } as React.CSSProperties
              }
              onPointerDown={(e) => {
                e.stopPropagation();
                (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
                evDragging.current = true;
                applyEvFromPointer(e.clientX, e.clientY, e.currentTarget);
              }}
              onPointerMove={(e) => {
                e.stopPropagation();
                if (evDragging.current)
                  applyEvFromPointer(e.clientX, e.clientY, e.currentTarget);
              }}
              onPointerUp={(e) => {
                e.stopPropagation();
                evDragging.current = false;
              }}
              onPointerCancel={() => {
                evDragging.current = false;
              }}
            >
              {/* The native range input is display-only here. Its value is
                  computed by the browser from the pointer's X in the
                  element's UNROTATED box, so once the focus cluster rotates
                  for landscape, dragging it became unusable. The pointer is
                  projected onto the slider's real (rotated) axis instead —
                  see applyEvFromPointer — and this input just renders the
                  track and the sun. */}
              <input
                type="range"
                min={evInfo.min}
                max={evInfo.max}
                step={evInfo.step}
                value={evVal}
                readOnly
                tabIndex={-1}
                style={{ pointerEvents: "none" }}
              />
            </div>
          )}

        </div>
      )}

      {afLocked && afChip && !focusPos && (
        <button
          className="af-chip"
          style={
            (toastPos
              ? {
                  left: toastPos.left,
                  top: toastPos.top,
                  transform: `translate(-50%, -50%) rotate(${uiRot}deg)`,
                }
              : {}) as React.CSSProperties
          }
          onClick={() => {
            setAfLocked(false);
            void camera.unlockFocus();
          }}
        >
          <Lock size={12} /> AF locked
        </button>
      )}

      {/* Opaque controls bar — below the viewfinder, never over it. */}
      <div className="cam-controls">
        {/* Lens stops live HERE, not over the picture: always visible,
            never covering the watermark, and small enough to leave the
            viewfinder clean. Pinching updates which one is highlighted. */}
        {zoomStops.length > 1 && (
          <div className="cam-zoomrow">
            {zoomStops.map((z) => (
              <button
                key={z}
                data-active={Math.abs(z - zoomNow) < 0.05}
                disabled={recording && false}
                onClick={() => {
                  // glide, like the stock camera, rather than cut
                  void camera.setZoom(z, true).then((got) => {
                    setZoomNow(got);
                    if (Math.abs(got - z) > 0.05 && camera.lensUnavailable) {
                      showToast("This lens won't open in the app camera — try Phone camera in Settings");
                    }
                  });
                }}
              >
                {fmtZoom(z)}
              </button>
            ))}
          </div>
        )}
        <div className="cam-mode">
          <button
            data-active={mode === "photo"}
            disabled={recording}
            onClick={() => switchMode("photo")}
          >
            PHOTO
          </button>
          <button
            data-active={mode === "video"}
            disabled={recording}
            onClick={() => switchMode("video")}
          >
            VIDEO
          </button>
        </div>
        <div className="cam-actions">
          <button
            className={`thumb-btn${saving > 0 ? " saving" : ""}`}
            onClick={() => navigate("/gallery")}
            aria-label="Gallery"
          >
            {thumbUrl ? (
              <img
                src={thumbUrl}
                alt=""
                // a thumbnail that cannot be read shows the gallery icon,
                // never the browser's broken-image glyph
                onError={() => setThumbUrl(null)}
              />
            ) : (
              <Images size={20} />
            )}
          </button>
          <button
            className={`shutter${mode === "video" ? (recording ? " recording" : " video") : ""}`}
            onClick={onShutter}
            aria-label={mode === "photo" ? "Take photo" : "Record"}
          />
          <button
            className="thumb-btn"
            onClick={() => void flipCamera()}
            aria-label="Switch camera"
          >
            <SwitchCamera size={20} />
          </button>
        </div>
      </div>
      {addrOpen && active && (
        <AddressPicker onClose={() => setAddrOpen(false)} onSaved={showToast} />
      )}
    </div>
  );
}
