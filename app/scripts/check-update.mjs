#!/usr/bin/env node
/**
 * The app says when a newer version is out, and one tap goes to it
 * (src/lib/update.ts):
 *
 *  - installed from the website or GitHub: the banner offers the new
 *    APK, and Update opens that release's APK;
 *  - installed from Google Play: Play's in-app update — Play's dialog,
 *    the download's progress on the banner, then Restart, which waits
 *    for photos still being saved and has Play install it; where Play
 *    can't answer, the Play Store once Play has had time to roll the
 *    release out;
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

async function run({ installer, latest, play }) {
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, permissions: ["camera"] });
  let asked = 0;
  await context.route("https://cam.reclaimchennai.city/download/latest.json", (route) => {
    asked++;
    return route.fulfill({ contentType: "application/json", body: JSON.stringify(latest) });
  });
  await context.addInitScript(({ installer, play }) => {
    window.__opened = [];
    window.__play = { started: 0, completed: 0, listeners: [], state: play };
    const bridge = {
      getAppInfo: async () => ({ ok: true, versionName: "1.52.0", versionCode: 134, installer }),
      openExternal: async ({ url }) => {
        window.__opened.push(url);
        return { ok: true };
      },
    };
    if (play) {
      // Play's side: what it knows, its dialog (the answer is set by the
      // test), its download events, and installing
      Object.assign(bridge, {
        playUpdateCheck: async () => ({ ok: true, bytes: 0, total: 0, ...window.__play.state }),
        playUpdateStart: async () => {
          window.__play.started++;
          return window.__play.answer ?? { ok: true, result: "accepted", type: "flexible" };
        },
        playUpdateComplete: async () => {
          window.__play.completed++;
          window.__play.completedAt = Date.now();
          return { ok: true };
        },
        addListener: (event, cb) => {
          if (event === "playUpdate") window.__play.listeners.push(cb);
          return { remove() {} };
        },
      });
      window.__play.emit = (s) => {
        Object.assign(window.__play.state, s);
        for (const cb of window.__play.listeners) cb({ bytes: 0, total: 0, ...s });
      };
    }
    window.Capacitor = { Plugins: { NativeBridge: bridge } };
  }, { installer, play });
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
  check("but is, a few days on (when Play itself can't answer)", t.offer?.via === "store", JSON.stringify(t.offer));
  await t.page.locator(".update-banner").waitFor({ timeout: 5000 }).catch(() => {});
  check("as a Google Play update", /Google Play/.test((await t.page.locator(".update-banner").textContent().catch(() => "")) ?? ""));
  await t.page.getByRole("button", { name: "Update" }).click();
  opened = await t.page.evaluate(() => window.__opened);
  check("Update opens the Play Store, never an APK", opened[0] === "market://details?id=city.reclaimchennai.cam", opened.join(", "));
  await t.page.screenshot({ path: process.env.SHOT ?? "/dev/null" }).catch(() => {});
  await t.context.close();

  // ---- Play's in-app update ---------------------------------------------
  const playHas = { available: true, versionCode: 135, flexible: true, immediate: true, status: "none" };
  t = await run({
    installer: "com.android.vending",
    latest: { versionName: "1.53.0", versionCode: 135, published: new Date().toISOString(), apk },
    play: { ...playHas },
  });
  const pb = t.page.locator(".update-banner");
  await pb.waitFor({ timeout: 5000 }).catch(() => {});
  check("a Play install is offered what Play has for it, the day Play has it", t.offer?.via === "play" && t.offer.stage === "offer", JSON.stringify(t.offer));
  check("named from the website", /Version 1\.53\.0 is out/.test((await pb.textContent()) ?? ""), await pb.textContent());
  await t.page.getByRole("button", { name: "Update" }).click();
  await t.page.waitForTimeout(200);
  check("Update opens Play's own dialog, not the Store", (await t.page.evaluate(() => window.__play.started)) === 1 && (await t.page.evaluate(() => window.__opened.length)) === 0);
  check("then the banner says it is downloading", /Downloading the update/.test((await pb.textContent()) ?? ""), await pb.textContent());
  await t.page.evaluate(() => window.__play.emit({ status: "downloading", bytes: 4_200_000, total: 10_000_000 }));
  await t.page.waitForTimeout(100);
  check("with how far along", /42%/.test((await pb.textContent()) ?? ""), await pb.textContent());
  await t.page.screenshot({ path: process.env.SHOT_PLAY ?? "/dev/null", clip: { x: 0, y: 0, width: 412, height: 200 } }).catch(() => {});
  check("and no Update button meanwhile", (await t.page.getByRole("button", { name: "Update" }).count()) === 0);
  await t.page.evaluate(() => window.__play.emit({ status: "downloaded", bytes: 10_000_000, total: 10_000_000 }));
  await t.page.waitForTimeout(100);
  const restart = t.page.getByRole("button", { name: "Restart" });
  check("once downloaded, Restart", await restart.isVisible(), await pb.textContent());
  // a photo still waiting for its GPS fix: the restart waits for it
  await t.page.evaluate(async () => {
    const { putMedia } = await import("/src/lib/db.ts");
    await putMedia({ id: "waiting", kind: "photo", createdAt: Date.now(), awaitingFix: true, data: { timestamp: Date.now(), fix: null } });
  });
  await restart.click();
  await t.page.waitForTimeout(1500);
  check("Restart waits while a photo is still being finished", (await t.page.evaluate(() => window.__play.completed)) === 0 && /Saving your photos first/.test((await pb.textContent()) ?? ""), await pb.textContent());
  const freedAt = await t.page.evaluate(async () => {
    const { putMedia, getMedia } = await import("/src/lib/db.ts");
    await putMedia({ ...(await getMedia("waiting")), awaitingFix: undefined });
    return Date.now();
  });
  await t.page.waitForFunction(() => window.__play.completed > 0, null, { timeout: 5000 }).catch(() => {});
  const completedAt = await t.page.evaluate(() => window.__play.completedAt);
  check("then has Play install it", completedAt >= freedAt, `${completedAt - freedAt} ms after`);
  await t.page.evaluate(async () => {
    const { db } = await import("/src/lib/db.ts");
    await (await db()).delete("media", "waiting");
  }).catch(() => {});
  check("no page errors", t.errors.length === 0, t.errors.join(" | "));
  await t.context.close();

  // the dialog answered "No thanks": put away, as Later
  t = await run({ installer: "com.android.vending", latest: { versionName: "1.53.0", versionCode: 135, published: new Date().toISOString() }, play: { ...playHas } });
  await t.page.locator(".update-banner").waitFor({ timeout: 5000 }).catch(() => {});
  await t.page.evaluate(() => (window.__play.answer = { ok: true, result: "canceled" }));
  await t.page.getByRole("button", { name: "Update" }).click();
  await t.page.waitForTimeout(200);
  check("No thanks in Play's dialog puts it away", !(await t.page.locator(".update-banner").isVisible()));
  await t.context.close();

  // Play can't do it: its Store page instead
  t = await run({ installer: "com.android.vending", latest: { versionName: "1.53.0", versionCode: 135, published: new Date().toISOString() }, play: { ...playHas } });
  await t.page.locator(".update-banner").waitFor({ timeout: 5000 }).catch(() => {});
  await t.page.evaluate(() => (window.__play.answer = { ok: false, result: "failed" }));
  await t.page.getByRole("button", { name: "Update" }).click();
  await t.page.waitForTimeout(200);
  opened = await t.page.evaluate(() => window.__opened);
  check("if Play's dialog fails, the Store page opens", opened[0] === "market://details?id=city.reclaimchennai.cam", opened.join(", "));
  await t.context.close();

  // Play has nothing newer (still in review, or not rolled out to this
  // phone): nothing, whatever the website has
  t = await run({ installer: "com.android.vending", latest: { versionName: "1.53.0", versionCode: 135, published: new Date(Date.now() - 9 * day).toISOString() }, play: { available: false, versionCode: 0, status: "none" } });
  check("when Play has nothing for this phone yet, nothing is offered", t.offer === null, JSON.stringify(t.offer));
  await t.context.close();

  // a download started before the app closed carries on
  t = await run({ installer: "com.android.vending", latest: { versionName: "1.53.0", versionCode: 135, published: new Date().toISOString() }, play: { ...playHas, status: "downloading", bytes: 5, total: 10 } });
  check("a download under way shows on reopening", t.offer?.stage === "downloading" && t.offer.progress === 0.5, JSON.stringify(t.offer));
  await t.context.close();
  t = await run({ installer: "com.android.vending", latest: { versionName: "1.53.0", versionCode: 135, published: new Date().toISOString() }, play: { available: false, versionCode: 0, status: "downloaded" } });
  check("and a finished one offers Restart", t.offer?.stage === "ready", JSON.stringify(t.offer));
  await t.context.close();
} finally {
  await browser.close();
  await server.close();
}
console.log(failures ? `\n${failures} failed` : "\na new version is offered once it can be had, and one tap goes to it");
process.exit(failures ? 1 : 0);
