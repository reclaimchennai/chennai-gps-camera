/**
 * The native camera (CameraX, android/.../NativeCameraPlugin.java), from
 * the web side.
 *
 * Like native.ts, this never imports Capacitor: in the browser the plugin
 * simply is not there and `nativeCameraAvailable()` is false, so the web
 * build carries no native code paths that could run.
 */

export interface NativeCameraInfo {
  zoom: number;
  zoomMin: number;
  zoomMax: number;
  hasFlash: boolean;
  /** zero-shutter-lag stills: the frame of the press, from a ring buffer */
  zsl: boolean;
  evSupported: boolean;
  evMin: number;
  evMax: number;
  evStep: number;
  evIndex: number;
  facing: "environment" | "user";
  /** zoom factor of each physical lens behind the camera (0.6, 3, …) */
  lenses?: number[];
  /** the ultrawide is a separate camera, reached by switching below 1x */
  lensSwitch?: boolean;
  /** the camera the preview is on: "main", or the switched-to lens's id */
  lens?: string;
  /** every camera the phone offers, by camera2 id */
  cameras?: NativeCameraEntry[];
  stillW?: number;
  stillH?: number;
  /** the recorder's frame, in the sensor's orientation */
  videoW?: number;
  videoH?: number;
  mode?: "photo" | "video";
  previewW?: number;
  previewH?: number;
}

/** One camera as the phone lists it. */
export interface NativeCameraEntry {
  /** the camera2 id — the WebView labels it "camera2 <id>, facing …" */
  id: string;
  facing: "back" | "front" | "other";
  /** zoom it stands for against the main camera facing the same way */
  factor: number;
  /** sensor megapixels */
  mp: number;
  /** physical lenses, for a logical multi-camera */
  lenses?: number;
}

/** A finished native recording. */
export interface NativeRecorded {
  ok: boolean;
  error: number;
  durationMs: number;
  startedAt: number;
  path?: string;
  thumb?: string;
  bytes?: number;
  width?: number;
  height?: number;
  /** written to DCIM/GPS Camera */
  saved?: boolean;
  /** false when the recording ended without the page asking */
  asked?: boolean;
}

/** A still the camera wrote, and its upright size when the plugin knows it. */
export interface NativeStill {
  path: string;
  width?: number;
  height?: number;
}

/** One strip of the card, at its place in the upright photo. */
export interface OverlayBand {
  x: number;
  y: number;
  /** PNG or WebP with alpha, base64 */
  png: string;
}

export interface NativeComposite {
  path: string;
  thumb: string;
  width: number;
  height: number;
  /** written to DCIM/GPS Camera */
  saved: boolean;
  decodeMs: number;
  drawMs: number;
  encodeMs: number;
  saveMs: number;
}

/** A file the plugin wrote, as a Blob, without decoding it. */
export async function readNativeFile(path: string): Promise<Blob> {
  const c = cap();
  const url = c?.convertFileSrc ? c.convertFileSrc(path) : `file://${path}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`read failed: ${res.status}`);
  return res.blob();
}

export interface DeviceRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface ListenerHandle {
  remove(): Promise<void> | void;
}

interface NativeCameraPlugin {
  start(opts: {
    facing: string;
    rect: DeviceRect;
    maxStill: number;
    /** frame shape: "4:3" photos, "16:9" video */
    aspect?: "4:3" | "16:9";
    /** bind for recording instead of stills (v1.50+) */
    mode?: "photo" | "video";
    recordLongEdge?: number;
    recordBitrate?: number;
  }): Promise<NativeCameraInfo>;
  /** photo <-> video without stopping the camera (v1.50+) */
  setMode?(opts: { mode: "photo" | "video"; recordLongEdge?: number; recordBitrate?: number }): Promise<NativeCameraInfo>;
  /** the card drawn into every recorded frame: upright strips for a
   *  frame of width x height */
  setOverlay?(opts: { bands: OverlayBand[]; width: number; height: number }): Promise<void>;
  startRecording?(opts: {
    rotation: number;
    lat?: number;
    lng?: number;
    /** clear the MP4 header's times, and keep the time out of a fallback name (v1.58+) */
    hideTime?: boolean;
  }): Promise<{
    ok: boolean;
    audio: boolean;
    startedAt: number;
  }>;
  stopRecording?(opts: { galleryName?: string }): Promise<NativeRecorded>;
  stop(): Promise<void>;
  setRect(opts: { rect: DeviceRect }): Promise<void>;
  setVisible(opts: { visible: boolean }): Promise<void>;
  setZoom(opts: { ratio: number }): Promise<{ zoom: number }>;
  focus(opts: { x: number; y: number; lock?: boolean }): Promise<{ success: boolean }>;
  cancelFocus(): Promise<void>;
  setTorch(opts: { on: boolean }): Promise<{ ok: boolean }>;
  setExposure(opts: { index: number }): Promise<{ ok: boolean; index?: number }>;
  light(): Promise<{ iso?: number; exposureNs?: number }>;
  capture(opts: { rotation: number }): Promise<{
    path: string;
    ms: number;
    /** waited before the camera was asked (UI thread, lens change) */
    waitMs?: number;
    /** from asking the camera to the sensor starting the photo: the
     *  shutter lag itself (v1.54.1+) */
    startMs?: number;
    zsl: boolean;
    /** upright size of the JPEG (v1.50+) */
    width?: number;
    height?: number;
  }>;
  /** finish a still natively: upright, card drawn, EXIF, gallery, thumb */
  composite(opts: {
    path: string;
    bands: OverlayBand[];
    mirror?: boolean;
    exif?: string;
    quality?: number;
    galleryName?: string;
    takenAt?: number;
    /** also save the camera's own file, without the card (v1.57+) */
    originalName?: string;
    /** take the camera's time tags out of that original (v1.58+) */
    hideTime?: boolean;
  }): Promise<NativeComposite>;
  /** rear cameras and their lens factors, read without opening any */
  lensTable(): Promise<{ cameras: NativeCameraEntry[] }>;
  /** the viewfinder right now, small — for the shutter animation */
  snapshot(opts: { width: number }): Promise<{ dataUrl: string }>;
  release(opts: { path: string }): Promise<void>;
  addListener(
    event: "zoom" | "stream" | "lens" | "recorded",
    cb: (data: Record<string, unknown>) => void
  ): Promise<ListenerHandle> | ListenerHandle;
}

interface CapacitorGlobal {
  isNativePlatform?: () => boolean;
  convertFileSrc?: (path: string) => string;
  Plugins?: { NativeCamera?: NativeCameraPlugin };
}

function cap(): CapacitorGlobal | undefined {
  return (window as { Capacitor?: CapacitorGlobal }).Capacitor;
}

export function nativeCamera(): NativeCameraPlugin | undefined {
  const c = cap();
  return c?.isNativePlatform?.() ? c.Plugins?.NativeCamera : undefined;
}

/** True only inside an APK that ships the CameraX plugin. */
export function nativeCameraAvailable(): boolean {
  return Boolean(nativeCamera());
}

/**
 * Read a still the plugin wrote, as an upright bitmap, and delete the file.
 *
 * The plugin writes a JPEG with an EXIF orientation for how the phone was
 * held; `imageOrientation: "from-image"` applies it, so the bitmap is the
 * right way up without the web layer rotating anything.
 */
export async function readNativeStill(path: string): Promise<ImageBitmap> {
  const c = cap();
  const url = c?.convertFileSrc ? c.convertFileSrc(path) : `file://${path}`;
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`read failed: ${res.status}`);
    const blob = await res.blob();
    return await createImageBitmap(blob, { imageOrientation: "from-image" });
  } finally {
    void nativeCamera()?.release({ path });
  }
}

/** A web-layer element's box, in the device pixels the plugin lays out in. */
export function deviceRectOf(el: Element): DeviceRect {
  const r = el.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  return {
    x: Math.round(r.left * dpr),
    y: Math.round(r.top * dpr),
    width: Math.round(r.width * dpr),
    height: Math.round(r.height * dpr),
  };
}
