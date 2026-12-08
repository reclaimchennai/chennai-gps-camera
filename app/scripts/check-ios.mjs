#!/usr/bin/env node
/**
 * What an iPhone does differently, checked in WebKit (every iOS browser
 * is WebKit underneath) with an iPhone's screen and user agent.
 *
 * Reported from an iPhone, in Firefox:
 *   - turned to the left, the card went to the top of the frame: iOS
 *     reports the motion sensor with every axis negated;
 *   - with rotation unlocked the browser turns the page, and the app
 *     turned everything again on top — a strip of viewfinder above a
 *     stack of controls, the card on its side;
 *   - every video came back black: iOS records a canvas black, so the
 *     app now asks the browser once whether it can, and records the
 *     plain camera where it cannot;
 *   - in a private tab nothing was kept, and nothing said so.
 *
 * The real iPhone is the final word on the canvas; this checks that the
 * test asks the right question and acts on the answer.
 *
 * Camera-driven parts run in Chromium dressed as an iPhone (screen and
 * user agent; its fake camera is dependable); the canvas test and the
 * storage check run in WebKit itself, which they do not need a camera
 * for. A WebKit private session refuses files in IndexedDB exactly as
 * the reported private tab did, so it serves as the real thing.
 *
 *   node scripts/check-ios.mjs
 */
import { chromium, webkit, devices } from "playwright";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "vite";

const server = await createServer({
  server: { port: 4661, host: "127.0.0.1" },
  logLevel: "error",
});
await server.listen();
const URL = "http://127.0.0.1:4661/";
const browser = await chromium.launch({
  args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
});
const wk = await webkit.launch();
const { defaultBrowserType: _d, ...iphone } = devices["iPhone 15"];
iphone.isMobile = false; // Chromium's mobile emulation is not what is tested here
let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const errors = [];

async function openApp(viewport, init) {
  const ctx = await browser.newContext({
    ...iphone,
    ...(viewport ? { viewport } : {}),
    permissions: ["camera", "microphone"],
  });
  if (init) await ctx.addInitScript(init);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(URL, { waitUntil: "load" });
  await page.waitForFunction(() => {
    const v = document.querySelector("video");
    return v && v.videoWidth > 0;
  }, null, { timeout: 30000 });
  return { ctx, page };
}

try {
  // ---- the motion sensor's sign, and the screen that has turned ------
  {
    // the page's own screen angle, settable from the test
    const { ctx, page } = await openApp(null, () => {
      window.__angle = 0;
      Object.defineProperty(window, "orientation", { get: () => window.__angle, configurable: true });
    });
    const r = await page.evaluate(async () => {
      const { physicalRotation } = await import("/src/lib/orientation.ts");
      const { useLiveStore } = await import("/src/store.ts");
      // iOS convention: the spec's vector, negated
      const send = async (deg, sign) => {
        const g = 9.81;
        const rad = (deg * Math.PI) / 180;
        const end = performance.now() + 300;
        while (performance.now() < end) {
          window.dispatchEvent(
            new DeviceMotionEvent("devicemotion", {
              accelerationIncludingGravity: {
                x: sign * g * Math.sin(rad),
                y: sign * g * Math.cos(rad),
                z: sign * g * 0.1,
              },
            })
          );
          await new Promise((res) => setTimeout(res, 16));
        }
        return { physical: physicalRotation(), ui: useLiveStore.getState().uiRotation };
      };
      const out = {};
      out.upright = await send(0, -1);
      out.left = await send(90, -1); // top edge to the left
      out.right = await send(-90, -1);
      // rotation unlocked: the page turns with the phone
      window.__angle = 90;
      out.pageTurnedLeft = await send(90, -1);
      window.__angle = -90;
      out.pageTurnedRight = await send(-90, -1);
      // a future iOS that reports the spec's sign: the turned screen
      // corrects the reading, and it stays corrected once it turns back
      window.__angle = 90;
      out.fixedSign = await send(90, 1);
      window.__angle = 0;
      out.fixedSignLocked = await send(90, 1);
      return out;
    });
    check("upright iPhone reads portrait", r.upright.physical === 0, JSON.stringify(r.upright));
    check(
      "iPhone turned to the left reads left (card to the bottom of the landscape frame)",
      r.left.physical === 90 && r.left.ui === 90,
      JSON.stringify(r.left)
    );
    check("…and turned right reads right", r.right.physical === -90, JSON.stringify(r.right));
    check(
      "page already turned with the phone: nothing is turned again",
      r.pageTurnedLeft.physical === 0 && r.pageTurnedLeft.ui === 0 &&
        r.pageTurnedRight.physical === 0 && r.pageTurnedRight.ui === 0,
      `left ${JSON.stringify(r.pageTurnedLeft)}, right ${JSON.stringify(r.pageTurnedRight)}`
    );
    check(
      "a sensor with the other sign is corrected by the turned screen",
      r.fixedSign.physical === 0 && r.fixedSignLocked.physical === 90,
      `turned page ${JSON.stringify(r.fixedSign)}, locked again ${JSON.stringify(r.fixedSignLocked)}`
    );
    await ctx.close();
  }

  // ---- landscape page: the viewfinder gets the screen ----------------
  {
    const { ctx, page } = await openApp({ width: 852, height: 393 }, () => {
      Object.defineProperty(window, "orientation", { get: () => 90, configurable: true });
    });
    await page.waitForTimeout(1500);
    const lay = async () =>
      page.evaluate(() => {
        const r = (sel) => {
          const b = document.querySelector(sel)?.getBoundingClientRect();
          return b ? { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) } : null;
        };
        return { box: r(".cam-video-box"), controls: r(".cam-controls"), shutter: r(".shutter"), vw: innerWidth, vh: innerHeight };
      });
    const photo = await lay();
    await page.screenshot({ path: "/tmp/ios-landscape-photo.png" });
    await page.getByRole("button", { name: "VIDEO" }).click();
    await page.waitForTimeout(1500);
    const video = await lay();
    await page.screenshot({ path: "/tmp/ios-landscape-video.png" });
    for (const [name, l] of [["photo", photo], ["video", video]]) {
      check(
        `landscape page, ${name}: controls at the side, the viewfinder the full height`,
        l.controls && l.box && l.controls.x > l.box.x + l.box.w - 2 && l.box.h >= l.vh * 0.9 &&
          l.shutter && l.shutter.y >= 0 && l.shutter.y + l.shutter.h <= l.vh,
        JSON.stringify(l)
      );
    }
    check("landscape page, photo: the frame is landscape", photo.box.w > photo.box.h, JSON.stringify(photo.box));
    await ctx.close();
  }

  // ---- the canvas-recording test, in WebKit ---------------------------
  const wkPage = async (init) => {
    const dir = mkdtempSync(join(tmpdir(), "wk-"));
    const ctx = await webkit.launchPersistentContext(dir, {});
    if (init) await ctx.addInitScript(init);
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto(URL, { waitUntil: "load" });
    return { ctx, page, done: async () => { await ctx.close(); rmSync(dir, { recursive: true, force: true }); } };
  };
  const probe = (page) =>
    page.evaluate(async () => {
      const m = await import("/src/lib/video/canvasRecordProbe.ts");
      localStorage.removeItem("gpscam-canvas-rec-v1");
      // no camera needed: the test canvas carries its own marker
      const v = document.createElement("video");
      const t0 = performance.now();
      const mode = await m.probeCanvasRecording(v);
      return { mode, ms: Math.round(performance.now() - t0), stored: localStorage.getItem("gpscam-canvas-rec-v1") };
    });
  {
    const w = await wkPage();
    const r = await probe(w.page);
    check("WebKit that records a canvas properly keeps the card in the video", r.mode === "offdom", JSON.stringify(r));
    // a normal (not private) WebKit keeps files: no warning
    await w.page.waitForTimeout(2500);
    const banner = await w.page.locator(".storage-banner").count();
    check("…and a normal WebKit tab is not told its storage is broken", banner === 0);
    await w.done();
  }
  const BLACK = () => {
    const real = HTMLCanvasElement.prototype.captureStream;
    HTMLCanvasElement.prototype.captureStream = function (fps) {
      const black = document.createElement("canvas");
      black.width = this.width;
      black.height = this.height;
      const g = black.getContext("2d");
      const id = setInterval(() => {
        g.fillStyle = "#000";
        g.fillRect(0, 0, black.width, black.height);
      }, 30);
      const s = real.call(black, fps);
      s.getVideoTracks()[0].addEventListener("ended", () => clearInterval(id));
      return s;
    };
  };
  {
    // a WebKit that records every canvas black, as iOS has
    const w = await wkPage(BLACK);
    const r = await probe(w.page);
    check("a browser that records canvases black is caught", r.mode === "raw", JSON.stringify(r));
    await w.done();
  }
  {
    // and the camera then records the plain stream rather than black
    const { ctx, page } = await openApp(null, () => {
      localStorage.setItem(
        "gpscam-canvas-rec-v1",
        JSON.stringify({ ua: navigator.userAgent, mode: "raw" })
      );
    });
    await page.getByRole("button", { name: "VIDEO" }).click();
    await page.waitForTimeout(2500);
    await page.locator(".shutter").click();
    await page.waitForTimeout(3000);
    await page.locator(".shutter").click();
    await page.waitForTimeout(5000);
    const saved = await page.evaluate(async () => {
      const { listMedia } = await import("/src/lib/db.ts");
      const v = (await listMedia()).find((x) => x.kind === "video");
      return v ? { burned: v.watermarkBurned ?? false, w: v.width, h: v.height, s: v.duration } : null;
    });
    check(
      "…and the camera then records the plain camera, not a black canvas",
      saved && saved.burned === false && saved.s > 1,
      JSON.stringify(saved)
    );
    await ctx.close();
  }

  // ---- a browser that keeps nothing: WebKit's private session ---------
  {
    const ctx = await wk.newContext(); // ephemeral, like a private tab
    const page = await ctx.newPage();
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto(URL, { waitUntil: "load" });
    await page.waitForTimeout(3000);
    const banner = await page.locator(".storage-banner").textContent().catch(() => null);
    check("a private tab that keeps nothing is told so before shooting", Boolean(banner), banner ?? "no banner");
    // what the capture does when the store refuses: a download
    const dl = page.waitForEvent("download", { timeout: 15000 }).catch(() => null);
    const r = await page.evaluate(async () => {
      const { saveRecording } = await import("/src/lib/video/saveRecording.ts");
      const { useSettingsStore } = await import("/src/store.ts");
      const s = useSettingsStore.getState();
      try {
        await saveRecording({
          raw: new Blob([new Uint8Array(2048)], { type: "video/mp4" }),
          durationMs: 1000, createdAt: Date.now(), data: { timestamp: Date.now() },
          config: s.watermark, width: 640, height: 480,
        });
        return "saved";
      } catch (e) {
        return e?.name ?? String(e);
      }
    });
    const d = await dl;
    check(
      "…and a video it cannot keep downloads instead of vanishing",
      r === "SavedAsDownload" && Boolean(d),
      `${r}; ${d ? d.suggestedFilename() : "no download"}`
    );
    await ctx.close();
  }

  check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
} finally {
  await browser.close();
  await wk.close();
  await server.close();
}
process.exit(failures ? 1 : 0);
