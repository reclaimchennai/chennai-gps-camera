/**
 * IndexedDB persistence via `idb`.
 *
 * Stores:
 *  - media:   PhotoRecord / VideoRecord metadata (key: id)
 *  - blobs:   binary payloads, keyed `${id}/${variant}`
 *             variants: final (watermarked JPEG / exported video),
 *             raw (un-watermarked original kept until backfill),
 *             thumb (small JPEG preview), source (recorded raw video)
 *  - kv:      settings, watermark config, profile, geodata cache
 */
import { openDB, type IDBPDatabase, type DBSchema } from "idb";
import type { MediaRecord } from "../types";

interface CamDB extends DBSchema {
  media: {
    key: string;
    value: MediaRecord;
    indexes: { "by-created": number };
  };
  blobs: { key: string; value: Blob };
  kv: { key: string; value: unknown };
}

let dbPromise: Promise<IDBPDatabase<CamDB>> | null = null;

export function db(): Promise<IDBPDatabase<CamDB>> {
  if (!dbPromise) {
    dbPromise = openDB<CamDB>("chennai-gps-cam", 1, {
      upgrade(d) {
        const media = d.createObjectStore("media", { keyPath: "id" });
        media.createIndex("by-created", "createdAt");
        d.createObjectStore("blobs");
        d.createObjectStore("kv");
      },
    });
  }
  return dbPromise;
}

/**
 * Whether this browser lets the app keep anything at all.
 *
 * Everything the app saves lives in IndexedDB, and some browsers give a
 * page none, or one that refuses files: Firefox's private tabs, and
 * Firefox on iOS (reported: a recording outside the airport that never
 * saved). Nothing said so — the shutter worked and the capture was gone.
 * This writes and reads back a small FILE, not a plain value, since
 * that is what some private modes refuse while accepting the rest.
 *
 * Only a refusal counts as broken. A store that is merely slow to open
 * on a busy phone is not reported, so nobody is told a working browser
 * is broken.
 */
let storageProbe: Promise<boolean> | null = null;
export function storageWorks(): Promise<boolean> {
  storageProbe ??= (async () => {
    if (typeof indexedDB === "undefined" || !indexedDB) return false;
    const probe = (async () => {
      const d = await db();
      const key = "__storage-probe";
      await d.put("blobs", new Blob([new Uint8Array([7, 7, 7])]), key);
      const back = await d.get("blobs", key);
      await d.delete("blobs", key);
      return back instanceof Blob && (await back.arrayBuffer()).byteLength === 3;
    })();
    try {
      return await Promise.race([
        probe,
        new Promise<boolean>((r) => setTimeout(() => r(true), 10_000)),
      ]);
    } catch {
      return false;
    }
  })();
  return storageProbe;
}

/**
 * The app could not keep a capture, so it went to the phone as a
 * download instead. Thrown so the caller says where it went, rather than
 * "couldn't save".
 */
export class SavedAsDownload extends Error {
  readonly kind: "photo" | "video";
  constructor(kind: "photo" | "video") {
    super(`${kind} saved as a download; the app's storage refused it`);
    this.name = "SavedAsDownload";
    this.kind = kind;
  }
}

// ---- media ---------------------------------------------------------

export async function putMedia(rec: MediaRecord): Promise<void> {
  await (await db()).put("media", rec);
}

export async function getMedia(id: string): Promise<MediaRecord | undefined> {
  return (await db()).get("media", id);
}

export async function listMedia(): Promise<MediaRecord[]> {
  const all = await (await db()).getAllFromIndex("media", "by-created");
  return all.reverse(); // newest first
}

/** Capture seconds the user deleted deliberately — never re-import them. */
export async function importTombstones(): Promise<Set<number>> {
  const d = await db();
  return new Set(((await d.get("kv", "import-tombstones")) as number[]) ?? []);
}

export async function deleteMedia(id: string): Promise<void> {
  const d = await db();
  // Remember that this capture was deleted ON PURPOSE. The photo file may
  // still be sitting in the device gallery, and the folder scan would
  // otherwise import it straight back the next time it runs — deleting
  // something twice and watching it return is worse than never having the
  // scan at all.
  try {
    const rec = await d.get("media", id);
    const t = rec?.data?.timestamp ?? rec?.createdAt;
    if (typeof t === "number") {
      const key = Math.floor(t / 1000);
      const prev = ((await d.get("kv", "import-tombstones")) as number[]) ?? [];
      if (!prev.includes(key)) {
        // keep it bounded; the oldest are the least likely to be re-offered
        const next = [...prev, key].slice(-20_000);
        await d.put("kv", next, "import-tombstones");
      }
    }
  } catch {
    // a missing record just means there is nothing to remember
  }
  await d.delete("media", id);
  const tx = d.transaction("blobs", "readwrite");
  for (const variant of ["final", "raw", "thumb", "source"]) {
    await tx.store.delete(`${id}/${variant}`);
  }
  await tx.done;
}

// ---- blobs ---------------------------------------------------------

export type BlobVariant = "final" | "raw" | "thumb" | "source";

export async function putBlob(
  id: string,
  variant: BlobVariant,
  blob: Blob
): Promise<void> {
  await (await db()).put("blobs", blob, `${id}/${variant}`);
}

export async function getBlob(
  id: string,
  variant: BlobVariant
): Promise<Blob | undefined> {
  return (await db()).get("blobs", `${id}/${variant}`);
}

export async function deleteBlob(
  id: string,
  variant: BlobVariant
): Promise<void> {
  await (await db()).delete("blobs", `${id}/${variant}`);
}

// ---- kv ---------------------------------------------------------------

export async function kvGet<T>(key: string): Promise<T | undefined> {
  return (await (await db()).get("kv", key)) as T | undefined;
}

export async function kvSet(key: string, value: unknown): Promise<void> {
  await (await db()).put("kv", value, key);
}

export function newId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
