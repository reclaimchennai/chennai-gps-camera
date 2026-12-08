/**
 * Can this browser record a canvas? Asked of the browser itself, once.
 *
 * The camera records a composited canvas — frame, face blur and the
 * watermark card — through canvas.captureStream() and MediaRecorder. On
 * iOS that has a long history of recording black frames at the right
 * length (WebKit bugs 181663, 229611): a video of the right duration,
 * all black, with the gallery thumbnail looking fine because it is taken
 * from the live viewfinder, not from the file. Reported on an iPhone in
 * Firefox (WebKit underneath): every recording blank, the older ones too.
 * Safari on a Mac records the same canvas perfectly, so nothing short of
 * the phone itself can say whether it works.
 *
 * So the phone is asked. Entering video mode records about a second of a
 * small hidden canvas carrying a bright marker, plays it back and looks
 * for the marker. Tried in order:
 *   "offdom"  an opaque canvas kept off the page (what has always run);
 *   "dom"     the same canvas attached to the page — WebKit's capture of
 *             a canvas that is not in the document is one of the open
 *             failures;
 *   "raw"     neither carries the picture: record the camera stream as
 *             it is. The card is not burned into the file, but the
 *             recording is evidence rather than a black rectangle.
 *
 * Only a test clip that plays back and is dark where the marker was
 * counts as a failure. One that cannot be played back at all says
 * nothing about the camera, and changes nothing: a working phone must
 * never lose the card because a test went wrong.
 *
 * The answer is kept per browser version (localStorage), so the test
 * runs once, not on every visit.
 */
import { pickRecordingMime } from "./postprocess";

export type CanvasRecordMode = "offdom" | "dom" | "raw";

const KEY = "gpscam-canvas-rec-v1";

function storedFor(): CanvasRecordMode | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as { ua?: string; mode?: CanvasRecordMode };
    return v.ua === navigator.userAgent && v.mode ? v.mode : null;
  } catch {
    return null;
  }
}

function store(mode: CanvasRecordMode): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ua: navigator.userAgent, mode }));
  } catch {
    // a private tab: it is asked again next visit, which is fine
  }
}

let known: CanvasRecordMode | null = null;
let running: Promise<CanvasRecordMode | null> | null = null;

/** What the last test said; null while it has not run or could not tell. */
export function canvasRecordMode(): CanvasRecordMode | null {
  known ??= storedFor();
  return known;
}

/** Keep a canvas in the document without showing it or taking touches. */
export function attachHidden(c: HTMLCanvasElement): () => void {
  const s = c.style;
  s.position = "fixed";
  s.left = "0";
  s.top = "0";
  s.width = "2px";
  s.height = "2px";
  s.opacity = "0.01";
  s.pointerEvents = "none";
  s.zIndex = "-1";
  c.setAttribute("aria-hidden", "true");
  document.body.appendChild(c);
  return () => c.remove();
}

const W = 320;
const H = 240;

/** Record ~1 s of a canvas showing the camera with a white block over its
 *  left third; true if the block is there in the played-back file, false
 *  if it is dark, null if the file could not be played back. */
async function trial(live: HTMLVideoElement, inDom: boolean): Promise<boolean | null> {
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  const g = c.getContext("2d", { alpha: false });
  if (!g) return null;
  const detach = inDom ? attachHidden(c) : null;
  let raf = 0;
  let done = false;
  const paint = () => {
    if (done) return;
    if (live.videoWidth) g.drawImage(live, 0, 0, W, H);
    else {
      g.fillStyle = "#336";
      g.fillRect(0, 0, W, H);
    }
    g.fillStyle = "#fff";
    g.fillRect(0, 0, W / 3, H);
    raf = requestAnimationFrame(paint);
  };
  paint();
  try {
    const mime = pickRecordingMime();
    const stream = c.captureStream(30);
    const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    const chunks: Blob[] = [];
    rec.ondataavailable = (e) => {
      if (e.data.size) chunks.push(e.data);
    };
    const stopped = new Promise<void>((res) => (rec.onstop = () => res()));
    rec.start();
    await new Promise((r) => setTimeout(r, 1200));
    rec.stop();
    await Promise.race([stopped, new Promise((r) => setTimeout(r, 3000))]);
    stream.getTracks().forEach((t) => t.stop());
    if (!chunks.length) return null;
    return await markerVisible(new Blob(chunks, { type: (rec.mimeType || mime || "video/mp4").split(";")[0] }));
  } catch {
    return null;
  } finally {
    done = true;
    cancelAnimationFrame(raf);
    detach?.();
  }
}

/** Play the clip and read the marker's brightness from a frame of it. */
async function markerVisible(blob: Blob): Promise<boolean | null> {
  const v = document.createElement("video");
  v.muted = true;
  v.playsInline = true;
  v.setAttribute("playsinline", "");
  const url = URL.createObjectURL(blob);
  v.src = url;
  try {
    const playing = await Promise.race([
      new Promise<boolean>((res) => {
        v.onerror = () => res(false);
        // iOS decodes nothing until the clip plays; muted inline play is
        // allowed without a gesture
        v.onloadeddata = () => {
          void v.play().catch(() => res(false));
        };
        v.ontimeupdate = () => {
          if (v.currentTime >= 0.3) res(true);
        };
      }),
      new Promise<boolean>((res) => setTimeout(() => res(false), 6000)),
    ]);
    v.pause();
    if (!playing || !v.videoWidth) return null;
    const k = document.createElement("canvas");
    k.width = 32;
    k.height = 24;
    const kg = k.getContext("2d", { willReadFrequently: true });
    if (!kg) return null;
    kg.drawImage(v, 0, 0, 32, 24);
    // the middle of the marker, clear of its edge and of any blur
    const d = kg.getImageData(2, 4, 6, 16).data;
    let sum = 0;
    for (let i = 0; i < d.length; i += 4) sum += d[i] + d[i + 1] + d[i + 2];
    return sum / (d.length / 4) / 3 > 140;
  } catch {
    return null;
  } finally {
    v.removeAttribute("src");
    v.load();
    URL.revokeObjectURL(url);
  }
}

/**
 * Find out, once, how this browser can record a canvas. Resolves to the
 * mode to use, or null when the test could not tell (then the recording
 * runs as it always has).
 */
export function probeCanvasRecording(live: HTMLVideoElement): Promise<CanvasRecordMode | null> {
  const have = canvasRecordMode();
  if (have) return Promise.resolve(have);
  if (
    typeof MediaRecorder === "undefined" ||
    typeof HTMLCanvasElement.prototype.captureStream !== "function"
  ) {
    return Promise.resolve(null);
  }
  running ??= (async () => {
    const off = await trial(live, false);
    if (off === null) return null;
    let mode: CanvasRecordMode;
    if (off) mode = "offdom";
    else {
      const dom = await trial(live, true);
      if (dom === null) return null;
      mode = dom ? "dom" : "raw";
    }
    known = mode;
    store(mode);
    return mode;
  })().finally(() => {
    running = null;
  });
  return running;
}
