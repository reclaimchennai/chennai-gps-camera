#!/usr/bin/env node
/**
 * Uttar Pradesh, through the app's own pack choice and lookup
 * (scripts/add-up-pack.mjs). Expected wards were read off the Swachh
 * Bharat ward map's original, unsimplified polygons, so this also shows
 * simplification has not moved a landmark into the next ward; zones are
 * the Nagar Nigams' own lists (scripts/sources/up-zones.json).
 *
 * Also: the Ghaziabad and Noida points inside Delhi's pack box resolve
 * (the Delhi pack carries them), the cities whose map is an older
 * delimitation print no ward number, and the board is Delhi's green one
 * with the body's Hindi name.
 *
 *   node scripts/check-up.mjs
 */
import { chromium } from "playwright";
import { createServer } from "vite";

const KANPUR = "Kanpur Nagar Nigam";
const CASES = [
  // [place, lat, lng, pack, body, ward, ward name, zone]
  ["Kanpur Central station", 26.4537, 80.351, "uttarpradesh", KANPUR, "105", "Baboo Purwa", "3"],
  ["Kanpur Mall Road", 26.467, 80.346, "uttarpradesh", KANPUR, "103", "Parade", "1"],
  ["Kanpur Kidwai Nagar", 26.428, 80.322, "uttarpradesh", KANPUR, "92", "Kidwai Nagar South", "3"],
  ["Prayagraj Civil Lines", 25.452, 81.834, "uttarpradesh", "Prayagraj Nagar Nigam", "26", "Civil Lines 1", "3 Katra"],
  ["Bareilly Junction", 28.358, 79.42, "uttarpradesh", "Bareilly Nagar Nigam", "64", "Siklapur", "2"],
  ["Ghaziabad Raj Nagar", 28.685, 77.445, "uttarpradesh", "Ghaziabad Nagar Nigam", "84", "Raj Nagar", "Kavi Nagar"],
  ["Ghaziabad Kaushambi (inside Delhi's box)", 28.644, 77.324, "delhi", "Ghaziabad Nagar Nigam", "72", "Kaushambi", "Vasundhara"],
  ["Noida Sector 18 (inside Delhi's box)", 28.57, 77.326, "delhi", "Noida Authority", undefined, undefined, undefined],
  ["Jhansi Fort", 25.458, 78.575, "uttarpradesh", "Jhansi Nagar Nigam", "58", "Gunsaipura", undefined],
  ["Agra, Taj Mahal", 27.1751, 78.0421, "uttarpradesh", "Agra Nagar Nigam", "45", "Katra Fulel", undefined],
  // older delimitation on the map: the body, never a ward number
  ["Lucknow Hazratganj", 26.85, 80.946, "uttarpradesh", "Lucknow Nagar Nigam", undefined, undefined, undefined],
  ["Ayodhya Ram Mandir", 26.7956, 82.1943, "uttarpradesh", "Ayodhya Nagar Nigam", undefined, undefined, undefined],
  // and Delhi itself is still Delhi
  ["Connaught Place", 28.6315, 77.2167, "delhi", "New Delhi Municipal Council", "2", "NDMC Charge 2", undefined],
];

const server = await createServer({ server: { port: 4607, host: "127.0.0.1" }, logLevel: "error" });
await server.listen();
const browser = await chromium.launch();
let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

try {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto("http://127.0.0.1:4607/", { waitUntil: "load" });
  const got = await page.evaluate(async (cases) => {
    const { loadGeodataFor } = await import("/src/lib/geo/geodata.ts");
    const { lookup } = await import("/src/lib/geo/lookup.ts");
    const { signStyle } = await import("/src/lib/watermark/chennaiSign.ts");
    const { renderLang } = await import("/src/lib/i18n/languages.ts");
    const { fmtZone } = await import("/src/lib/geo/format.ts");
    const rows = [];
    for (const [, lat, lng] of cases) {
      const pack = await loadGeodataFor(lat, lng);
      const j = lookup(pack, lat, lng).jurisdiction;
      rows.push({ pack: pack?.id, corp: j.corporation, ward: j.ward, wardName: j.wardName, zone: j.zone });
    }
    const up = await (await fetch("/data/packs/uttarpradesh.json")).json();
    const corp = (name) => up.layers.ulb.features.filter((f) => f.properties.corp === name);
    const sign = (corporation) =>
      signStyle({ jurisdiction: { scope: "in", corporation }, timestamp: 0 });
    return {
      rows,
      kanpurZoned: corp("Kanpur Nagar Nigam").filter((f) => f.properties.zone).length,
      staleNumbered: ["Lucknow", "Varanasi", "Aligarh", "Ayodhya"].map(
        (c) => corp(`${c} Nagar Nigam`).filter((f) => f.properties.ward).length
      ),
      bodies: new Set(up.layers.ulb.features.map((f) => f.properties.corp)).size,
      grid: Boolean(up.grids?.ulb),
      attribution: up.attribution,
      kanpurSign: sign("Kanpur Nagar Nigam"),
      townSign: sign("Etmadpur Nagar Panchayat"),
      delhiSign: sign("Municipal Corporation of Delhi"),
      chennaiSign: sign("Greater Chennai Corporation"),
      lang: renderLang("hi", "uttarpradesh"),
      zoneText: [fmtZone("3"), fmtZone("3 Katra"), fmtZone("Kavi Nagar")],
    };
  }, CASES);

  CASES.forEach(([place, , , pack, corp, ward, wardName, zone], i) => {
    const r = got.rows[i];
    check(`${place}: ${pack} pack, ${corp}`, r.pack === pack && r.corp === corp, `got ${r.pack}, ${r.corp}`);
    check(
      `${place}: ${ward ? `ward ${ward} (${wardName})` : "no ward number"}, zone ${zone ?? "none"}`,
      r.ward === ward && r.wardName === wardName && r.zone === zone,
      `got ${r.ward} (${r.wardName}), zone ${r.zone}`
    );
  });
  check("every Kanpur ward has its zone", got.kanpurZoned === 110, `${got.kanpurZoned}`);
  check("no ward numbers from an older delimitation", got.staleNumbered.every((n) => n === 0), JSON.stringify(got.staleNumbered));
  check("all of UP's mapped bodies are in (600+)", got.bodies > 600, `${got.bodies}`);
  check("statewide pack has its grid index", got.grid);
  check("Swachh Bharat map and LGD credited", /Swachh Bharat Mission/.test(got.attribution) && /LGD/.test(got.attribution));
  const k = got.kanpurSign;
  check(
    "Kanpur's board: Delhi's green plate, Hindi left, English right, no crest",
    k.plate === got.delhiSign.plate && k.left?.map((l) => l.text).join(" ") === "कानपुर नगर निगम" &&
      k.right?.map((l) => l.text).join(" ") === "Kanpur Nagar Nigam" && !k.centreLogo,
    JSON.stringify(k)
  );
  check(
    "a town with no vouched Hindi name: green plate, English alone",
    got.townSign.plate === got.delhiSign.plate && !got.townSign.left && !got.townSign.tamil,
    JSON.stringify(got.townSign)
  );
  check("Chennai's board unchanged (blue)", got.chennaiSign.plate !== got.delhiSign.plate);
  check("a Hindi card stays Hindi in UP", got.lang === "hi", got.lang);
  check(
    "zones read naturally",
    JSON.stringify(got.zoneText) === JSON.stringify(["Zone 3", "Zone 3 (Katra)", "Zone Kavi Nagar"]),
    JSON.stringify(got.zoneText)
  );
  check("no page errors", errors.length === 0, errors.slice(0, 2).join(" | "));
} finally {
  await browser.close();
  await server.close();
}

console.log(failures ? `\n${failures} check(s) failed` : "\nall UP checks passed");
process.exit(failures ? 1 : 0);
