#!/usr/bin/env node
/**
 * The Delhi pack, through the app's own lookup: the 2022 MCD wards and
 * zones (scripts/add-delhi-wards.mjs), NDMC and Cantonment charges, and
 * GSDL's law-and-order station areas and traffic circles
 * (scripts/add-delhi-police.mjs). The expected answers were taken from
 * GSDL's original, unsimplified polygons, so this also shows the
 * simplification hasn't moved a landmark into the next ward or station.
 *
 *   node scripts/check-delhi.mjs
 */
import { chromium } from "playwright";
import { createServer } from "vite";

const CASES = [
  // [place, lat, lng, body, ward, ward name, zone, L&O station, its meta, traffic circle]
  ["Khirki Extension (field test)", 28.53283, 77.21476, "Municipal Corporation of Delhi", "172", "Chirag Delhi", "South",
    "Malviya Nagar PS", "Hauz Khas Sub-Division · South District · Southern Range", "Hauz Khas Circle"],
  ["India Gate", 28.6129, 77.2295, "New Delhi Municipal Council", "4", "NDMC Charge 4", undefined,
    "Tilak Marg PS", null, "Tilak Marg Circle"],
  ["Connaught Place", 28.6315, 77.2167, "New Delhi Municipal Council", "2", "NDMC Charge 2", undefined,
    "Connaught Place PS", null, "Parliament Street Circle"],
  ["Chandni Chowk", 28.6506, 77.2303, "Municipal Corporation of Delhi", "79", "Ballimaran", "City SP",
    "Hauz Qazi PS", null, "Kamla Market Circle"],
  ["IGI Airport T3", 28.5562, 77.1, "Delhi Cantonment Board", "6", "Delhi Cantt Charge 6", undefined,
    "IGI Airport PS", null, "IGI Airport Circle"],
  ["Parliament House", 28.6172, 77.2082, "New Delhi Municipal Council", null, null, undefined,
    "Parliament Street PS", null, "Parliament House Circle"],
  ["Rohini Sector 7", 28.7146, 77.1155, "Municipal Corporation of Delhi", "22", "Rohini-B", "Rohini",
    "North Rohini PS", null, "Rohini Circle"],
  ["Laxmi Nagar", 28.6304, 77.2773, "Municipal Corporation of Delhi", "201", "Lalita Park", "Shahdara South",
    "Laxmi Nagar PS", null, "Madhu Vihar Circle"],
];

const server = await createServer({ server: { port: 4603, host: "127.0.0.1" }, logLevel: "error" });
await server.listen();
const browser = await chromium.launch();
let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

try {
  const page = await browser.newPage();
  await page.goto("http://127.0.0.1:4603/", { waitUntil: "load" });
  const got = await page.evaluate(async (cases) => {
    const { lookup } = await import("/src/lib/geo/lookup.ts");
    const pack = await (await fetch("/data/packs/delhi.json")).json();
    return {
      attribution: pack.attribution,
      maxMcdWard: Math.max(...pack.layers.ulb.features
        .filter((f) => f.properties.corp === "Municipal Corporation of Delhi")
        .map((f) => Number(f.properties.ward))),
      rows: cases.map(([, lat, lng]) => {
        const j = lookup(pack, lat, lng).jurisdiction;
        return {
          lo: j.loStation, loMeta: j.loMeta, traffic: j.trafficStation,
          corp: j.corporation, ward: j.ward, wardName: j.wardName, zone: j.zone,
        };
      }),
    };
  }, CASES);

  CASES.forEach(([place, , , corp, ward, wardName, zone, lo, meta, circle], i) => {
    const r = got.rows[i];
    check(`${place}: ${corp}`, r.corp === corp, `got ${r.corp}`);
    if (ward !== null) {
      check(`${place}: ward ${ward} (${wardName})`, r.ward === ward && r.wardName === wardName, `got ${r.ward} (${r.wardName})`);
      check(`${place}: zone ${zone ?? "none"}`, r.zone === zone, `got ${r.zone}`);
    }
    check(`${place}: L&O ${lo}`, r.lo === lo, `got ${r.lo}`);
    if (meta) check(`${place}: L&O hierarchy`, r.loMeta === meta, `got ${r.loMeta}`);
    check(`${place}: traffic ${circle}`, r.traffic === circle, `got ${r.traffic}`);
  });
  check("GSDL credited for wards and police", /MCD wards \(2022\)[^;]*GSDL/.test(got.attribution) && /police boundaries: Geospatial Delhi Limited/.test(got.attribution));
  check("no 2017 ward left (MCD wards run 1-250)", got.maxMcdWard === 250, `max ${got.maxMcdWard}`);
  check("no MapmyIndia data", !/mapmyindia|mappls/i.test(JSON.stringify(got)));
} finally {
  await browser.close();
  await server.close();
}

console.log(failures ? `\n${failures} check(s) failed` : "\nall Delhi checks passed");
process.exit(failures ? 1 : 0);
