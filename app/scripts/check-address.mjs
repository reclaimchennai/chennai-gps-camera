#!/usr/bin/env node
/**
 * The card prints the geocoder's address as the geocoder gave it.
 *
 * On the phone that is Android's own geocoder — Google's address for the
 * spot — the source every other GPS camera app prints. v1.44–v1.50 put
 * corrections on top of it (renaming areas from our place data, a vote
 * between streets, an OpenStreetMap tie-break); each fixed one place and
 * broke another, and the user asked for it to simply match:
 *
 *   - Chandigarh, Sector 11: Google answered "128, Sector 11-A" and the
 *     vote replaced it with "178, Vidya Path", a house on a nearby road;
 *   - Velachery: our place data stamped "Adambakkam" on every street;
 *
 * So: the first answer, verbatim, with only ", India" and a leading Plus
 * Code removed; the title from Android's own area and city fields. Ward,
 * zone and police come from our boundary maps and are not checked here.
 *
 * One exception (v1.52): where the point is on a road OpenStreetMap maps,
 * and Google's nearest building is on another street, the card names the
 * road the photo was taken on (geo/streetLine.ts). Four Perambur photos on
 * one road printed two different cross streets before it.
 *
 *   node scripts/check-address.mjs
 */
import { readFileSync } from "node:fs";
import { chromium } from "playwright";
import { createServer } from "vite";

const server = await createServer({
  server: { port: 4621, host: "127.0.0.1" },
  logLevel: "error",
});
await server.listen();
const browser = await chromium.launch();
const page = await browser.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

try {
  await page.goto("http://127.0.0.1:4621", { waitUntil: "load" });

  // Android's answers, recorded from the phone geocoder (a stand-in bridge
  // replays them): the first answer is what the card must print.
  const r = await page.evaluate(async () => {
    const answers = {
      // Chandigarh: a house numbered within its sector, no street
      "30.7616": {
        addressLine: "128, Sector 11-A, Sector 11, Chandigarh, 160011, India",
        subLocality: "Sector 11", locality: "Chandigarh", adminArea: "Chandigarh",
      },
      // Brindavan Nagar Main Road / Mohanapuri 4th Street corner, Adambakkam
      "12.9858": {
        addressLine: "46, Brindavan Nagar Main Rd, Okkiayam, Brindavan Nagar, Adambakkam, Chennai, Tamil Nadu 600088, India",
        subLocality: "Adambakkam", locality: "Chennai", adminArea: "Tamil Nadu",
      },
      // a spot Google names only by its Plus Code
      "13.0611": {
        addressLine: "26RM+6F4, Nungambakkam, Chennai, Tamil Nadu 600034, India",
        subLocality: "Nungambakkam", locality: "Chennai", adminArea: "Tamil Nadu",
      },
      // Velachery: the card must not gain "Adambakkam"
      "12.9818": {
        addressLine: "50, Velachery Main Rd, Velachery, Chennai, Tamil Nadu 600042, India",
        subLocality: "Velachery", locality: "Chennai", adminArea: "Tamil Nadu",
        altSubLocalities: ["Adambakkam"],
      },
    };
    let asked = 0;
    window.Capacitor = {
      Plugins: {
        NativeBridge: {
          reverseGeocode: async ({ lat }) => {
            asked++;
            const a = answers[lat.toFixed(4)];
            return a ? { ok: true, ...a } : { ok: false };
          },
        },
      },
    };
    let fetched = 0;
    const realFetch = window.fetch.bind(window);
    window.fetch = async (url, init) => {
      if (/nominatim|mappls|googleapis/.test(String(url))) fetched++;
      return realFetch(url, init);
    };
    const { useSettingsStore } = await import("/src/store.ts");
    useSettingsStore.getState().setSettings({ geocoder: "auto" });
    const { clearAddressCache } = await import("/src/lib/geocache.ts");
    await clearAddressCache();
    const { reverseGeocode } = await import("/src/lib/geocode.ts");
    const out = {};
    for (const [k, lat, lng] of [
      ["chandigarh", 30.761618, 76.784141],
      ["corner", 12.985842, 80.205096],
      ["plus", 13.061105, 80.233612],
      ["velachery", 12.981793, 80.221435],
    ]) {
      out[k] = await reverseGeocode(lat, lng);
    }
    const askedBefore = asked;
    out.cached = await reverseGeocode(30.761618, 76.784141);
    out.cacheHit = asked === askedBefore;
    out.fetched = fetched;
    delete window.Capacitor;
    return out;
  });

  check(
    "Chandigarh: the house numbered in its sector, exactly as Google gave it",
    r.chandigarh?.address === "128, Sector 11-A, Sector 11, Chandigarh - 160011" &&
      r.chandigarh?.locality === "Sector 11, Chandigarh",
    `${r.chandigarh?.locality} / ${r.chandigarh?.address}`
  );
  check(
    "Adambakkam: Google's first answer, unchanged",
    r.corner?.address ===
      "46, Brindavan Nagar Main Rd, Okkiayam, Brindavan Nagar, Adambakkam, Chennai, Tamil Nadu - 600088",
    r.corner?.address
  );
  check(
    "a leading Plus Code is dropped; the rest stands",
    r.plus?.address === "Nungambakkam, Chennai, Tamil Nadu - 600034",
    r.plus?.address
  );
  check(
    "Velachery stays Velachery — nothing is added from our own place data",
    !/Adambakkam/.test(`${r.velachery?.address} ${r.velachery?.locality}`) &&
      r.velachery?.locality === "Velachery, Chennai",
    `${r.velachery?.locality} / ${r.velachery?.address}`
  );
  check(
    "the phone's answer is the only one asked for — no other service is consulted",
    r.fetched === 0,
    `${r.fetched} web geocoder requests`
  );
  check(
    "a second look at the same spot comes from the cache, unchanged",
    r.cacheHit && r.cached?.address === r.chandigarh?.address,
    `${r.cached?.address} (cache hit: ${r.cacheHit})`
  );

  // On a mapped road, the card names that road (geo/streetLine.ts).
  // Perambur, 28 Nov: Google's first answers as the cards printed them,
  // with the street Android files each under. OpenStreetMap puts all four
  // Chidambaram/SRP points on Sundara Perumal Koil Street, 0-2 m away, and
  // the 2-143 point 5 m from Madhavaram High Road.
  const roads = await page.evaluate(async () => {
    const L = ", Perambur, Chennai, Tamil Nadu 600082, India";
    const at = (line, thoroughfare, lat, lng) => ({ line, thoroughfare, lat, lng });
    const spots = {
      // Google's nearest building is on the cross street
      chidambaram: [13.11351, 80.231578, [
        at("81/4, Chidambaram St, Amritha Colony, Chakrapani Garden" + L, "Chidambaram Street", 13.11352, 80.23166),
      ]],
      chidambaram2: [13.11397, 80.231537, [
        at("67/28, Chidambaram St, Amritha Colony, Chakrapani Garden" + L, "Chidambaram Street", 13.11398, 80.23162),
      ]],
      // Google's own abbreviation of the road: still one road name for all
      srp: [13.113673, 80.23157, [
        at("No.31, 2, SRP Koil St N, Chakrapani Garden" + L, "SRP Koil Street North", 13.11368, 80.23163),
      ]],
      // no street at all
      madhavaram: [13.110432, 80.243609, [
        at("2-143, Perambur, Chennai, Tamil Nadu 600011, India", undefined, 13.11045, 80.24369),
      ]],
      // Vyasarpadi, 3 Dec (Nothing Phone 3): 12 m from BB Road's centreline,
      // a tertiary road, and Google's nearest building on a road 1 km off
      bbRoad: [13.109189, 80.252425, [
        at("140, Perambur Paper Mills Rd, Chinnaiyan Colony, Vyasarpadi, Chennai, Tamil Nadu 600011, India", "Perambur Paper Mills Road"),
      ]],
      // Perambur, 3 Dec: the photographer was on School Road, which
      // OpenStreetMap has without a name; the nearest named road is 53 m
      // off, so Google's answer stands
      schoolRoad: [13.111441, 80.245277, [
        at("13/26, Raja Badar St, Chinnaiyan Colony, Perambur, Chennai, Tamil Nadu 600011, India", "Raja Badar Street"),
      ]],
      // Adambakkam (recorded from the phone geocoder): a corner plot on
      // 4th Street first, the main road's buildings behind it, at the
      // junction of the two
      brindavan: [12.985842, 80.205096, [
        at("Plot No-63, 4th St, Okkiayam, Thouraipakkam, New Colony, Adambakkam, Chennai, Tamil Nadu 600088, India", "4th Street", 12.9857723, 80.2052094),
        at("46, Brindavan Nagar Main Rd, Okkiayam, Brindavan Nagar, Adambakkam, Chennai, Tamil Nadu 600088, India", "Brindavan Nagar Main Road", 12.9858278, 80.2049866),
      ]],
      // Google already on the road: untouched
      velachery: [12.981793, 80.221435, [
        at("50, Velachery Main Rd, Velachery, Chennai, Tamil Nadu 600042, India", undefined, 12.98181, 80.22145),
      ]],
      // Chandigarh has no street pack: Google's answer as given
      chandigarh: [30.761618, 76.784141, [
        at("128, Sector 11-A, Sector 11, Chandigarh, 160011, India", undefined, 30.76163, 76.78415),
      ]],
    };
    const byLat = {};
    for (const [k, [lat, lng, results]] of Object.entries(spots)) byLat[lat.toFixed(4)] = { k, results };
    window.Capacitor = {
      Plugins: {
        NativeBridge: {
          reverseGeocode: async ({ lat }) => {
            const s = byLat[lat.toFixed(4)];
            return s ? { ok: true, addressLine: s.results[0].line, results: s.results } : { ok: false };
          },
        },
      },
    };
    const { useSettingsStore } = await import("/src/store.ts");
    useSettingsStore.getState().setSettings({ geocoder: "auto" });
    const { clearAddressCache } = await import("/src/lib/geocache.ts");
    await clearAddressCache();
    const { reverseGeocode, lastGeocodeDiagnostic } = await import("/src/lib/geocode.ts");
    const out = {};
    for (const [k, [lat, lng]] of Object.entries(spots)) {
      out[k] = (await reverseGeocode(lat, lng))?.address;
      out[`${k}Why`] = lastGeocodeDiagnostic()?.refinements?.join("; ");
    }
    delete window.Capacitor;
    return out;
  });
  const SPKS = "Sundara Perumal Koil Street";
  check(
    "Perambur: on Sundara Perumal Koil Street, not the corner building's Chidambaram St",
    roads.chidambaram === `${SPKS}, Amritha Colony, Chakrapani Garden, Perambur, Chennai, Tamil Nadu - 600082` &&
      roads.chidambaram2 === roads.chidambaram,
    `${roads.chidambaram} | ${roads.chidambaram2}`
  );
  check(
    "Perambur: Google's \"SRP Koil St N\" point names the same road as its neighbours",
    roads.srp === `${SPKS}, Chakrapani Garden, Perambur, Chennai, Tamil Nadu - 600082`,
    roads.srp
  );
  check(
    "Madhavaram High Road named where Google gave no street (\"2-143, Perambur\")",
    roads.madhavaram === "Madhavaram High Road, Perambur, Chennai, Tamil Nadu - 600011",
    `${roads.madhavaram} — ${roads.madhavaramWhy}`
  );
  check(
    "a main road counts as under the photo further from its centreline (BB Road, 12 m, tertiary)",
    roads.bbRoad === "BB Road, Chinnaiyan Colony, Vyasarpadi, Chennai, Tamil Nadu - 600011",
    `${roads.bbRoad} — ${roads.bbRoadWhy}`
  );
  check(
    "away from any named road Google's answer stands (School Road, unnamed in OpenStreetMap)",
    roads.schoolRoad === "13/26, Raja Badar St, Chinnaiyan Colony, Perambur, Chennai, Tamil Nadu - 600011" && !roads.schoolRoadWhy,
    `${roads.schoolRoad} ${roads.schoolRoadWhy ?? ""}`
  );
  // 7.2 m from the main road and 7.4 m from 4th Street: a junction, where
  // the road lines cannot say which one the photo is of
  check(
    "at a junction Google's answer stands, on either road (Adambakkam)",
    roads.brindavan === "Plot No-63, 4th St, Okkiayam, Thouraipakkam, New Colony, Adambakkam, Chennai, Tamil Nadu - 600088",
    `${roads.brindavan}`
  );
  check(
    "an answer already on the road is left exactly as Google gave it",
    roads.velachery === "50, Velachery Main Rd, Velachery, Chennai, Tamil Nadu - 600042" && !roads.velacheryWhy,
    `${roads.velachery} ${roads.velacheryWhy ?? ""}`
  );
  check(
    "a city without a street pack keeps Google's answer (Chandigarh)",
    roads.chandigarh === "128, Sector 11-A, Sector 11, Chandigarh - 160011",
    roads.chandigarh
  );

  // Google's own answers, recorded on the emulator (4 Dec) at points
  // from a survey of 480 across Chennai: which of them the card prints
  // (geo/streetLine.ts), and the road's name where none is on it.
  const cases = JSON.parse(readFileSync(new URL("./address-cases.json", import.meta.url), "utf8"));
  const got = await page.evaluate(async (cases) => {
    const at = (lat, lng) => `${lat.toFixed(5)},${lng.toFixed(5)}`;
    const byAt = new Map(cases.map((c) => [at(c.lat, c.lng), c]));
    window.Capacitor = {
      Plugins: {
        NativeBridge: {
          reverseGeocode: async ({ lat, lng }) => {
            const c = byAt.get(at(lat, lng));
            return c ? { ok: true, addressLine: c.addressLine, results: c.results } : { ok: false };
          },
        },
      },
    };
    const { useSettingsStore } = await import("/src/store.ts");
    useSettingsStore.getState().setSettings({ geocoder: "auto" });
    const { clearAddressCache } = await import("/src/lib/geocache.ts");
    await clearAddressCache();
    const { reverseGeocode } = await import("/src/lib/geocode.ts");
    const out = [];
    for (const c of cases) out.push((await reverseGeocode(c.lat, c.lng))?.address);
    delete window.Capacitor;
    return out;
  }, cases);
  cases.forEach((c, k) => check(c.why, got[k] === c.expect, got[k]));

  // The browser build: OpenStreetMap's answer, formatted only (its zone
  // and ward tokens, and the country, are not part of an address).
  const web = await page.evaluate(async () => {
    const real = {
      display_name:
        "Major Mukund Varadharajan Salai, Ward 190, Zone 14 Perungudi, Chennai, Sholinganallur, Chennai District, Tamil Nadu, 600100, India",
      address: {
        road: "Major Mukund Varadharajan Salai",
        neighbourhood: "Ward 190",
        suburb: "Zone 14 Perungudi",
        city: "Chennai",
        county: "Sholinganallur",
        state: "Tamil Nadu",
        postcode: "600100",
        country: "India",
      },
    };
    const realFetch = window.fetch.bind(window);
    window.fetch = async (url, init) =>
      String(url).includes("nominatim")
        ? new Response(JSON.stringify(real), { headers: { "Content-Type": "application/json" } })
        : realFetch(url, init);
    const { useSettingsStore } = await import("/src/store.ts");
    useSettingsStore.getState().setSettings({ geocoder: "nominatim" });
    const { clearAddressCache } = await import("/src/lib/geocache.ts");
    await clearAddressCache();
    const { reverseGeocode } = await import("/src/lib/geocode.ts");
    return reverseGeocode(12.929253, 80.202487);
  });
  check(
    "browser build: OpenStreetMap's answer, formatted only (ward token, zone prefix and country removed)",
    web?.address ===
      "Major Mukund Varadharajan Salai, Perungudi, Chennai, Sholinganallur, Chennai District, Tamil Nadu - 600100" &&
      web?.locality === "Perungudi, Chennai",
    `${web?.locality} / ${web?.address}`
  );
} finally {
  await browser.close();
  await server.close();
}

if (errors.length) {
  console.log(`\npage errors:\n  ${errors.join("\n  ")}`);
  failures += errors.length;
}
if (failures) {
  console.log(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nthe card prints the geocoder's address, on the road the photo was taken on");
