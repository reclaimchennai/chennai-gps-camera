#!/usr/bin/env node
/**
 * "Show the time" off: the date only, everywhere the file goes.
 *
 * Asked for so the time of a visit can't be used to find and track
 * petitioners. Hiding it on the card alone would not do that: the file
 * name (IMG_<date>_<time>_gpscam.jpg) and the EXIF (DateTimeOriginal,
 * GPSTimeStamp) would still carry it to anyone the photo is sent to. So
 * this checks the card line, the copied details, the file name and the
 * EXIF, with the option off and on. The app's own detail screen keeps the
 * time (it never leaves the phone).
 *
 *   node scripts/check-date-only.mjs
 */
import { chromium } from "playwright";
import { createServer } from "vite";

const server = await createServer({
  server: { port: 4602, host: "127.0.0.1" },
  logLevel: "error",
});
await server.listen();
const browser = await chromium.launch();
let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

try {
  const page = await browser.newPage();
  await page.goto("http://127.0.0.1:4602/", { waitUntil: "load" });
  const r = await page.evaluate(async () => {
    const store = await import("/src/store.ts");
    for (let i = 0; i < 100 && !store.useSettingsStore.getState().hydrated; i++) {
      await new Promise((res) => setTimeout(res, 20));
    }
    const { fmtDateLine } = await import("/src/lib/geo/format.ts");
    const { suggestedName } = await import("/src/lib/share.ts");
    const { exifApp1 } = await import("/src/lib/exif.ts");
    const { timestampFromName } = await import("/src/lib/importPhotos.ts");
    // the UMD build: as a plain script it hangs itself on window
    await import("/node_modules/piexifjs/piexif.js");
    const piexif = window.piexif;

    // 7 Aug 2026, 18:32:41 local
    const ts = new Date(2026, 7, 7, 18, 32, 41).getTime();
    const tz = new Date(ts).getTimezoneOffset();
    const data = {
      timestamp: ts,
      tzOffsetMinutes: tz,
      fix: { lat: 13.0827, lng: 80.2707, accuracy: 5, timestamp: ts },
      address: "Ripon Building, Chennai",
    };
    const exifOf = () => {
      const b64 = exifApp1(data);
      const ex = piexif.load(atob(b64));
      return {
        dto: ex.Exif?.[piexif.ExifIFD.DateTimeOriginal] ?? null,
        gpsTime: ex.GPS?.[piexif.GPSIFD.GPSTimeStamp] ?? null,
        gpsDate: ex.GPS?.[piexif.GPSIFD.GPSDateStamp] ?? null,
        lat: ex.GPS?.[piexif.GPSIFD.GPSLatitude] ?? null,
      };
    };
    const snap = () => ({
      line: fmtDateLine(ts, tz),
      other: fmtDateLine(ts, tz, "hi"),
      own: fmtDateLine(ts, tz, undefined, true),
      name: suggestedName("photo", ts, "image/jpeg"),
      name2: suggestedName("photo", ts, "image/jpeg"),
      video: suggestedName("video", ts, "video/mp4"),
      exif: exifOf(),
    });
    const set = store.useSettingsStore.getState().setSettings;
    const fresh = store.useSettingsStore.getState().settings.hideTime;
    set({ hideTime: false });
    const on = snap();
    set({ hideTime: true });
    const off = snap();
    const nameTs = timestampFromName(off.name);
    set({ hideTime: false });
    return { fresh, on, off, nameTs };
  });

  const timeRe = /\d{1,2}:\d{2}/;
  check("the time is shown by default", r.fresh !== true, `hideTime: ${r.fresh}`);
  check("with it on, the card shows the time", timeRe.test(r.on.line) && /UTC/.test(r.on.line), r.on.line);
  check("with it on, the name carries the time", /_183241_gpscam\.jpg$/.test(r.on.name), r.on.name);
  check("with it on, the EXIF carries the time", r.on.exif.dto === "2026:08:07 18:32:41" && r.on.exif.gpsTime !== null);

  check("off: the card shows the day and date only", r.off.line === "Friday, 07/08/2026", r.off.line);
  check("off: no time in another card language (Hindi)", r.off.other !== r.off.line && !timeRe.test(r.off.other) && !/UTC/.test(r.off.other), r.off.other);
  check("off: the app's own detail screen still shows it", timeRe.test(r.off.own), r.off.own);
  check(
    "off: the file name has the date and no time",
    /^IMG_20260807_[a-z]{5}_gpscam\.jpg$/.test(r.off.name) && /^VID_20260807_[a-z]{5}_gpscam\.mp4$/.test(r.off.video),
    `${r.off.name}, ${r.off.video}`
  );
  check("off: two photos in a day get different names", r.off.name !== r.off.name2);
  check("off: an import doesn't read a time out of the name", r.nameTs === null, String(r.nameTs));
  check(
    "off: no time in the EXIF",
    r.off.exif.dto === null && r.off.exif.gpsTime === null && r.off.exif.gpsDate === null,
    JSON.stringify(r.off.exif)
  );
  check("off: the EXIF location is still written", r.off.exif.lat !== null);
} finally {
  await browser.close();
  await server.close();
}

console.log(failures ? `\n${failures} check(s) failed` : "\nall date-only checks passed");
process.exit(failures ? 1 : 0);
