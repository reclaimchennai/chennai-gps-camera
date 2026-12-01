#!/usr/bin/env node
/**
 * A photo taken before the GPS has a fix gets its place from the first
 * good fix after it — and only from one that cannot be far from where it
 * was taken (src/lib/lateFix.ts).
 *
 *  - No fix at the shutter, standing still, a fix 3 s later: the photo
 *    gets that place, its ward and its address, and says the fix came
 *    3 s after it.
 *  - No fix at the shutter, then a fix from a moving vehicle: never
 *    placed by it; after the wait the card says "no fix".
 *  - A cell-tower fix (±900 m) at the shutter, a real fix 2 s later: the
 *    photo takes the real one.
 *  - The rule itself, on numbers.
 *
 * Geolocation is driven by hand and the geocoder answers from a stub
 * that names the latitude, as in check-fresh-place.mjs.
 *
 *   node scripts/check-late-fix.mjs
 */
import { chromium } from "playwright";
import { createServer } from "vite";

// T. Nagar, inside the Chennai pack
const A = { lat: 13.0405, lng: 80.2337 };

const server = await createServer({ server: { port: 4534, host: "127.0.0.1" }, logLevel: "error" });
await server.listen();
const base = "http://127.0.0.1:4534";
let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const browser = await chromium.launch({
  args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
});
const context = await browser.newContext({
  viewport: { width: 412, height: 915 },
  permissions: ["camera"],
  deviceScaleFactor: 2,
});
await context.route("https://nominatim.openstreetmap.org/**", (route) => {
  const lat = Number(new URL(route.request().url()).searchParams.get("lat")).toFixed(4);
  return route.fulfill({
    contentType: "application/json",
    body: JSON.stringify({
      display_name: `Street at ${lat}, Chennai, Tamil Nadu, India`,
      address: { road: `Street at ${lat}`, city: "Chennai", state: "Tamil Nadu" },
    }),
  });
});
await context.addInitScript(() => {
  const watchers = new Map();
  let next = 1;
  const position = (p) => ({
    coords: {
      latitude: p.lat, longitude: p.lng, accuracy: p.acc ?? 6, altitude: null,
      altitudeAccuracy: null, heading: null, speed: p.speed ?? 0,
    },
    timestamp: p.t ?? Date.now(),
  });
  window.__geo = {
    watching: () => watchers.size,
    send(p) {
      for (const cb of watchers.values()) cb(position(p));
    },
  };
  Object.defineProperty(navigator, "geolocation", {
    value: {
      watchPosition(ok) {
        const id = next++;
        watchers.set(id, ok);
        return id;
      },
      clearWatch(id) {
        watchers.delete(id);
      },
      getCurrentPosition() {},
    },
  });
});
const page = await context.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));

/** Shoot as the shutter does, with whatever fix the app holds (or none). */
const shoot = () =>
  page.evaluate(async () => {
    const { grabFrame, processCapture } = await import("/src/lib/capture.ts");
    const { job } = await grabFrame();
    const { record } = await processCapture(job);
    const { getBlob } = await import("/src/lib/db.ts");
    return {
      id: record.id,
      at: record.data.timestamp,
      fix: record.data.fix,
      awaiting: record.awaitingFix ?? false,
      backfill: record.backfill,
      raw: Boolean(await getBlob(record.id, "raw")),
    };
  });
const forget = () =>
  page.evaluate(async () => {
    const { useLiveStore } = await import("/src/store.ts");
    useLiveStore.setState({ fix: null, address: null, addressFor: null, lookupResult: null, lookupFor: null });
  });
const recordOf = (id) =>
  page.evaluate(async (id) => {
    const { getMedia, getBlob } = await import("/src/lib/db.ts");
    const r = await getMedia(id);
    return r && { ...r, rawLeft: Boolean(await getBlob(id, "raw")) };
  }, id);
/** Wait until the record satisfies `ok`, or `ms` pass. */
const until = async (id, ok, ms) => {
  const t = Date.now();
  let r = await recordOf(id);
  while (!ok(r) && Date.now() - t < ms) {
    await page.waitForTimeout(400);
    r = await recordOf(id);
  }
  return r;
};

try {
  await page.goto(base, { waitUntil: "load" });
  await page.waitForFunction(() => window.__geo?.watching() > 0, null, { timeout: 20000 });
  const coach = page.locator("text=Got it").first();
  if (await coach.isVisible().catch(() => false)) await coach.click();
  await page.waitForFunction(
    () => {
      const v = document.querySelector(".cam-video-box video");
      return v && v.videoWidth > 0 && !v.paused;
    },
    null,
    { timeout: 20000 }
  );

  // ---- 0. the rule ------------------------------------------------------
  const rule = await page.evaluate(async () => {
    const { placementFor } = await import("/src/lib/lateFix.ts");
    const at = 1_000_000;
    const f = (dtS, acc, speed) => ({ lat: 13, lng: 80, accuracy: acc, speed, timestamp: at + dtS * 1000 });
    const p = (fixes, own = Infinity) => placementFor(at, own, fixes);
    return {
      standing: p([f(3, 6, 0)]),
      minute: p([f(70, 5, 0)]),
      walkingLong: p([f(50, 30, 1)]),
      driving: p([f(10, 6, 12)]),
      best: p([f(2, 60, 0), f(6, 5, 0)]),
      worseThanOwn: p([f(5, 40, 0)], 30),
    };
  });
  check("standing still, a 6 m fix 3 s later places the photo", rule.standing?.afterS === 3 && Math.round(rule.standing.within) === 11, JSON.stringify(rule.standing));
  check("a fix more than a minute later never does", rule.minute === null);
  check("a loose fix long after does not (30 m + 50 s of walking > 100 m)", rule.walkingLong === null);
  check("a fix from a vehicle 10 s on does not (12 m/s × 10 s)", rule.driving === null);
  check("of two, the one that places it closer wins", rule.best?.afterS === 6, JSON.stringify(rule.best));
  check("a fix no better than the photo's own is not taken", rule.worseThanOwn === null);

  // ---- 1. no fix, standing still, a fix a moment later ----------------
  await forget();
  const s1 = await shoot();
  check("a photo with no fix is saved at once, waiting for one", s1.fix === null && s1.awaiting && s1.backfill === "pending" && s1.raw, JSON.stringify(s1));
  await page.waitForTimeout(3000);
  await page.evaluate((p) => window.__geo.send(p), A);
  let r1 = await until(s1.id, (r) => !r.awaitingFix, 12000);
  check("it takes the first good fix after it", Math.abs((r1.data.fix?.lat ?? 0) - A.lat) < 1e-6, JSON.stringify(r1.data.fix));
  check("its accuracy counts the seconds it may have moved", r1.data.fix?.accuracy === Math.round(6 + ((r1.data.fix?.timestamp - s1.at) / 1000) * 1.5), String(r1.data.fix?.accuracy));
  const late = Math.round((r1.data.fix?.timestamp - s1.at) / 1000);
  check("and says how much later the fix came", r1.data.fixAfterS === late && late >= 3, `${r1.data.fixAfterS} s (fix ${late} s after)`);
  check("its ward is worked out for that place", r1.data.jurisdiction?.scope === "in", JSON.stringify(r1.data.jurisdiction)?.slice(0, 120));
  r1 = await until(s1.id, (r) => r.backfill === "done", 15000);
  check("then its address", /13\.0405/.test(r1.data.address ?? ""), r1.data.address);
  check("and the raw frame is let go", r1.backfill === "done" && !r1.rawLeft, `${r1.backfill}, raw ${r1.rawLeft}`);

  // ---- 2. a fix from a moving vehicle does not place it --------------
  await forget();
  const s2 = await shoot();
  await page.waitForTimeout(8000);
  await page.evaluate((p) => window.__geo.send({ ...p, speed: 14 }), A);
  await page.waitForTimeout(5000);
  let r2 = await recordOf(s2.id);
  check("a fix 8 s later at 50 km/h is not taken for the photo's place", r2.awaitingFix && r2.data.fix === null, JSON.stringify(r2.data.fix));
  await forget(); // and nothing better comes
  r2 = await until(s2.id, (r) => !r.awaitingFix, 60000);
  check("after a minute with nothing better, the card says no fix", !r2.awaitingFix && r2.data.fix === null && r2.data.noFix === true, JSON.stringify({ a: r2.awaitingFix, n: r2.data.noFix }));
  check("and nothing is left waiting", r2.backfill === "not-needed" && !r2.rawLeft, `${r2.backfill}, raw ${r2.rawLeft}`);

  // ---- 3. a cell-tower fix gives way to a real one --------------------
  await forget();
  await page.evaluate((p) => window.__geo.send({ ...p, lat: p.lat + 0.004, acc: 900, speed: null }), A);
  await page.waitForTimeout(300);
  const s3 = await shoot();
  check("a photo on a ±900 m fix waits for a better one", s3.awaiting && s3.fix?.accuracy === 900, JSON.stringify(s3.fix));
  await page.waitForTimeout(2000);
  await page.evaluate((p) => window.__geo.send(p), A);
  const r3 = await until(s3.id, (r) => !r.awaitingFix, 12000);
  check("and takes the real fix 2 s later", Math.abs((r3.data.fix?.lat ?? 0) - A.lat) < 1e-6 && r3.data.fix.accuracy < 20, JSON.stringify(r3.data.fix));

  // ---- 4. with a fix, nothing changes ----------------------------------
  const s4 = await shoot();
  check("a photo taken with a good fix does not wait", !s4.awaiting && Math.abs(s4.fix.lat - A.lat) < 1e-6, JSON.stringify({ a: s4.awaiting }));
  const r4 = await recordOf(s4.id);
  check("and says nothing about a later fix", r4.data.fixAfterS == null && !r4.data.noFix);

  check("no page errors", errors.length === 0, errors.join(" | "));
} finally {
  await browser.close();
  await server.close();
}
console.log(failures ? `\n${failures} failed` : "\na photo taken before the GPS locks is placed by the first fix that can place it");
process.exit(failures ? 1 : 0);
