#!/usr/bin/env node
/**
 * public/download/latest.json: the version the website serves, for the
 * app's update check (src/lib/update.ts). Read from the Android build's
 * versionName / versionCode, so it is always the APK beside it.
 *
 * `published` is kept while the version is unchanged, so rebuilding the
 * same release does not restart Play's grace period.
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const gradlePath = join(root, "android/app/build.gradle");
if (!existsSync(gradlePath)) {
  // the website's image builds without the Android project: the
  // committed latest.json is the release's
  console.log("latest.json: kept (no Android project here)");
  process.exit(0);
}
const gradle = readFileSync(gradlePath, "utf8");
const versionName = gradle.match(/versionName\s+"([^"]+)"/)?.[1];
const versionCode = Number(gradle.match(/versionCode\s+(\d+)/)?.[1]);
if (!versionName || !versionCode) throw new Error("no version in build.gradle");

const file = join(root, "public/download/latest.json");
let published = new Date().toISOString();
if (existsSync(file)) {
  try {
    const old = JSON.parse(readFileSync(file, "utf8"));
    if (old.versionCode === versionCode && old.published) published = old.published;
  } catch {
    // rewritten below
  }
}
// the release's own file on GitHub: the website's copy keeps one name
// for every version, and a cache in front of it can hand out the old one
const apk = `https://github.com/reclaimchennai/chennai-gps-camera/releases/download/v${versionName}/chennai-gps-camera-v${versionName}.apk`;
writeFileSync(file, JSON.stringify({ versionName, versionCode, published, apk }, null, 1) + "\n");
console.log(`latest.json: ${versionName} (${versionCode}), published ${published}`);
