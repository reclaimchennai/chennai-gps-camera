/** Shared domain types. */

// ---- Location & jurisdiction --------------------------------------

export interface Fix {
  lat: number;
  lng: number;
  accuracy?: number; // metres
  altitude?: number | null; // metres
  heading?: number | null; // degrees, from GPS velocity
  /** metres per second, from GPS velocity; null when the source has none */
  speed?: number | null;
  timestamp: number;
}

/**
 * Scope honesty: "in" = at least one jurisdiction layer matched in the
 * active region pack; "out" = nothing matched (GPS-only). The legacy
 * values ("gcc" | "tambaram" | "avadi") survive in photos captured by
 * older versions and must keep rendering.
 */
export type Scope = "in" | "out" | "gcc" | "tambaram" | "avadi";

export interface Jurisdiction {
  scope: Scope;
  corporation?: string; // display name, e.g. "Bengaluru Central City Corporation"
  city?: string; // for the title line ("Bengaluru", "Coimbatore", …)
  ward?: string;
  wardName?: string; // e.g. "Sampangirama Nagar" where the data names wards
  zone?: string;
  /** village panchayats: the development block (renders where a ULB's
   *  "Zone · Ward" line would) */
  block?: string;
  /** district (village panchayats) or board name (cantonments) */
  district?: string;
  /** corporation known but ward boundaries not yet published (Avadi) */
  wardPending?: boolean;
  loStation?: string;
  loMeta?: string; // "AC · DC · Zone" enrichment line (Chennai data)
  loPhone?: string;
  trafficStation?: string;
  trafficMeta?: string; // "Sub-Division · District"
  /**
   * The named settlement this point is in — suburb, village or town — from
   * the OSM place layer (lib/geo/places.ts). Not a jurisdiction claim: it
   * is the name a neighbour would use, and it is what corrects a
   * geocoder that answers with a zone or a taluk.
   */
  area?: string;
  /** `area` in the card's languages, where OSM has it */
  areaLocal?: Record<string, string>;
}

// ---- Watermark -----------------------------------------------------

export type LayoutPreset = "detailed" | "compact" | "minimal" | "chennai";

/** Watermark text language. English is the default everywhere. */
export type WatermarkLang = "en" | "ta" | "hi" | "kn" | "te" | "mr" | "bn";
/** "auto" picks dark or light per photo, from the pixels the card covers —
 *  see lib/watermark/contrast.ts. The rest are fixed palettes. */
export type WatermarkTheme = "auto" | "dark" | "light" | "brand";

export interface WatermarkFields {
  brand: boolean;
  datetime: boolean;
  coords: boolean;
  digipin: boolean;
  altitudeAccuracy: boolean;
  address: boolean;
  titleLine: boolean;
  ward: boolean;
  zone: boolean;
  loStation: boolean;
  trafficStation: boolean;
  miniMap: boolean;
  /** location QR (maps link + DIGIPIN) on the card */
  qrCode: boolean;
  compass: boolean;
  /** Live ambient sound level (approximate dB) from the microphone. */
  soundLevel: boolean;
  profilePhoto: boolean;
  socialHandles: boolean;
  customLabel: boolean;
}

export interface WatermarkConfig {
  preset: LayoutPreset;
  fields: WatermarkFields;
  fontScale: number; // 0.8 – 1.4
  opacity: number; // panel background alpha 0 – 1
  theme: WatermarkTheme;
  customLabelText: string;
  /** Card text language. Falls back to English on a device whose fonts
   *  cannot draw the script (see signboard.ts) rather than stamping tofu. */
  language: WatermarkLang;
  /** Online Google-map thumbnail upgrade when connectivity allows (§5.4). */
  onlineMapUpgrade: boolean;
  /** Plate outline for the street-sign template. Chennai's boards point
   *  left, but the shape is a matter of taste and other cities differ. */
  signShape: "arrow-left" | "arrow-right" | "arrow-both" | "box";
  /** Where the card sits on the photo. */
  position:
    | "bottom"
    | "top"
    | "top-left"
    | "top-right"
    | "bottom-left"
    | "bottom-right";
}

/** Everything the renderer may stamp. Resolved at capture time. */
export interface WatermarkData {
  fix: Fix | null;
  jurisdiction: Jurisdiction | null;
  address?: string; // reverse-geocoded, may arrive later
  locality?: string; // for the bold title line
  /**
   * The railway station this photo was taken at, when it was taken at
   * one. Titles the card in place of the locality, because at a station
   * the station IS the address a complaint is about; the street line
   * below is unchanged. Resolved from our own bundled platform
   * envelopes, so it is as offline and as checkable as the ward.
   */
  station?: string;
  bearing?: number; // compass, degrees
  digipin?: string; // India Post DIGIPIN, computed offline when enabled
  /** Ambient sound level at capture, approximate dB (uncalibrated mic). */
  db?: number;
  /** Session sound statistics (since the app was opened). */
  dbStats?: { avg: number; min: number; max: number };
  timestamp: number;
  tzOffsetMinutes: number;
  /** The fix came from a mock/spoofed location provider. Disclosed on the
   *  card, in the details sheet and in shares — never blocked. */
  mockLocation?: boolean;
  /** The address (and title) were chosen by the photographer for this
   *  spot rather than looked up (geo/addressPins.ts) — said on the card. */
  addressChosen?: boolean;
  /**
   * The photo was taken before the phone had a fix, and placed by the
   * first good fix after it (lateFix.ts): this many seconds later. Said
   * on the card; the fix's accuracy already counts how far the phone
   * could have gone in that time.
   */
  fixAfterS?: number;
  /** No fix good enough to place the photo came in time: the card says
   *  so instead of "acquiring". */
  noFix?: boolean;
}

// ---- Profile --------------------------------------------------------

export interface SocialHandle {
  id: string;
  platform: string; // Instagram, X, Facebook, YouTube, LinkedIn, Other
  handle: string;
  show: boolean;
}

export interface Profile {
  displayName: string;
  hasPhoto: boolean; // photo blob lives in the db `assets` store
  handles: SocialHandle[];
}

// ---- Media records ---------------------------------------------------

export type BackfillStatus = "pending" | "done" | "failed" | "not-needed";

export interface PhotoRecord {
  id: string;
  kind: "photo";
  createdAt: number;
  width: number;
  height: number;
  data: WatermarkData;
  config: WatermarkConfig; // config used at capture, for re-composite
  backfill: BackfillStatus;
  hasRaw: boolean; // un-watermarked original retained for backfill
  /** taken without a fix good enough to name a ward: waiting for the
   *  first one after it (lateFix.ts) */
  awaitingFix?: boolean;
  /** the retained raw frame is the front camera's, unmirrored: mirror it
   *  when the card is drawn again, as the first finish did */
  rawMirror?: boolean;
  /** device-download state: "queued" = waiting for the watermark info to
   *  finish (backfill) before the file is saved to the device */
  download?: "queued" | "done";
  annotatedFrom?: string; // id of source photo if this is a flattened copy
  tags?: string[]; // user-assigned, searchable in the gallery
  /** named collections this item belongs to (distinct from free-form tags) */
  albums?: string[];
  /** EXPERIMENTAL on-device licence-plate OCR results. undefined = not
   *  scanned; [] = scanned, none found. */
  plates?: string[];
  /** set when the last scan attempt failed (engine error) — cleared on a
   *  successful scan; lets the UI say WHY there are no plates */
  plateScanError?: string;
  /** set when this photo is a frame grabbed from a recorded video —
   *  groups it under that video in the gallery */
  sourceVideoId?: string;
}

export interface VideoRecord {
  id: string;
  kind: "video";
  createdAt: number;
  duration: number; // seconds
  width: number;
  height: number;
  mimeType: string;
  data: WatermarkData;
  config: WatermarkConfig;
  exported?: boolean; // true for editor-exported (burned) copies
  tags?: string[]; // user-assigned, searchable in the gallery
  /** named collections this item belongs to (distinct from free-form tags) */
  albums?: string[];
  /** recorded with the experimental live-blur setting on — the editor
   *  pre-enables auto face blur for the export */
  liveBlur?: boolean;
  /** face blur was composited into the recording itself — the file on
   *  disk is already blurred, no export needed for privacy */
  blurBurned?: boolean;
  /** the watermark card is already burned into the recording (live) —
   *  the editor must not stamp it a second time on export */
  watermarkBurned?: boolean;
  /** street address was missing at record time — the queue fills
   *  record.data in later so exports/shares carry the full watermark */
  backfill?: BackfillStatus;
  /** rebuilt from stored chunks after the app stopped mid-recording —
   *  everything up to the last complete fragment */
  recovered?: boolean;
}

export type MediaRecord = PhotoRecord | VideoRecord;

// ---- Settings ---------------------------------------------------------

export type AppTheme = "system" | "light" | "dark";

/** Watermark/UI date style. Tokens follow common date-format notation. */
export type DateFormat = "DD/MM/YYYY" | "D MMMM YYYY" | "D MMM YYYY";

export interface AppSettings {
  gridLines: boolean;
  /** EXPERIMENTAL: on-device licence-plate OCR on captured photos */
  plateOcr: boolean;
  /**
   * Prefer civic-body names over the geocoder's own.
   *
   * ON: an address our bundled boundary data cannot corroborate still
   * supplies the street line, but never titles the card — the title falls
   * back to the local body we resolved ourselves. Right for filing, since
   * the body named is the one that owns the problem.
   *
   * OFF (default): whatever the geocoder answers is used as-is. Some
   * users would rather see the street or neighbourhood they recognise
   * than the municipality that governs it.
   *
   * Either way this only decides the ADDRESS and the title. Ward, zone
   * and police station always come from our own polygons — they are the
   * point of the app and they are not a geocoder's to guess at.
   */
  civicBodyNames: boolean;
  /**
   * Let the photographer choose the card's address for a spot — from the
   * buildings and places within 50 m, a search, or by typing — remembered
   * for later photos there (geo/addressPins.ts). For buildings with
   * several tenants, which no geocoder can tell apart. Tapping the card on
   * the camera screen opens the chooser; off, a tap focuses as usual.
   */
  addressChooser: boolean;
  /**
   * Flash: off, automatic, or always on.
   *
   * The web platform offers `torch` — a steady LED — and not a
   * shutter-synchronised flash, so all three modes are really about when
   * that light is lit. "auto" keeps it lit while the scene is measurably
   * too dark (see lib/lightmeter.ts) rather than pulsing it per shot,
   * which would put a focus-and-exposure wait back between every tap.
   */
  flashMode: "off" | "auto" | "on";
  /** capture quality: "auto" adapts to the device tier */
  captureQuality: "auto" | "720p" | "1080p" | "max";
  /**
   * Take stills from the sensor rather than from the preview frame.
   *
   * Sharper files, at the cost of the shutter: the sensor path runs a
   * focus and exposure cycle per shot, which on Android is hundreds of
   * milliseconds with the preview stalled. Off by default — this is a
   * camera for catching a moment on a street, and a missed frame cannot
   * be recovered by any amount of resolution.
   */
  fullSensorStills: boolean;
  /**
   * Which camera photo mode uses in the Android app. "phone" is CameraX —
   * the phone's own camera stack, with real lens switching, working
   * tap-to-focus and zero-shutter-lag stills; "browser" is the WebView
   * camera every version before it used, kept as the way back if a phone
   * misbehaves. Video and the browser build use the browser camera either
   * way.
   */
  cameraEngine: "phone" | "browser";
  mirrorFrontPhoto: boolean;
  /** Android app: also save the camera's own photo, without the card, in
   *  DCIM/GPS Camera/Originals. Off by default (extra storage). */
  saveOriginals?: boolean;
  /** Auto-download each captured photo to the device (Downloads folder
   *  on the web build; gallery apps index it). */
  autoSaveToDevice: boolean;
  /** UI theme; "system" follows prefers-color-scheme. */
  appTheme: AppTheme;
  dateFormat: DateFormat;
  /** The date without the time, on the card and in everything the file
   *  carries (its name, its EXIF, a video's MP4 header) — for photos
   *  where the time of a visit could identify a petitioner. */
  hideTime?: boolean;
  /** EXPERIMENTAL: on-device face blur in the live viewfinder; burns into
   *  photos at capture, pre-arms auto-blur for video exports. */
  liveFaceBlur: boolean;
  /** User calibration offset (dB) added to the sound meter so it can be
   *  matched against a reference noise-meter app. */
  dbCalibration: number;
  /** Optional Google Cloud key for the PWA geocode/static-map upgrade (§7). */
  googleApiKey: string;
  /** Optional Mappls (MapmyIndia) key — Indian addresses, user-supplied. */
  mapplsApiKey: string;
  /** "system" = the Android OS geocoder; only offered in the native app. */
  geocoder: "auto" | "system" | "google" | "mappls" | "nominatim" | "off";
}
