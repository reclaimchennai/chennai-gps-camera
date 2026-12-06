#!/usr/bin/env node
/**
 * Delhi's police layers, through the app's own lookup.
 *
 * The Delhi pack carries GSDL's law-and-order station areas and traffic
 * circles (scripts/add-delhi-police.mjs). The expected answers here were
 * taken from GSDL's original, unsimplified polygons, so this also shows
 * the simplification hasn't moved a landmark into the next station.
 *
 *   node scripts/check-delhi-police.mjs
 */
import { chromium } from "playwright";
import { createServer } from "vite";

const CASES = [
  // [place, lat, lng, L&O station, its meta, traffic circle]
  ["Khirki Extension (field test)", 28.53283, 77.21476, "Malviya Nagar PS", "Hauz Khas Sub-Division · South District · Southern Range", "Hauz Khas Circle"],
  ["India Gate", 28.6129, 77.2295, "Tilak Marg PS", null, "Tilak Marg Circle"],
  ["Connaught Place", 28.6315, 77.2167, "Connaught Place PS", null, "Parliament Street Circle"],
  ["Chandni Chowk", 28.6506, 77.2303, "Hauz Qazi PS", null, "Kamla Market Circle"],
  ["IGI Airport T3", 28.5562, 77.1, "IGI Airport PS", null, "IGI Airport Circle"],
  ["Parliament House", 28.6172, 77.2082, "Parliament Street PS", null, "Parliament House Circle"],
  ["Rohini Sector 7", 28.7146, 77.1155, "North Rohini PS", null, "Rohini Circle"],
  ["Laxmi Nagar", 28.6304, 77.2773, "Laxmi Nagar PS", null, "Madhu Vihar Circle"],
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
      rows: cases.map(([, lat, lng]) => {
        const j = lookup(pack, lat, lng).jurisdiction;
        return { lo: j.loStation, loMeta: j.loMeta, traffic: j.trafficStation, ward: j.ward, corp: j.corporation };
      }),
    };
  }, CASES);

  CASES.forEach(([place, , , lo, meta, circle], i) => {
    const r = got.rows[i];
    check(`${place}: L&O ${lo}`, r.lo === lo, `got ${r.lo}`);
    if (meta) check(`${place}: L&O hierarchy`, r.loMeta === meta, `got ${r.loMeta}`);
    check(`${place}: traffic ${circle}`, r.traffic === circle, `got ${r.traffic}`);
    check(`${place}: ward still found`, Boolean(r.ward && r.corp), `${r.corp} ${r.ward}`);
  });
  check("GSDL credited", /Geospatial Delhi Limited/.test(got.attribution));
  check("no MapmyIndia data", !/mapmyindia|mappls/i.test(JSON.stringify(got)));
} finally {
  await browser.close();
  await server.close();
}

console.log(failures ? `\n${failures} check(s) failed` : "\nall Delhi police checks passed");
process.exit(failures ? 1 : 0);
