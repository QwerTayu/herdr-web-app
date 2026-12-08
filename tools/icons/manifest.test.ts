// アプリとして入れるためのマニフェスト・アイコン・ヘッダーを、公開するファイルから読んで確かめる。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import puppeteer from "puppeteer-core";
import { expect, test } from "vitest";
import { CHROME } from "../dev-bridge/chrome.ts";
import { drawIcons, WEB } from "./draw.ts";

const read = (file: string) => readFileSync(join(WEB, file));
const manifest = JSON.parse(read("public/manifest.webmanifest").toString());
const page = read("index.html").toString();

/** PNG の大きさと、透けるところを持てるか。 */
function describePng(png: Buffer) {
  expect(png.subarray(0, 8).toString("latin1")).toBe("\x89PNG\r\n\x1a\n");
  return { size: `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`, opaque: png[25] === 2 };
}

test("マニフェストから、ブラウザの帯のないアプリとして入れられる", () => {
  const at = (path: string) => new URL(path, "https://hub.example.com/manifest.webmanifest");
  expect(manifest).toMatchObject({ name: "herdr-web-app", display: "standalone", lang: "en" });
  expect(at(manifest.id).origin).toBe("https://hub.example.com");
  expect(at(manifest.start_url).href.startsWith(at(manifest.scope).href)).toBe(true);
  // ホーム画面では、長い名前は途中で切れる。
  expect(manifest.short_name).toMatch(/^.{1,12}$/);
  expect(page).toContain(`<meta name="theme-color" content="${manifest.theme_color}" />`);
  expect(manifest.background_color).toBe(manifest.theme_color);
});

test("マニフェストのアイコンは、書いたとおりの大きさと種類で、切り抜かれるものは角まで塗ってある", () => {
  const icons = manifest.icons.map(({ src, sizes, type, purpose = "any" }: Record<string, string>) => {
    const { size, opaque } = describePng(read(`public${src}`));
    expect([size, type]).toEqual([sizes, "image/png"]);
    return { size, purpose, opaque };
  });
  expect(icons).toEqual([
    { size: "192x192", purpose: "any", opaque: false },
    { size: "512x512", purpose: "any", opaque: false },
    { size: "512x512", purpose: "maskable", opaque: true },
  ]);
  expect(describePng(read("apple-touch-icon.png"))).toEqual({ size: "180x180", opaque: true });
});

test("画面のファイルに許すのは、自分のスクリプト・スタイル・画像・worker・通信・マニフェストと、xterm の <style> と、マシンから読んだ画像だけ", () => {
  const policy = /^ +Content-Security-Policy: (.+)$/m.exec(read("public/_headers").toString())?.[1] ?? "";
  expect(Object.fromEntries(policy.split("; ").map((rule) => rule.split(/ (.*)/)))).toEqual({
    "default-src": "'none'",
    "script-src": "'self'",
    "style-src": "'self' 'unsafe-inline'",
    "img-src": "'self' blob:",
    "worker-src": "'self'",
    "connect-src": "'self'",
    "manifest-src": "'self'",
    "base-uri": "'none'",
    "form-action": "'none'",
    "frame-ancestors": "'none'",
  });
});

test.skipIf(!existsSync(CHROME))("アイコンは、今の icon.svg から描いたものと同じに見える。違えば `npm run icons` で描き直す", { timeout: 30_000 }, async () => {
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: true });
  try {
    const page = await browser.newPage();
    for (const [file, png] of await drawIcons(browser)) {
      const pair = [read(file), Buffer.from(png)].map((bytes) => `data:image/png;base64,${bytes.toString("base64")}`);
      // Chrome の版が変わると、線の縁の色が少しだけ変わることがある。
      const farthest = await page.evaluate(`Promise.all(${JSON.stringify(pair)}.map(async (url) => {
        const image = await createImageBitmap(await (await fetch(url)).blob());
        const context = new OffscreenCanvas(image.width, image.height).getContext("2d");
        context.drawImage(image, 0, 0);
        return context.getImageData(0, 0, image.width, image.height).data;
      })).then(([committed, drawn]) => committed.length === drawn.length ? committed.reduce((worst, value, i) => Math.max(worst, Math.abs(value - drawn[i])), 0) : 255)`);
      expect(farthest, file).toBeLessThan(32);
    }
  } finally {
    await browser.close();
  }
});
