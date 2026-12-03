/**
 * The address line, on the road the photo was taken on.
 *
 * Android's geocoder answers with the nearest buildings Google has
 * addresses for, and a corner building's address is on the cross
 * street. Printed as given, photos a few metres apart on one road named
 * different streets: in Perambur, four photos on Sundara Perumal Koil
 * Street came out as "81/4, Chidambaram St" (twice), "67/28, Chidambaram
 * St" and "No.31, 2, SRP Koil St N"; one on Madhavaram High Road as
 * "2-143, Perambur", no street at all.
 *
 * The road comes from the street pack (OpenStreetMap's road lines, see
 * roads.ts). Google's own answer is kept whenever it is on that road, or
 * the point is not clearly on a mapped road. Otherwise the road is named
 * and the other building's number and street are left out: a house
 * number belongs to its own street.
 *
 * v1.49.2 chose between Google's answers by a vote, which a corner with
 * two side-street buildings outvoted; the road line does not depend on
 * which buildings Google happens to list.
 */
import type { RoadHere } from "./roads";

/** One answer from the phone's geocoder. */
export interface GeoAnswer {
  line: string;
  thoroughfare?: string;
  lat?: number;
  lng?: number;
}

/**
 * Close enough to a road's centreline to be on it, for a road whose pack
 * has no class (roads.ts REACH_M widens it for main roads). Tight on
 * purpose: a person in a lane OpenStreetMap does not have can still be
 * near a mapped road, and there Google's answer is the better one. Past
 * this the card keeps Google's answer, as before.
 */
export const ON_ROAD_M = 10;
const reach = (r: RoadHere) => r.reach ?? ON_ROAD_M;
/** Two roads this close in distance are a junction: either may be meant. */
const JUNCTION_M = 4;
/** Google's answers further than this are not on the spot at all. */
const ANSWER_M = 40;

const WORDS: Record<string, string> = {
  st: "street", str: "street", rd: "road", ln: "lane", ave: "avenue", av: "avenue",
  hwy: "highway", hr: "high road", extn: "extension", ext: "extension",
  n: "north", s: "south", e: "east", w: "west", main: "main", cross: "cross",
  kovil: "koil", koyil: "koil", salai: "salai", nagar: "nagar",
  "1st": "first", "2nd": "second", "3rd": "third", "4th": "fourth", "5th": "fifth",
};

/** "SRP Koil St N." → "srp koil street north" */
export function normStreet(s: string): string {
  return s
    .toLowerCase()
    .replace(/[.,()'’-]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => WORDS[w] ?? w)
    .join(" ")
    .trim();
}

const GENERIC = new Set([
  "street", "road", "lane", "avenue", "main", "cross", "high", "salai", "nagar",
  "north", "south", "east", "west", "new", "old", "extension", "colony",
]);

const skeleton = (s: string) => s.replace(/[aeiou\s]/g, "");

/** Do two names mean one street? ("4th St" / "Mohanapuri 4th Street") */
export function sameStreet(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const x = normStreet(a);
  const y = normStreet(b);
  if (!x || !y) return false;
  if (x === y) return true;
  // one is the other with a locality in front ("fourth street" /
  // "mohanapuri fourth street") — but not a bare "main road", which ends
  // every main road in the city
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  const words = short.split(" ");
  if (words.length >= 2 && words.some((w) => !GENERIC.has(w)) && long.endsWith(` ${short}`)) return true;
  // spelling: "Thiruvalluvar" / "Tiruvalluvar" — long names only
  const sx = skeleton(x);
  return sx.length >= 5 && sx === skeleton(y);
}

function metres(lat: number, lng: number, a: GeoAnswer): number {
  if (a.lat == null || a.lng == null) return Infinity;
  const kx = 111_320 * Math.cos((lat * Math.PI) / 180);
  return Math.hypot((a.lng - lng) * kx, (a.lat - lat) * 110_574);
}

/** "81/4", "No.31", "2", "Plot No-63", "2-143", "#12" */
const NUMBERISH = /^(?:(?:no|plot|door|flat|house|h)\.?\s*(?:no)?\.?\s*[-:]?\s*)?#?\s*[0-9][0-9a-z/\-.\s]*$/i;

/**
 * Google's line with the building's own number and street taken off the
 * front, leaving the area, city, state and PIN.
 */
export function afterStreet(a: GeoAnswer): string[] {
  const segs = a.line.split(/,\s*/).map((s) => s.trim()).filter(Boolean);
  if (a.thoroughfare) {
    const i = segs.findIndex((s) => sameStreet(s, a.thoroughfare));
    if (i >= 0) return segs.slice(i + 1);
  }
  // no street (or not found): drop leading numbers and premises names up
  // to the first area — a segment Google also has further on is an area
  let i = 0;
  while (i < segs.length && NUMBERISH.test(segs[i])) i++;
  return segs.slice(i);
}

export interface StreetChoice {
  line: string;
  why: string;
}

/**
 * The line for the card, or null to keep Google's first answer as given.
 * `roads` is roadsNear()'s answer, nearest first.
 */
export function onTheRoad(
  answers: GeoAnswer[],
  roads: RoadHere[],
  lat: number,
  lng: number,
  lang: string
): StreetChoice | null {
  const first = answers[0];
  if (!first) return null;
  const road = roads[0];
  if (!road || road.meters > reach(road)) return null;
  // the road's name in the card's language, or nothing to offer: an
  // English road name in a Tamil address reads as a mistake
  const name = lang === "en" ? road.name : road.localName;
  if (!name) return null;
  // the answer's street field, or any part of its line: answers without
  // the field still name their street in the line ("46, Brindavan Nagar
  // Main Rd, …")
  const matches = (a: GeoAnswer, r: RoadHere) => {
    const said = [a.thoroughfare, ...a.line.split(/,\s*/)];
    return said.some((t) => sameStreet(t, r.name) || (!!r.localName && sameStreet(t, r.localName)));
  };

  // at a junction either road may be the one meant; Google's answer on
  // either stands
  const close = roads.filter((r) => r.meters - road.meters <= JUNCTION_M && r.meters <= reach(r));
  if (close.some((r) => matches(first, r))) return null;

  // a building Google listed on this road, nearest first as Google ordered them
  const on = answers.find((a) => metres(lat, lng, a) <= ANSWER_M && matches(a, road));
  if (on) {
    return {
      line: on.line,
      why: `on ${road.name} (${road.meters.toFixed(0)} m); Google's nearest building was on ${first.thoroughfare ?? "no named street"}, its ${on.thoroughfare} address used`,
    };
  }
  const rest = afterStreet(first);
  return {
    line: [name, ...rest].join(", "),
    why: `on ${road.name} (${road.meters.toFixed(0)} m); Google listed no building on it, so its nearest (${first.thoroughfare ?? first.line.split(",")[0]}) gives only the area`,
  };
}
