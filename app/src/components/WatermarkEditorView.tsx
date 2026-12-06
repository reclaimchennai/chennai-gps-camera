import { useEffect, useRef, useState, type ReactNode } from "react";
import { Screen, Row, Toggle, blurOnEnter } from "./ui";
import { useLiveStore, useSettingsStore } from "../store";
import { renderWatermark, type WatermarkAssets } from "../lib/watermark/render";
import { renderMiniMap } from "../lib/watermark/minimap";
import { renderLocationQr } from "../lib/watermark/qr";
import { latLngToDigipin } from "../lib/geo/digipin";
import { chennaiSignAssets, collectWatermarkData, getProfilePhoto } from "../lib/capture";
import { FIELD_META, langMeta, PRESET_META, SIGN_SHAPE_META } from "../lib/watermark/presets";
import { currentPackId } from "../lib/geo/geodata";
import { langIsAwayFromHome } from "../lib/i18n/languages";
import { isChennaiJurisdiction } from "../lib/watermark/signboard";
import { fmtDateOnly } from "../lib/geo/format";
import ProfileFields from "./ProfileFields";
import type { DateFormat, WatermarkData } from "../types";

const DATE_FORMATS: DateFormat[] = ["DD/MM/YYYY", "D MMMM YYYY", "D MMM YYYY"];

/** Fallback preview data when there's no live GPS fix (e.g. desktop). */
const SAMPLE: WatermarkData = {
  fix: {
    lat: 13.049953,
    lng: 80.282403,
    accuracy: 6,
    altitude: 9,
    heading: null,
    timestamp: 0,
  },
  jurisdiction: {
    scope: "in",
    corporation: "Greater Chennai Corporation",
    city: "Chennai",
    ward: "123",
    zone: "Zone 9 Teynampet",
    loStation: "D3 Ice House PS",
    trafficStation: "E1 Mylapore",
  },
  address: "Kamarajar Salai, Marina Beach, Chennai 600005",
  locality: "Mylapore, Chennai",
  bearing: 74,
  // the preview is an example card, so it carries example readings — a
  // live noise level does not exist in photo mode (the microphone is
  // released) and without one the toggle looked like it did nothing
  db: 68,
  dbStats: { avg: 62, min: 51, max: 79 },
  timestamp: 0,
  tzOffsetMinutes: new Date().getTimezoneOffset(),
};

export default function WatermarkEditorView() {
  const config = useSettingsStore((s) => s.watermark);
  const profile = useSettingsStore((s) => s.profile);
  const setWatermark = useSettingsStore((s) => s.setWatermark);
  const settings = useSettingsStore((s) => s.settings);
  const setSettings = useSettingsStore((s) => s.setSettings);
  // the live jurisdiction, at component scope — the render pipeline's
  // `data` is built inside an effect and is not visible to the JSX
  const liveJurisdiction = useLiveStore((s) => s.lookupResult?.jurisdiction);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const assetsRef = useRef<WatermarkAssets>({});
  // The pinned preview eats half the screen while the keyboard is up —
  // collapse it whenever a text input has focus so users can see what
  // they type, and slide it back when the keyboard goes away.
  const [typing, setTyping] = useState(false);
  useEffect(() => {
    const isText = (el: EventTarget | null) => {
      const t = el as HTMLElement | null;
      if (!t) return false;
      const tag = t.tagName;
      return (
        tag === "TEXTAREA" ||
        (tag === "INPUT" &&
          !["checkbox", "radio", "range", "file"].includes(
            (t as HTMLInputElement).type
          ))
      );
    };
    const onFocusIn = (e: FocusEvent) => {
      if (isText(e.target)) setTyping(true);
    };
    const onFocusOut = () => {
      // wait a beat: focus may be moving between two inputs
      window.setTimeout(() => {
        if (!isText(document.activeElement)) setTyping(false);
      }, 120);
    };
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("focusout", onFocusOut);
    return () => {
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("focusout", onFocusOut);
    };
  }, []);

  // Live preview — same renderer as capture (§5.3: one implementation).
  // Shows JUST the card (tight crop, no fake photo behind it); only when
  // the social strip is on does it show the full frame, since the strip
  // lives on the photo edge outside the card.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const live = useLiveStore.getState();
      const data: WatermarkData = live.fix
        ? { ...collectWatermarkData(), timestamp: Date.now() }
        : { ...SAMPLE, timestamp: Date.now() };
      if (config.fields.soundLevel && data.db == null && !data.dbStats) {
        // photo mode holds no microphone, so there is no live level to
        // show; the example one keeps the toggle honest about what the
        // card will carry
        data.db = SAMPLE.db;
        data.dbStats = SAMPLE.dbStats;
      }
      // Every asset is cleared as well as set. They were only ever
      // assigned, so switching the mini-map or the QR OFF left the old
      // one on the preview until the screen was reopened — the toggle
      // appeared to do nothing.
      if (config.fields.miniMap && data.fix) {
        const m = await renderMiniMap(
          data.fix.lat,
          data.fix.lng,
          live.fix ? live.lookupResult : null
        );
        assetsRef.current.miniMap = m ?? null;
      } else {
        assetsRef.current.miniMap = null;
      }
      if (config.fields.qrCode && data.fix) {
        assetsRef.current.qr = await renderLocationQr({
          lat: data.fix.lat,
          lng: data.fix.lng,
          digipin: data.digipin ?? latLngToDigipin(data.fix.lat, data.fix.lng) ?? undefined,
        });
      } else {
        assetsRef.current.qr = null;
      }
      assetsRef.current.profilePhoto = await getProfilePhoto();
      Object.assign(assetsRef.current, await chennaiSignAssets(config, data));
      if (cancelled) return;

      const canvas = canvasRef.current;
      if (!canvas) return;
      const cssW = (canvas.parentElement?.clientWidth ?? 360) - 8;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);

      // render into a virtual full frame, then crop
      const W = 1080;
      const H = 1440;
      const off = document.createElement("canvas");
      off.width = W;
      off.height = H;
      const octx = off.getContext("2d");
      if (!octx) return;
      const fullFrame =
        config.fields.socialHandles || config.fields.profilePhoto;
      if (fullFrame) {
        octx.fillStyle = "#4b5563"; // neutral stand-in, only to place the strip
        octx.fillRect(0, 0, W, H);
      }
      const panel = renderWatermark(
        octx, W, H, data, config, profile, assetsRef.current,
        { preview: true }
      );

      let sx = 0, sy = 0, sw = W, sh = H;
      if (!fullFrame && panel) {
        const padPx = 20;
        sx = Math.max(0, panel.x - padPx);
        sy = Math.max(0, panel.y - padPx);
        sw = Math.min(W - sx, panel.width + padPx * 2);
        sh = Math.min(H - sy, panel.height + padPx * 2);
      }

      let cw = cssW;
      let ch = (cssW * sh) / sw;
      const maxH = 340;
      if (ch > maxH) {
        ch = maxH;
        cw = (maxH * sw) / sh;
      }
      canvas.width = Math.round(cw * dpr);
      canvas.height = Math.round(ch * dpr);
      canvas.style.width = `${Math.round(cw)}px`;
      canvas.style.height = `${Math.round(ch)}px`;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(off, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
    })();
    return () => {
      cancelled = true;
    };
  }, [config, profile, settings.dateFormat, settings.hideTime]);

  const set = (patch: Partial<typeof config>) =>
    setWatermark({ ...config, ...patch });
  const setField = (key: keyof typeof config.fields, v: boolean) =>
    set({ fields: { ...config.fields, [key]: v } });

  return (
    <Screen title="Watermark">
      {/* frozen while scrolling: every toggle updates it live; all
          changes save immediately — there is no save button */}
      <div className="wm-preview-wrap" data-typing={typing}>
        <canvas ref={canvasRef} className="wm-preview" />
      </div>

      <div className="card" style={{ marginTop: 14 }}>
        <div className="card-title">Template</div>
        <div style={{ padding: "10px 14px" }}>
          <div className="seg">
            {PRESET_META.map((p) => (
              <button
                key={p.key}
                data-active={config.preset === p.key}
                onClick={() => {
                  // remembered so no future default change ever moves a
                  // layout this person picked on purpose (see store.ts)
                  try {
                    localStorage.setItem("gpscam-preset-chosen", "1");
                  } catch {
                    // storage unavailable — the choice still applies
                  }
                  set({ preset: p.key });
                }}
              >
                {p.label}
              </button>
            ))}
          </div>
          <div className="hint" style={{ marginTop: 8 }}>
            {PRESET_META.find((p) => p.key === config.preset)?.hint}
          </div>
          {config.preset === "chennai" &&
            (liveJurisdiction && liveJurisdiction.scope !== "out" ? (
              <div className="hint" style={{ marginTop: 6 }}>
                {`Active here — addressed to ${
                  liveJurisdiction.corporation ??
                  liveJurisdiction.district ??
                  "your local body"
                }.`}
                {isChennaiJurisdiction(liveJurisdiction)
                  ? " Carries the GCC and Singara Chennai emblems."
                  : " The GCC emblems appear only inside Greater Chennai Corporation."}
              </div>
            ) : (
              <div
                className="hint"
                style={{ marginTop: 6, color: "#fbbf24" }}
              >
                No local body matched where you are, so the plain detailed
                card is used. See About for coverage.
              </div>
            ))}
        </div>
        {config.preset === "chennai" && (
          <div className="row" style={{ display: "block" }}>
            <div className="label">Sign shape</div>
            <div className="hint" style={{ margin: "2px 0 8px" }}>
              Chennai's boards point left — the rest are a matter of taste
            </div>
            <div className="seg">
              {SIGN_SHAPE_META.map((sh) => (
                <button
                  key={sh.key}
                  data-active={(config.signShape ?? "arrow-left") === sh.key}
                  onClick={() => set({ signShape: sh.key })}
                >
                  {sh.label}
                </button>
              ))}
            </div>
          </div>
        )}
        <div className="row" style={{ display: "block" }}>
          <div className="label">Card language</div>
          <div className="hint" style={{ margin: "2px 0 8px" }}>
            Falls back to English if your phone has no font for the script
          </div>
          {langIsAwayFromHome(config.language, currentPackId()) && (
            <div
              className="hint"
              style={{ margin: "-4px 0 8px", color: "#fbbf24" }}
            >
              Showing English here — this language isn't used in this area, and
              we don't hold local place or station names in it. Your choice is
              kept and returns when you're back.
            </div>
          )}
          <div className="seg">
            {langMeta(currentPackId(), config.language).map((l) => (
              <button
                key={l.key}
                data-active={config.language === l.key}
                onClick={() => set({ language: l.key })}
              >
                {l.label}
              </button>
            ))}
          </div>
        </div>
        <div className="row" style={{ display: "block" }}>
          <div className="label">Card position</div>
          <div className="hint" style={{ margin: "2px 0 8px" }}>
            Corners apply to landscape shots — portrait cards span the width
          </div>
          {(
            [
              ["top-left", "Top left"],
              ["top", "Top"],
              ["top-right", "Top right"],
              ["bottom-left", "Bottom left"],
              ["bottom", "Bottom"],
              ["bottom-right", "Bottom right"],
            ] as const
          ).reduce<[string, string][][]>((rows, opt, i) => {
            if (i % 3 === 0) rows.push([]);
            rows[rows.length - 1].push([opt[0], opt[1]]);
            return rows;
          }, []).map((row, ri) => (
            <div
              key={ri}
              className="seg"
              style={{ marginTop: ri ? 6 : 0, width: "100%" }}
            >
              {row.map(([key, label]) => (
                <button
                  key={key}
                  data-active={config.position === key}
                  onClick={() =>
                    set({ position: key as typeof config.position })
                  }
                >
                  {label}
                </button>
              ))}
            </div>
          ))}
        </div>
      </div>

      <div className="card">
        <div className="card-title">Fields</div>
        {FIELD_META.map((f) => {
          // Related options expand inline right under their toggle and
          // stay open while the field is on.
          let expansion: ReactNode = null;
          if (f.key === "datetime" && config.fields.datetime) {
            expansion = (
              <div className="field-expand">
                {DATE_FORMATS.map((df) => (
                  <button
                    key={df}
                    className="expand-option"
                    data-active={settings.dateFormat === df}
                    onClick={() => setSettings({ dateFormat: df })}
                  >
                    <span className="radio-dot" />
                    {fmtDateOnly(Date.now(), df)}
                  </button>
                ))}
                <Row
                  label="Show the time"
                  hint="Off: the date only — on the card, in the file name and in the photo's or video's details — where the time of a visit could identify someone."
                >
                  <Toggle
                    on={settings.hideTime !== true}
                    onChange={(v) => setSettings({ hideTime: !v })}
                  />
                </Row>
              </div>
            );
          } else if (f.key === "miniMap" && config.fields.miniMap) {
            expansion = (
              <div className="field-expand">
                <Row
                  label="Google Maps imagery when online"
                  hint="Needs the API key from Settings. Offline photos use the built-in boundary map."
                >
                  <Toggle
                    on={config.onlineMapUpgrade}
                    onChange={(v) => set({ onlineMapUpgrade: v })}
                  />
                </Row>
              </div>
            );
          } else if (f.key === "socialHandles" && config.fields.socialHandles) {
            expansion = (
              <div className="field-expand">
                <ProfileFields />
              </div>
            );
          } else if (f.key === "customLabel" && config.fields.customLabel) {
            expansion = (
              <div className="field-expand">
                <input
                  placeholder="Custom label text"
                  value={config.customLabelText}
                  enterKeyHint="done"
                  onKeyDown={blurOnEnter}
                  onChange={(e) => set({ customLabelText: e.target.value })}
                />
              </div>
            );
          }
          return (
            <div key={f.key}>
              <Row label={f.label} hint={f.hint}>
                <Toggle
                  on={config.fields[f.key]}
                  onChange={(v) => setField(f.key, v)}
                />
              </Row>
              {expansion}
            </div>
          );
        })}
      </div>

      <div className="card">
        <div className="card-title">Style</div>
        <Row label="Theme">
          <div className="seg" style={{ width: 260 }}>
            {(["auto", "dark", "light", "brand"] as const).map((t) => (
              <button
                key={t}
                data-active={config.theme === t}
                onClick={() => set({ theme: t })}
              >
                {t[0].toUpperCase() + t.slice(1)}
              </button>
            ))}
          </div>
        </Row>
        <Row label="Text size">
          <input
            type="range"
            aria-label="Text size"
            style={{ width: 150 }}
            min={0.8}
            max={1.4}
            step={0.05}
            value={config.fontScale}
            onChange={(e) => set({ fontScale: Number(e.target.value) })}
          />
        </Row>
        <Row
          label="Panel opacity"
          hint="A floor, not a setting: the card is raised above this whenever the photo behind it would make the text hard to read."
        >
          <input
            type="range"
            aria-label="Panel opacity"
            style={{ width: 150 }}
            min={0.15}
            max={1}
            step={0.05}
            value={config.opacity}
            onChange={(e) => set({ opacity: Number(e.target.value) })}
          />
        </Row>
      </div>

    </Screen>
  );
}
