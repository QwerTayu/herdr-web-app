import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import puppeteer from "puppeteer-core";
import { CHROME } from "../dev-bridge/chrome.ts";
import { drawIcons, WEB } from "./draw.ts";

const browser = await puppeteer.launch({ executablePath: CHROME, headless: true });
try {
  for (const [file, png] of await drawIcons(browser)) await writeFile(join(WEB, file), png);
} finally {
  await browser.close();
}
