import { updateText, useUpdateOffer } from "./UpdateBanner";
import { checkForUpdate, startUpdate } from "../lib/update";
import { useEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { Screen, Row, Toggle, blurOnEnter } from "./ui";
import { useLiveStore, useSettingsStore } from "../store";
import { navigate } from "../nav";
import { lastGeocodeDiagnostic } from "../lib/geocode";
import { lastCapture } from "../lib/camera";
import { isNativeApp, isInstalledApp } from "../lib/native";
import { startMeter, stopMeter } from "../lib/audio/meter";
import { testPlateReader, warmPlateReader } from "../lib/detect/plates";
import { qualitySummary } from "../lib/quality";
import { camera, loadLensProfile, type Lens } from "../lib/camera";
import { lastLight } from "../lib/lightmeter";
import { nativeCameraAvailable } from "../lib/nativeCamera";
import {
  allAddressPins,
  onAddressPinsChange,
  removeAddressPin,
  type AddressPin,
} from "../lib/geo/addressPins";

// TEMPORARY (owner request): show the classic blinking NEW gif on the
// live-face-blur row until 2026-07-21, after which the Experimental chip
// returns automatically. Delete /new.gif and this block after that date.
const NEW_GIF_UNTIL = Date.UTC(2026, 6, 21); // months are 0-based → July 21
// plate reader launched 2026-07-19 — its NEW gif runs a week
const PLATE_NEW_UNTIL = Date.UTC(2026, 6, 27);

const WHEEL_ITEM_PX = 36;

/** Scroll-snap number wheel (clock-app style) for the calibration
 *  reference level: 0–120 dB, centre item selected. */
function WheelPicker({
  value,
  onChange,
  min = 0,
  max = 120,
}: {
  value: number;
  onChange: (v: number) => void;
  min?: number;
  max?: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const settleTimer = useRef(0);

  useEffect(() => {
    const el = ref.current;
    if (el) el.scrollTop = (value - min) * WHEEL_ITEM_PX;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onScroll = () => {
    const el = ref.current;
    if (!el) return;
    window.clearTimeout(settleTimer.current);
    settleTimer.current = window.setTimeout(() => {
      const idx = Math.round(el.scrollTop / WHEEL_ITEM_PX);
      const v = Math.min(max, Math.max(min, min + idx));
      if (v !== value) onChange(v);
    }, 80);
  };

  const count = max - min + 1;
  return (
    <div className="wheel-wrap">
      {/* keyboard users must be able to reach and scroll this list; a
          scrollable div with no tabindex is unreachable without a mouse */}
      <div
        className="wheel"
        ref={ref}
        onScroll={onScroll}
        tabIndex={0}
        aria-label="Value"
      >
        <div className="wheel-pad" />
        {Array.from({ length: count }, (_, i) => (
          <div
            key={i}
            className="wheel-item"
            data-active={min + i === value}
            onClick={() => {
              const el = ref.current;
              if (el)
                el.scrollTo({ top: i * WHEEL_ITEM_PX, behavior: "smooth" });
            }}
          >
            {min + i}
          </div>
        ))}
        <div className="wheel-pad" />
      </div>
      <div className="wheel-band" />
    </div>
  );
}

/** Name a lens by what it is, since Android only ever labels them
 *  "camera2 N, facing back". */
function lensName(l: Lens): string {
  if (Math.abs(l.factor - 1) < 0.05) return "Main (1x)";
  if (l.factor < 1) return `Ultra-wide (${String(l.factor).replace(/^0/, "")}x)`;
  return `Telephoto (${l.factor}x)`;
}

/** The addresses chosen by hand, each removable — they are personal
 *  places, and a stale one should be one tap from gone. */
function SavedAddresses() {
  const [pins, setPins] = useState<AddressPin[]>(() => allAddressPins());
  useEffect(() => onAddressPinsChange(() => setPins(allAddressPins())), []);
  if (!pins.length) return null;
  return (
    <div className="row" style={{ display: "block" }}>
      <div className="label">Chosen addresses</div>
      <div className="hint" style={{ margin: "2px 0 8px" }}>
        Each is used for photos within 50 m of where you chose it. Remove one
        to go back to the automatic address there.
      </div>
      {pins.map((p) => (
        <div key={p.id} className="pin-row">
          <div className="pin-text">
            {p.title && <div className="pin-title">{p.title}</div>}
            {p.address && <div className="hint">{p.address}</div>}
            <div className="hint">
              {p.lat.toFixed(5)}, {p.lng.toFixed(5)} ·{" "}
              {new Date(p.createdAt).toLocaleDateString()}
            </div>
          </div>
          <button
            className="ghost-btn"
            aria-label={`Remove the chosen address ${p.title ?? p.address}`}
            onClick={() => void removeAddressPin(p.id)}
          >
            Remove
          </button>
        </div>
      ))}
    </div>
  );
}

export default function SettingsView() {
  const settings = useSettingsStore((s) => s.settings);
  const setSettings = useSettingsStore((s) => s.setSettings);
  const liveDb = useLiveStore((s) => s.db);
  const native = isNativeApp();
  const installed = isInstalledApp();
  // this APK ships the CameraX camera
  const phoneCam = nativeCameraAvailable();
  // reference level the user is exposing the mic to (dB), for Match
  const [calRef, setCalRef] = useState(60);
  const [advOpen, setAdvOpen] = useState(false);
  // tap the row to re-read; the value changes as the live address resolves
  const [, setDiagTick] = useState(0);
  const diagText = (): string => {
    const c = lastCapture();
    const cap = !c
      ? "last photo: none yet this session"
      : c.engine === "native"
        ? `last photo: ${c.width}×${c.height} from the phone camera` +
          `${c.zsl ? ", zero shutter lag" : ""}${c.ms != null ? `, ${c.ms} ms to the file` : ""}`
        : `last photo: ${c.width}×${c.height} from the ${c.source}`;
    const l = lastLight();
    // Which SIGNAL the meter had matters as much as its verdict: a phone
    // reporting no exposure data can never fire the automatic flash, and
    // that reads exactly like a broken feature unless it is stated.
    const light = l
      ? `light meter: ${l.dark ? "dark" : "enough light"} — ${l.detail}, from ${l.source}`
      : "light meter: idle (flash is not on Automatic)";
    return `${cap}\n${light}\n${geoDiag()}`;
  };
  const geoDiag = (): string => {
    const d = lastGeocodeDiagnostic();
    if (!d) return "No address looked up yet — tap after the card shows a place.";
    return [
      `provider: ${d.provider}${d.corroborated ? " ✓ agrees with our map data" : " ✗ does not"}`,
      d.localitySuppressed ? "title suppressed — using our own city" : `title: ${d.locality ?? "(none)"}`,
      `our data says: ${d.truth.join(" · ") || "(nothing resolved)"}`,
      `address: ${d.address ?? "(none)"}`,
      // what the provider actually said, and what we changed — so a name
      // that looks wrong can be traced to its source
      ...(d.refinements?.length
        ? [
            `geocoder said: ${d.geocoderSaid?.locality ?? "(no area)"} / ${d.geocoderSaid?.address ?? ""}`,
            ...d.refinements.map((n) => `• ${n}`),
          ]
        : []),
    ].join("\n");
  };
  const [plateTest, setPlateTest] = useState<string | null>(null);
  // Rear lenses the app found (empty when the platform exposes only one).
  // Read from the saved profile, not just the live controller: arriving
  // here from the camera used to show an empty or half-rebuilt list, which
  // is what made the settings look like they had reset themselves.
  const [lenses, setLenses] = useState<Lens[]>(() =>
    camera.lenses.length > 1 ? camera.lenses : loadLensProfile()
  );
  const [controls, setControls] = useState<Record<string, string> | null>(null);
  const [copied, setCopied] = useState(false);
  const [calibrating, setCalibrating] = useState(false);
  const [calResult, setCalResult] = useState<string | null>(null);
  useEffect(() => {
    const sync = () =>
      setLenses(camera.lenses.length > 1 ? camera.lenses : loadLensProfile());
    sync();
    window.addEventListener("gpscam:lenses-updated", sync);
    return () => window.removeEventListener("gpscam:lenses-updated", sync);
  }, []);

  // keep the mic meter running here so the calibration row shows a live
  // reading; CameraView restarts its own metering when it regains focus
  useEffect(() => {
    if (!advOpen) return;
    startMeter();
    return () => stopMeter();
  }, [advOpen]);

  return (
    <Screen title="Settings">
      <div className="card">
        <Row
          label="Watermark"
          hint="Fields, layout, style, profile & social handles"
          onClick={() => navigate("/settings/watermark")}
        />
      </div>

      <div className="card">
        <div className="card-title">Appearance</div>
        <Row label="Theme" hint="System follows your phone's light/dark setting">
          <div className="seg" style={{ width: 210 }}>
            {(["system", "light", "dark"] as const).map((t) => (
              <button
                key={t}
                data-active={settings.appTheme === t}
                onClick={() => setSettings({ appTheme: t })}
              >
                {t[0].toUpperCase() + t.slice(1)}
              </button>
            ))}
          </div>
        </Row>
      </div>

      <div className="card">
        <div className="card-title">Camera</div>
        {/* the native app always saves captures to the gallery — no
            toggle to confuse things there */}
        {!native && (
          <Row
            label="Auto-save photos to device"
            hint={
              installed
                ? "Saves each shot to your phone's Downloads. Because this is a web app, your browser announces every download with a banner — turn this off to stop the banners; photos stay in the app's gallery either way, and you can still share or save any of them individually."
                : "Each shot is also saved to your phone (Downloads), so it shows in the gallery app"
            }
          >
            <Toggle
              on={settings.autoSaveToDevice}
              onChange={(v) => setSettings({ autoSaveToDevice: v })}
            />
          </Row>
        )}
        <Row label="Grid lines">
          <Toggle
            on={settings.gridLines}
            onChange={(v) => setSettings({ gridLines: v })}
          />
        </Row>
        <Row
          label="Mirror front-camera photos"
          hint="Save selfies as seen in the preview"
        >
          <Toggle
            on={settings.mirrorFrontPhoto}
            onChange={(v) => setSettings({ mirrorFrontPhoto: v })}
          />
        </Row>
        {isNativeApp() && (
          <Row
            label="Also save the original photo"
            hint="A second copy of each photo without the card, in DCIM/GPS Camera/Originals, to share the plain picture. Uses more storage. Videos are saved with the card only."
          >
            <Toggle
              on={settings.saveOriginals === true}
              onChange={(v) => setSettings({ saveOriginals: v })}
            />
          </Row>
        )}
      </div>

      <div className="card">
        <button
          className="adv-toggle"
          aria-expanded={advOpen}
          onClick={() => setAdvOpen((o) => !o)}
        >
          <span className="card-title" style={{ padding: 0 }}>Advanced</span>
          <ChevronDown
            size={18}
            style={{
              transition: "transform 0.25s ease",
              transform: advOpen ? "rotate(180deg)" : "none",
            }}
          />
        </button>
        <div className="adv-body" data-open={advOpen}>
          <div>
            {phoneCam && (
              <div className="row" style={{ display: "block" }}>
                <div className="label">Camera</div>
                <div className="hint" style={{ margin: "2px 0 8px" }}>
                  {settings.cameraEngine === "phone"
                    ? "Phone camera: the phone's real lenses as you zoom, including the wide lens where the phone allows apps to use it, focus that stays on what you tap, full-resolution photos, and video recorded by the phone with the card in every frame."
                    : "App camera: the browser's view of the camera. Lower-resolution photos, and on many phones no wide lens. Live face blur always uses it."}
                </div>
                <div className="seg" style={{ width: "100%" }}>
                  {(
                    [
                      ["browser", "App camera"],
                      ["phone", "Phone camera"],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      data-active={settings.cameraEngine === key}
                      onClick={() => {
                        // a deliberate choice outlives any default change
                        try {
                          localStorage.setItem("gpscam-engine-chosen", "1");
                        } catch {
                          // storage unavailable
                        }
                        setSettings({ cameraEngine: key });
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <div className="row" style={{ display: "block" }}>
              <div className="label">Capture quality</div>
              <div className="hint" style={{ margin: "2px 0 8px" }}>
                {qualitySummary()} Higher settings look better but can stutter
                on phones with less memory.
              </div>
              <div className="seg" style={{ width: "100%" }}>
                {(
                  [
                    ["auto", "Auto"],
                    ["720p", "720p"],
                    ["1080p", "1080p"],
                    ["max", "Max"],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    data-active={settings.captureQuality === key}
                    onClick={() => {
                      setSettings({ captureQuality: key });
                      // restart the stream so the new preview size applies
                      window.dispatchEvent(new Event("gpscam:restart-camera"));
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <Row
              label="Choose the address by hand"
              hint="For buildings with several offices or shops, which no map service can tell apart from coordinates. Tap the card on the camera screen to pick from the places within 50 m, search for one, or type it. Your choice is used for every photo you take within 50 m of that spot, and the card says the address was chosen by you. Coordinates, ward and police station are never changed."
            >
              <Toggle
                on={settings.addressChooser}
                onChange={(v) => setSettings({ addressChooser: v })}
              />
            </Row>
            <SavedAddresses />

            <Row
              label="Prefer civic body names"
              hint="Off: the card names the street and neighbourhood — the geocoder's answer, with any zone or taluk it printed as a place swapped for the neighbourhood you are actually in. On: where our own boundary data disagrees with the geocoder, the title names the local body that governs the spot, which is the one a complaint goes to. Ward, zone and police station come from our own maps either way."
            >
              <Toggle
                on={settings.civicBodyNames}
                onChange={(v) => setSettings({ civicBodyNames: v })}
              />
            </Row>

            {/* the phone camera always takes full-sensor stills, with no
                wait — the trade this toggle offers is the app camera's */}
            {!(phoneCam && settings.cameraEngine === "phone") && (
              <Row
                label="Full-sensor photos"
                hint="Sharper files, slower shutter. The camera runs a focus and exposure cycle for every shot instead of taking the frame already on screen, which on many phones means a noticeable wait and a stalled preview between photos. Leave this off for shooting on the move."
              >
                <Toggle
                  on={settings.fullSensorStills}
                  onChange={(v) => setSettings({ fullSensorStills: v })}
                />
              </Row>
            )}

            <div className="row" style={{ display: "block" }}>
              <div className="label">Camera lenses</div>
              <div className="hint" style={{ margin: "2px 0 8px" }}>
                {camera.engine === "native"
                  ? "Photos use the phone's own camera, which changes lens by itself as you zoom, the way its camera app does. The settings below apply to video."
                  : lenses.length > 1
                  ? "Pinch past 1x to switch lenses. Whichever lens is set to 1x is the one the viewfinder opens on, so if the wide and normal views are the wrong way round, swap their settings here."
                  : camera.seamlessZoom
                    ? "This phone lets the camera itself zoom across its lenses, so wide and telephoto are handled for you and switch without any interruption. Nothing to configure."
                    : "Only one rear camera is available to the app on this device, so zoom is digital. Nothing to configure."}
              </div>
              {lenses.map((l) => (
                <div
                  key={l.deviceId}
                  style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 6 }}
                >
                  <span
                    className="hint"
                    style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                  >
                    {lensName(l)}
                  </span>
                  <div className="seg" style={{ width: 190 }}>
                    {[0.6, 1, 2, 3, 5].map((f) => (
                      <button
                        key={f}
                        data-active={Math.abs(l.factor - f) < 0.05}
                        onClick={() => {
                          // tell the controller too, so it re-sorts and the
                          // next 1x opens the lens just named 1x
                          camera.setLensFactor(l.deviceId, f);
                          setLenses((prev) =>
                            [...prev]
                              .map((x) =>
                                x.deviceId === l.deviceId ? { ...x, factor: f } : x
                              )
                              .sort((a, b) => a.factor - b.factor)
                          );
                        }}
                      >
                        {f < 1 ? String(f).replace(/^0/, "") : f}x
                      </button>
                    ))}
                  </div>
                </div>
              ))}
              {lenses.length > 1 && (
                <>
                  <button
                    className="ghost-btn"
                    style={{ marginTop: 10 }}
                    disabled={calibrating}
                    onClick={() => {
                      setCalibrating(true);
                      setCalResult(null);
                      void camera.calibrateLenses().then((n) => {
                        setCalibrating(false);
                        setCalResult(
                          n > 0
                            ? `Measured ${n} lens${n > 1 ? "es" : ""}.`
                            : "Could not measure the lenses. Point the camera at something with detail in it, in good light, and try again."
                        );
                      });
                    }}
                  >
                    {calibrating ? "Measuring…" : "Measure automatically"}
                  </button>
                  <div className="hint" style={{ marginTop: 6 }}>
                    {calibrating
                      ? "Hold the phone still and keep something detailed in view."
                      : (calResult ??
                        "Compares what each lens sees to work out its real zoom. Takes a few seconds and needs a detailed scene, not a blank wall.")}
                  </div>
                </>
              )}
              <button
                className="ghost-btn"
                style={{ marginTop: 10 }}
                onClick={() => {
                  // forget everything and let the camera rediscover from
                  // scratch — the escape hatch when a phone's remembered
                  // line-up is stale or wrong
                  camera.forgetLenses();
                  setLenses([]);
                  setCalResult(null);
                  window.dispatchEvent(new Event("gpscam:restart-camera"));
                }}
              >
                Detect lenses again
              </button>
            </div>

            {/* styled exactly like the other settings rows: bold label,
                lighter hint at the standard size */}
              <div className="row" style={{ display: "block" }}>
                <div className="label">Camera capabilities</div>
                <div className="hint" style={{ margin: "2px 0 8px" }}>
                  The Android app and Chrome are given different camera
                  controls on the same phone, which decides what tap-to-focus
                  and focus lock can do here.
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button
                    className="ghost-btn"
                    onClick={() => setControls(camera.controlReport())}
                  >
                    {controls ? "Refresh" : "Check"}
                  </button>
                  {controls && (
                    <button
                      className="ghost-btn"
                      onClick={() => {
                        const text = Object.entries(camera.controlReport())
                          .map(([k, v]) => `${k}: ${v}`)
                          .join("\n");
                        void navigator.clipboard
                          ?.writeText(text)
                          .then(() => setCopied(true))
                          .catch(() => setCopied(false));
                      }}
                    >
                      {copied ? "Copied" : "Copy for a report"}
                    </button>
                  )}
                </div>
                {controls && (
                  <div className="hint" style={{ marginTop: 8, lineHeight: 1.6 }}>
                    {Object.entries(controls).map(([k, v]) => (
                      <div key={k}>
                        <strong style={{ color: "var(--text)" }}>{k}:</strong> {v}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            <div className="row" style={{ display: "block" }}>
              <div className="label">
                Noise meter calibration
                {settings.dbCalibration !== 0 &&
                  ` (${settings.dbCalibration > 0 ? "+" : ""}${settings.dbCalibration} dB)`}
              </div>
              <div className="hint" style={{ lineHeight: 1.5 }}>
                Phone microphones are not calibrated instruments, so the
                meter can drift from reality. To correct it, expose the
                phone to a sound of a known level — a calibrated 60 dB
                reference tone, or simply a noise-meter app you trust
                running next to it. Pick that known level on the wheel
                below, then tap Match while the sound is playing; the meter
                computes the exact offset.
              </div>
              <div className="hint" style={{ marginTop: 6 }}>
                Current live reading:{" "}
                <strong style={{ color: "var(--text)" }}>
                  {liveDb != null ? `≈ ${liveDb} dB` : "listening…"}
                </strong>
              </div>
              <div className="cal-controls">
                <WheelPicker value={calRef} onChange={setCalRef} />
                <button
                  className="ghost-btn"
                  disabled={liveDb == null}
                  onClick={() => {
                    if (liveDb == null) return;
                    // current uncalibrated reading + new offset = target
                    const raw = liveDb - settings.dbCalibration;
                    setSettings({
                      dbCalibration: Math.max(
                        -40,
                        Math.min(40, Math.round(calRef - raw))
                      ),
                    });
                  }}
                >
                  Match
                </button>
                <button
                  className="ghost-btn"
                  disabled={settings.dbCalibration === 0}
                  onClick={() => setSettings({ dbCalibration: 0 })}
                >
                  Reset
                </button>
              </div>
            </div>

            <Row
              label={
                <>
                  Live face blur{" "}
                  <span className="exp-chip">Experimental</span>
                  {Date.now() < NEW_GIF_UNTIL && (
                    <img
                      src="/new.gif"
                      alt="New"
                      style={{ height: 15, verticalAlign: "-2px", marginLeft: 6 }}
                    />
                  )}
                </>
              }
              hint="Blurs detected faces in the viewfinder and burns them into photos and recorded videos. Best-effort — always review; uses more battery."
            >
              <Toggle
                on={settings.liveFaceBlur}
                onChange={(v) => setSettings({ liveFaceBlur: v })}
              />
            </Row>

            <Row
              label={
                <>
                  Licence plate reader{" "}
                  <span className="exp-chip">Experimental</span>
                  {Date.now() < PLATE_NEW_UNTIL && (
                    <img
                      src="/new.gif"
                      alt="New"
                      style={{ height: 15, verticalAlign: "-2px", marginLeft: 6 }}
                    />
                  )}
                </>
              }
              hint="Reads vehicle number plates from photos, fully on-device, in the background — never slows the shutter. Found plates show on the photo and ride along when you share it. Best-effort: verify before reporting."
            >
              <Toggle
                on={settings.plateOcr}
                onChange={(v) => {
                  setSettings({ plateOcr: v });
                  // pre-download/compile the engine now, so the first real
                  // scan isn't also the slow warm-up
                  if (v) warmPlateReader();
                }}
              />
            </Row>
            {settings.plateOcr && (
              <div className="row" style={{ display: "block" }}>
                <button
                  className="ghost-btn"
                  disabled={plateTest === "running"}
                  onClick={() => {
                    setPlateTest("running");
                    void testPlateReader().then((r) =>
                      setPlateTest(`${r.ok ? "✓" : "✗"} ${r.detail}`)
                    );
                  }}
                >
                  {plateTest === "running" ? "Testing…" : "Test the reader"}
                </button>
                {plateTest && plateTest !== "running" && (
                  <div className="hint" style={{ marginTop: 6 }}>
                    {plateTest}
                  </div>
                )}
              </div>
            )}

            <div className="card-title" style={{ paddingTop: 14 }}>
              Address lookup (online)
            </div>
            <Row
              label="Provider"
              hint="Addresses are fetched in the background — never before a photo saves"
            >
              <select
                aria-label="Address provider"
                style={{ width: 160 }}
                value={settings.geocoder}
                onChange={(e) =>
                  setSettings({
                    geocoder: e.target.value as typeof settings.geocoder,
                  })
                }
              >
                <option value="auto">Automatic</option>
                {native && <option value="system">System (Android)</option>}
                <option value="nominatim">OpenStreetMap</option>
                <option value="google">Google (needs key)</option>
                <option value="mappls">Mappls (needs key)</option>
                <option value="off">Off</option>
              </select>
            </Row>
            <Row
              label="Google Maps API key"
              hint="Optional. Enables Google addresses + real map thumbnails"
            >
              <input
                style={{ width: 170 }}
                type="password"
                placeholder="Not set"
                enterKeyHint="done"
                onKeyDown={blurOnEnter}
                value={settings.googleApiKey}
                onChange={(e) =>
                  setSettings({ googleApiKey: e.target.value.trim() })
                }
              />
            </Row>
            <Row
              label="Mappls API key"
              hint="Optional. MapmyIndia addresses — strong Indian coverage"
            >
              <input
                style={{ width: 170 }}
                type="password"
                placeholder="Not set"
                enterKeyHint="done"
                onKeyDown={blurOnEnter}
                value={settings.mapplsApiKey}
                onChange={(e) =>
                  setSettings({ mapplsApiKey: e.target.value.trim() })
                }
              />
            </Row>
            <Row
              label="Diagnostics"
              hint={diagText()}
              onClick={() => setDiagTick((t) => t + 1)}
            />
            <Row
              label="Backup & restore"
              hint="Save your settings and tags, or recover photos after a reinstall"
              onClick={() => navigate("/settings/backup")}
            />
          </div>
        </div>
      </div>

      <div className="card">
        {!native && (
          <Row
            label="Android app (APK)"
            hint="Native Android build — English addresses from the phone's own geocoder, saves straight to the gallery"
            onClick={() => {
              // the newest release, straight from GitHub — avoids the
              // Cloudflare-cached copy of the self-hosted file. Its APK is
              // named for its version, so the release page, not a file
              // name that changes ("app-release.apk" stopped existing)
              window.location.href =
                "https://github.com/reclaimchennai/chennai-gps-camera/releases/latest";
            }}
          />
        )}
        {native && <UpdateRow />}
        <Row
          label="Report an issue"
          hint="Send feedback or a bug"
          onClick={() => navigate("/report")}
        />
        <Row
          label="About, data & accuracy"
          hint="Boundary data caveats, licences"
          onClick={() => navigate("/about")}
        />
        <Row
          label="Privacy policy"
          hint="What stays on your device, and the few things that don't"
          onClick={() => {
            window.open(
              "https://cam.reclaim.city/privacy.html",
              "_blank",
              "noopener,noreferrer"
            );
          }}
        />
      </div>
    </Screen>
  );
}

/** Settings → "App updates": what is installed, and the update when one
 *  is out — a tap looks again, whatever the last check said. */
function UpdateRow() {
  const offer = useUpdateOffer();
  const [state, setState] = useState<"idle" | "checking" | "current">("idle");
  const text = offer && updateText(offer);
  return (
    <Row
      label={
        !offer
          ? "App updates"
          : offer.stage === "offer"
            ? offer.versionName
              ? `Update to ${offer.versionName}`
              : "Update the app"
            : text!.title
      }
      hint={
        offer
          ? offer.stage === "offer"
            ? `You have ${offer.current}. ${offer.via === "play" ? "Updates here, from Google Play" : offer.via === "store" ? "Opens Google Play" : "Downloads the new APK"}`
            : text!.detail
          : state === "checking"
            ? "Checking…"
            : state === "current"
              ? "You have the newest version"
              : "Tap to check for a new version"
      }
      onClick={async () => {
        if (offer) {
          void startUpdate(offer);
          return;
        }
        setState("checking");
        const o = await checkForUpdate(true);
        setState(o ? "idle" : "current");
      }}
    />
  );
}
