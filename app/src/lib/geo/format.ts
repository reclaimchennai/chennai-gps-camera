/** Display formatting for coordinates, dates, and jurisdiction lines. */
import { useSettingsStore } from "../../store";
import { tamilPlace } from "./tamil-places";
import { LANGS, renderLang, type CardLang } from "../i18n/languages";
import { currentPackId } from "./geodata";

export function fmtLat(lat: number): string {
  return `${Math.abs(lat).toFixed(6)}°${lat >= 0 ? "N" : "S"}`;
}

export function fmtLng(lng: number): string {
  return `${Math.abs(lng).toFixed(6)}°${lng >= 0 ? "E" : "W"}`;
}

/**
 * Localised labels for the numeric rows.
 *
 * Tamil and Hindi weekday names are long — "வெள்ளிக்கிழமை" is twice the width
 * of "Friday" — so the localised date line uses the ABBREVIATED weekday
 * and month. A full Tamil date pushed the row past the plate and got
 * shrunk to the point of being harder to read than the abbreviation.
 */
/**
 * The language to format in.
 *
 * These read the live setting when nothing is passed, which is right for
 * UI callers — but the RENDERER must pass the language of the config it
 * is drawing. Re-compositing a photo replays `record.config`, so a card
 * captured in Tamil would otherwise pick up whatever the user has since
 * switched to, and print its coordinates and date in the wrong language
 * from the labels beside them.
 */
function cardLang(explicit?: unknown): CardLang {
  return renderLang(
    explicit ?? useSettingsStore.getState().watermark?.language,
    currentPackId()
  );
}

export function fmtCoordsLine(
  lat: number,
  lng: number,
  lang?: unknown
): string {
  const l = LANGS[cardLang(lang)].coords;
  return `${l.lat} ${lat.toFixed(6)}°  ${l.lng} ${lng.toFixed(6)}°`;
}

const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

/** Date portion in the given user format ("11/07/2026", "11 July 2026", …). */
export function fmtDateOnly(
  ts: number,
  format: "DD/MM/YYYY" | "D MMMM YYYY" | "D MMM YYYY"
): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  if (format === "D MMMM YYYY")
    return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
  if (format === "D MMM YYYY")
    return `${d.getDate()} ${MONTHS[d.getMonth()].slice(0, 3)} ${d.getFullYear()}`;
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
}

/** "Wednesday, 08/07/2026 06:47:32 PM UTC+05:30" (§5.3 reference layout).
 *  The date portion follows the user's date-format setting. Seconds are
 *  included so video watermarks can tick in real time.
 *
 *  With "Show the time" off it is the day and date alone ("Wednesday,
 *  08/07/2026"): no time and no UTC offset. `withTime` overrides the
 *  setting for the app's own screens. */
export function fmtDateLine(
  ts: number,
  tzOffsetMinutes: number,
  langIn?: unknown,
  withTime?: boolean
): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  let h = d.getHours();
  const ampm = h >= 12 ? "PM" : "AM";
  h = h % 12 || 12;
  const off = -tzOffsetMinutes; // JS offset is minutes *behind* UTC
  const sign = off >= 0 ? "+" : "-";
  const abs = Math.abs(off);

  const { dateFormat: format, hideTime } = useSettingsStore.getState().settings;
  const timeOn = withTime ?? hideTime !== true;
  const lang = cardLang(langIn);
  if (lang !== "en") {
    const loc = LANGS[lang].locale;
    let wd: string, dm: string, mer: string;
    try {
      wd = new Intl.DateTimeFormat(loc, { weekday: "short" }).format(d);
      dm = new Intl.DateTimeFormat(loc, {
        day: "numeric", month: "short", year: "numeric",
      }).format(d);
      // ICU hands back Latin "AM"/"PM" for several Indian locales, so the
      // meridiem comes from the registry rather than from Intl
      mer = LANGS[lang].meridiem[ampm === "AM" ? 0 : 1];
    } catch {
      // no ICU data for this locale here — an English row beats a thrown
      // renderer and a blank card
      wd = WEEKDAYS[d.getDay()];
      dm = fmtDateOnly(ts, format);
      mer = ampm;
    }
    if (!timeOn) return `${wd}, ${dm}`;
    return (
      `${wd}, ${dm} ` +
      `${pad(h)}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ${mer} ` +
      `UTC${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
    );
  }
  if (!timeOn) return `${WEEKDAYS[d.getDay()]}, ${fmtDateOnly(ts, format)}`;
  return (
    `${WEEKDAYS[d.getDay()]}, ${fmtDateOnly(ts, format)} ` +
    `${pad(h)}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ${ampm} ` +
    `UTC${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

export function fmtAltAccuracy(
  altitude?: number | null,
  accuracy?: number,
  lang?: unknown
): string {
  const parts: string[] = [];
  const a = LANGS[cardLang(lang)].alt;
  const altL = a.label;
  const m = a.metre;
  if (altitude != null) parts.push(`${altL} ${altitude.toFixed(0)} ${m}`);
  if (accuracy != null) parts.push(`±${accuracy.toFixed(0)} ${m}`);
  return parts.join("  ");
}

const COMPASS_POINTS = [
  "N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE",
  "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW",
];

export function fmtBearing(deg: number): string {
  const idx = Math.round(((deg % 360) + 360) % 360 / 22.5) % 16;
  return `${COMPASS_POINTS[idx]} ${Math.round(((deg % 360) + 360) % 360)}°`;
}

export function fmtWard(ward?: string): string {
  if (!ward) return "";
  // Ward numbers come zero-padded from the shapefile ("028")
  const n = ward.replace(/^0+/, "");
  return n || ward;
}

/** Official GCC zone numbering — the boundary data carries names only. */
const GCC_ZONE_NUMBERS: Record<string, number> = {
  thiruvottriyur: 1,
  manali: 2,
  madhavaram: 3,
  tondiarpet: 4,
  royapuram: 5,
  "thiru-vika-nagar": 6,
  ambattur: 7,
  "anna nagar": 8,
  teynampet: 9,
  kodambakkam: 10,
  valasarvakkam: 11,
  alandur: 12,
  adyar: 13,
  perungudi: 14,
  shozhanganallur: 15,
};

/**
 * A zone's number and name, from however its pack spells it.
 *
 * The packs carry zones every which way, and two of them repeated the
 * word: the statewide Tamil Nadu data writes "2 Zone 02" (Erode) and
 * "3 Central Zone-Iii" (Madurai), which came out "Zone 2 (Zone 02)" and
 * "Zone 3 (Central Zone-Iii)". There the leading number is another
 * scheme — wards in blocks of fifteen (Thoothukudi's wards 1-15 are "1",
 * 16-30 "2"), while the name is the zone: "1 West Zone", "2 West Zone"
 * and "3 West Zone" are all West. So a name that says "zone" itself is
 * believed over the leading number, and only a number in the name
 * ("Zone 02", "-Iii") is the zone's.
 */
const ROMAN: Record<string, number> = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10 };
function zoneParts(zone: string): { num?: number; name?: string } {
  let raw = zone.replace(/\s+/g, " ").trim();
  // "3 East Zone", "4 Zone 03", "3 Central Zone-Iii": the name carries
  // the zone; the leading number is the other scheme
  const named = raw.match(/^\d+\s+(.*\bzone\b.*)$/i);
  if (named) {
    const rest = named[1];
    const only = rest.match(/^zone\s*0*(\d+)$/i);
    if (only) return { num: Number(only[1]) };
    const m = rest.match(/^(.+?)\s+zone(?:\s*-?\s*([ivx]+|\d+))?$/i);
    if (m) {
      const n = m[2] ? (ROMAN[m[2].toLowerCase()] ?? Number(m[2])) : undefined;
      return { num: n && Number.isFinite(n) ? n : undefined, name: m[1].trim() };
    }
  }
  // "North Zone" → "North" (the prefix we add would double the word)
  raw = raw.replace(/\s+zone$/i, "").trim();
  // "Zone 5 Royapuram" / "Zone 2" → strip the leading word, keep the rest
  raw = raw.replace(/^zone\s*/i, "").trim();

  // "5 Royapuram" or bare "2" (no name to bracket)
  const leading = raw.match(/^(\d+)(?:\s+(.+))?$/);
  if (leading) {
    const rest = leading[2]?.trim();
    if (!rest) return { num: Number(leading[1]) };
    const n = Number(leading[1]);
    // "0 Nagercoil": zero numbers nothing
    return n ? { num: n, name: rest } : { name: rest };
  }

  // "Gandhinagar (2)" — name with the number already parenthesised
  const trailing = raw.match(/^(.+?)\s*\((\d+)\)$/);
  if (trailing) return { num: Number(trailing[2]), name: trailing[1].trim() };

  // bare name — only Chennai's zones are numbered without embedding the
  // number in the data itself
  return { num: GCC_ZONE_NUMBERS[raw.toLowerCase()], name: raw || undefined };
}

/** The zone without the word "Zone": "9 (Teynampet)", "Central", "2".
 *  For a line that already prints its own "Zone" label. */
export function fmtZoneValue(zone?: string, langIn?: unknown): string {
  if (!zone) return "";
  const lang = cardLang(langIn);
  if (/^borough/i.test(zone)) return zone;
  const nm = (v: string): string => (lang === "ta" ? tamilPlace(v) : null) ?? v;
  const { num, name } = zoneParts(zone);
  if (num && name) return `${num} (${nm(name)})`;
  if (num) return String(num);
  return name ? nm(name) : "";
}

/** Number-first, name in brackets — same convention as fmtWard, so the
 *  zone and ward read consistently everywhere, regardless of how each
 *  city pack happens to encode the raw value:
 *  "Teynampet" → "Zone 9 (Teynampet)" (Chennai, via the lookup table)
 *  "Zone 5 Royapuram" → "Zone 5 (Royapuram)" (Chennai, "Zone N Name")
 *  "Gandhinagar (2)" → "Zone 2 (Gandhinagar)" (Bengaluru, "Name (N)")
 *  "Zone 2" → "Zone 2"; boroughs pass through unchanged. */
export function fmtZone(zone?: string, langIn?: unknown): string {
  if (!zone) return "";
  // Kolkata-style boroughs are their own term — no "Zone" prefix
  if (/^borough/i.test(zone)) return zone;
  // the word itself, and the place inside the brackets, both follow the
  // card's language — a Tamil footer reading "மண்டலம் : Zone 5 (Royapuram)"
  // was the last Latin island on an otherwise Tamil card
  const value = fmtZoneValue(zone, langIn);
  return value ? `${LANGS[cardLang(langIn)].zoneWord} ${value}` : "";
}
