#!/usr/bin/env node
/**
 * The app says when a newer version is out, and one tap goes to it
 * (src/lib/update.ts):
 *
 *  - installed from the website or GitHub: the banner offers the new
 *    APK, and Update opens that release's APK;
 *  - installed from Google Play: only once Play has had time to roll the
 *    release out, and Update opens the Play Store;
 *  - "Later" puts it away; the same version or an older one is never
 *    offered.
 *
 * The phone's side is a stand-in for the native bridge; the website's
 * latest.json is a stub.
 *
 *   node scripts/check-update.mjs
 */
import { chromium } from "playwright";
import { createServer } from "vite";

const server = await createServer({ server: { port: 4535, host: "127.0.0.1" }, logLevel: "error" });
await server.listen();
const base = "http://127.0.0.1:4535";
let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const browser = await chromium.launch({
  args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
});

async function run({ installer, latest }) {
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, permissions: ["camera"] });
  let asked = 0;
  await context.route("https://cam.reclaimchennai.city/download/latest.json", (route) => {
    asked++;
    return route.fulfill({ contentType: "application/json", body: JSON.stringify(latest) });
  });
  await context.addInitScript((installer) => {
    window.__opened = [];
    window.Capacitor = {
      Plugins: {
        NativeBridge: {
          getAppInfo: async () => ({ ok: true, versionName: "1.52.0", versionCode: 134, installer }),
          openExternal: async ({ url }) => {
            window.__opened.push(url);
            return { ok: true };
          },
        },
      },
    };
  }, installer);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(base, { waitUntil: "load" });
  const coach = page.locator("text=Got it").first();
  if (await coach.isVisible().catch(() => false)) await coach.click();
  const offer = await page.evaluate(async () => (await import("/src/lib/update.ts")).checkForUpdate());
  return { context, page, offer, errors, asked: () => asked };
}

const day = 86400_000;
try {
  // ---- from the website -------------------------------------------------
  const apk = "https://github.com/reclaimchennai/chennai-gps-camera/releases/download/v1.53.0/chennai-gps-camera-v1.53.0.apk";
  let t = await run({
    installer: "com.android.chrome",
    latest: { versionName: "1.53.0", versionCode: 135, published: new Date().toISOString(), apk },
  });
  const banner = t.page.locator(".update-banner");
  await banner.waitFor({ timeout: 5000 }).catch(() => {});
  check("a website install is told at once that 1.53.0 is out", await banner.isVisible(), JSON.stringify(t.offer));
  check("and offered the APK", /new APK/.test((await banner.textContent()) ?? ""));
  await t.page.getByRole("button", { name: "Update" }).click();
  let opened = await t.page.evaluate(() => window.__opened);
  check("Update opens that release's APK", opened[0] === apk, opened.join(", "));
  await t.page.getByRole("button", { name: "Remind me later" }).click();
  check("Later puts it away", !(await banner.isVisible()));
  const again = await t.page.evaluate(async () => (await import("/src/lib/update.ts")).checkForUpdate());
  check("and it stays away when the app looks again", again === null && !(await banner.isVisible()));
  const asked = t.asked();
  await t.page.evaluate(async () => (await import("/src/lib/update.ts")).checkForUpdate());
  check("the website is not asked again within hours", t.asked() === asked, `${t.asked()} requests`);
  check("no page errors", t.errors.length === 0, t.errors.join(" | "));
  await t.context.close();

  // ---- the same version --------------------------------------------------
  t = await run({ installer: null, latest: { versionName: "1.52.0", versionCode: 134, published: new Date().toISOString() } });
  check("the version already installed is not offered", t.offer === null);
  await t.context.close();

  // ---- from Google Play --------------------------------------------------
  t = await run({
    installer: "com.android.vending",
    latest: { versionName: "1.53.0", versionCode: 135, published: new Date(Date.now() - day).toISOString(), apk },
  });
  check("a Play install is not sent to Play the day a release is out (still in review)", t.offer === null);
  await t.context.close();
  t = await run({
    installer: "com.android.vending",
    latest: { versionName: "1.53.0", versionCode: 135, published: new Date(Date.now() - 4 * day).toISOString(), apk },
  });
  check("but is, a few days on", t.offer?.fromPlay === true, JSON.stringify(t.offer));
  await t.page.locator(".update-banner").waitFor({ timeout: 5000 }).catch(() => {});
  check("as a Google Play update", /Google Play/.test((await t.page.locator(".update-banner").textContent().catch(() => "")) ?? ""));
  await t.page.getByRole("button", { name: "Update" }).click();
  opened = await t.page.evaluate(() => window.__opened);
  check("Update opens the Play Store, never an APK", opened[0] === "market://details?id=city.reclaimchennai.cam", opened.join(", "));
  await t.page.screenshot({ path: process.env.SHOT ?? "/dev/null" }).catch(() => {});
  await t.context.close();
} finally {
  await browser.close();
  await server.close();
}
console.log(failures ? `\n${failures} failed` : "\na new version is offered once it can be had, and one tap goes to it");
process.exit(failures ? 1 : 0);
