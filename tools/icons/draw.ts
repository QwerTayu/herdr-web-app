// ホーム画面などに出るアイコンを、src/web/icon.svg から描く。`npm run icons` で src/web に書く。
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Browser } from "puppeteer-core";

export const WEB = join(import.meta.dirname, "../../src/web");

/** `cropped` は、置く側が角を落とすもの。角が透けていると、iOS は黒く塗るので、四角いまま塗る。 */
const ICONS = [
  { file: "public/icon-192.png", size: 192, cropped: false },
  { file: "public/icon-512.png", size: 512, cropped: false },
  { file: "public/icon-maskable-512.png", size: 512, cropped: true },
  { file: "apple-touch-icon.png", size: 180, cropped: true },
] as const;

/** src/web から見たファイルの名前と、PNG の中身。 */
export async function drawIcons(browser: Browser): Promise<ReadonlyMap<string, Uint8Array>> {
  const svg = await readFile(join(WEB, "icon.svg"), "utf8");
  const page = await browser.newPage();
  const drawn = new Map<string, Uint8Array>();
  for (const { file, size, cropped } of ICONS) {
    await page.setViewport({ width: size, height: size });
    await page.setContent(`<style>body { margin: 0 } svg { display: block }</style>${svg}`);
    if (cropped) await page.$eval("rect", (rect) => rect.removeAttribute("rx"));
    drawn.set(file, await page.screenshot({ omitBackground: true }));
  }
  await page.close();
  return drawn;
}
