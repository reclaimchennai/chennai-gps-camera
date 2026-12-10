import { useEffect, useState } from "react";
import { Screen } from "./ui";
import { APP_NAME } from "../lib/watermark/presets";
import { nativeAppVersion } from "../lib/native";

/** The Nagar Nigams whose zones are on the card, and whose lists they are. */
const UP_ZONE_CREDITS: Credit[] = [
  { what: "Kanpur zones", who: "Kanpur Nagar Nigam, Delimitation of Zones 2017" },
  { what: "Prayagraj zones", who: "Prayagraj Nagar Nigam, Know Your Zone Ward", href: "https://prayagrajmc.up.gov.in" },
  { what: "Ghaziabad zones", who: "Ghaziabad Nagar Nigam, zone-wise councillor list (2023)", href: "https://ghaziabadnagarnigam.in" },
  { what: "Bareilly zones", who: "Bareilly Nagar Nigam, tax department zone lists", href: "https://nagarnigambareilly.com" },
  { what: "Jhansi zones", who: "Jhansi Nagar Nigam's zone lists and the Census 2027 charge lists", href: "https://jhansi.nic.in" },
];

interface Credit {
  what: string;
  who: string;
  href?: string;
  licence?: string;
}

const OSM = "https://www.openstreetmap.org/copyright";
const CITY_OFFICIALS: Credit = {
  what: "Ward, zone and police boundaries, and local-language names",
  who: "Vonter/city-officials, built on OpenCity (data.opencity.in) and government sources",
  href: "https://github.com/Vonter/city-officials",
  licence: "CC BY 4.0",
};

/** Who each region's data comes from. The full provenance of every
 *  layer is in the repository (app/scripts/*.mjs and scripts/sources/). */
const CREDITS: { region: string; lines: Credit[] }[] = [
  {
    region: "Tamil Nadu",
    lines: [
      { what: "Local bodies, wards and village panchayats", who: "TNGIS, Government of Tamil Nadu", href: "https://tngis.tn.gov.in" },
      { what: "Tamil names of local bodies", who: "Local Government Directory (LGD)", href: "https://lgdirectory.gov.in", licence: "GODL-India" },
      { what: "Police boundaries", who: "Reclaim Chennai", href: "https://reclaimchennai.city" },
    ],
  },
  { region: "Bengaluru, Hyderabad, Kolkata, Mumbai, Pune, Visakhapatnam", lines: [CITY_OFFICIALS] },
  {
    region: "Delhi",
    lines: [
      { what: "MCD wards (2022), zones and police boundaries", who: "Geospatial Delhi Limited (GSDL), Govt of NCT of Delhi", href: "https://gsdl.org.in" },
      { what: "NDMC and Cantonment charges", who: "DataMeet Municipal_Spatial_Data", href: "https://github.com/datameet/Municipal_Spatial_Data" },
    ],
  },
  {
    region: "Chandigarh",
    lines: [{ what: "Wards", who: "DataMeet Municipal_Spatial_Data", href: "https://github.com/datameet/Municipal_Spatial_Data" }],
  },
  {
    region: "Gurugram",
    lines: [{ what: "Wards", who: "OpenCity (Municipal Corporation of Gurugram)", href: "https://data.opencity.in" }],
  },
  {
    region: "Uttar Pradesh",
    lines: [
      {
        what: "Wards of every town and city",
        who: "Swachh Bharat Mission (Urban), MoHUA, compiled by DataMeet / ramSeraph's indianopenmaps, via bharatlas",
        href: "https://bharatlas.com/view/sbm_wards",
        licence: "CC0 1.0",
      },
      { what: "Names and types of local bodies", who: "Local Government Directory (LGD) and CityFinance", href: "https://lgdirectory.gov.in", licence: "GODL-India" },
      ...UP_ZONE_CREDITS,
    ],
  },
  {
    region: "Everywhere",
    lines: [{ what: "Neighbourhood names, streets, railway and metro stations", who: "© OpenStreetMap contributors", href: OSM, licence: "ODbL" }],
  },
];

export default function AboutView() {
  const [apkVersion, setApkVersion] = useState<string | null>(null);
  useEffect(() => {
    void nativeAppVersion().then(setApkVersion);
  }, []);
  return (
    <Screen title="About">
      <div className="card" style={{ padding: 16 }}>
        <h2 style={{ margin: "0 0 8px", fontSize: 18 }}>{APP_NAME}</h2>
        <p className="hint" style={{ fontSize: 14, lineHeight: 1.6 }}>
          A location-stamped camera born in Chennai, covering all of Tamil
          Nadu and major Indian cities. Every photo carries GPS coordinates,
          ward, zone, and police-jurisdiction details resolved on your
          device, with no internet needed to shoot.
        </p>
      </div>

      <div className="card" style={{ padding: 16 }}>
        <h2 style={{ margin: "0 0 8px", fontSize: 15 }}>Coverage & accuracy</h2>
        <p className="hint" style={{ fontSize: 13, lineHeight: 1.7 }}>
          <strong>Boundaries are indicative. For official information always
          confirm with local authorities.</strong>
          <br />
          <br />
          Local-body and (where published) police-jurisdiction data currently
          covers: <strong>all of Tamil Nadu</strong>, now down to
          village level. That means every urban local body ward
          (642 corporations, municipalities and town panchayats, 3,271 wards),
          all 12,525 <strong>village panchayats</strong> with their block and
          district, the St. Thomas Mount and Pallavaram Cantonment Board
          areas, plus statewide L&amp;O and Traffic police boundaries. Also
          covered: <strong>Bengaluru</strong> (GBA wards plus city and traffic
          police), <strong>Hyderabad</strong> (GHMC plus police),{" "}
          <strong>Delhi</strong> (MCD wards and zones plus police),{" "}
          <strong>Kolkata</strong> (KMC wards plus police stations),{" "}
          <strong>Mumbai</strong> (BMC wards plus police),{" "}
          <strong>Pune</strong> (PMC wards), <strong>Visakhapatnam</strong>{" "}
          (GVMC wards), <strong>Chandigarh</strong>, <strong>Gurugram</strong>{" "}
          and <strong>all of Uttar Pradesh</strong>: the wards of over 600
          towns and cities, with zones for Kanpur, Prayagraj, Ghaziabad,
          Bareilly and Jhansi. Where a city's published ward map predates its
          2023 re-delimitation (Lucknow, Varanasi, Aligarh, Ayodhya), the card
          names the corporation without a ward number rather than print one
          that is out of date. Region data downloads automatically for
          wherever you are and updates over the air.
          <br />
          <br />
          Chennai-area coverage is the validated pilot; other regions carry
          the same "indicative" caveat.
          <br />
          <br />
          Outside covered regions the app shows only what is always accurate:
          raw GPS coordinates, DIGIPIN and the street address. Jurisdiction
          fields are hidden rather than risking wrong data.
        </p>
      </div>

      <div className="card" style={{ padding: 16 }}>
        <h2 style={{ margin: "0 0 8px", fontSize: 15 }}>Privacy</h2>
        <p className="hint" style={{ fontSize: 13, lineHeight: 1.7 }}>
          Photos, videos, and your profile stay on this device. Nothing is
          uploaded unless you explicitly share a file. The only network
          requests are the optional background address lookup and map
          thumbnail fetch.
          <br />
          <br />
          Automatic face and licence-plate detection is best-effort and can miss
          things, so always review blur regions yourself before sharing. It is
          not a guarantee of anonymisation. The experimental live face blur
          burns into photos at capture and into video files as they record.
        </p>
      </div>

      <div className="card" style={{ padding: 16 }}>
        <h2 style={{ margin: "0 0 8px", fontSize: 15 }}>Credits</h2>
        <p className="hint" style={{ fontSize: 13, lineHeight: 1.6, margin: "0 0 10px" }}>
          The ward, zone and police details on every photo come from these
          sources. Thank you to everyone who publishes them.
        </p>
        <dl className="credits">
          {CREDITS.map((c) => (
            <div key={c.region}>
              <dt>{c.region}</dt>
              {c.lines.map((l, i) => (
                <dd key={i}>
                  {l.what}:{" "}
                  {l.href ? (
                    <a href={l.href} target="_blank" rel="noopener noreferrer">
                      {l.who}
                    </a>
                  ) : (
                    l.who
                  )}
                  {l.licence ? ` (${l.licence})` : ""}
                </dd>
              ))}
            </div>
          ))}
        </dl>
        <p className="hint" style={{ fontSize: 12, lineHeight: 1.6, margin: "10px 0 0" }}>
          Optional street addresses come from OpenStreetMap's Nominatim, or
          Google if configured. Map thumbnails on photos are the app's own
          rendering of boundary data unless labelled "Google".
        </p>
      </div>

      <p className="hint" style={{ textAlign: "center", padding: 8 }}>
        Part of the{" "}
        <a href="https://reclaimchennai.city" target="_blank" rel="noopener noreferrer">
          Reclaim Chennai
        </a>{" "}
        civic-tech family
        <br />
        <span style={{ fontSize: 11 }}>
          Build {__BUILD_TS__.slice(0, 16).replace("T", " ")} UTC, updates
          install automatically
          {apkVersion && (
            <>
              <br />
              Android app v{apkVersion}
            </>
          )}
        </span>
      </p>
    </Screen>
  );
}
