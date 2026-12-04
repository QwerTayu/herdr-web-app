import type { Viewport } from "puppeteer-core";

/** 確かめに使う Chrome。いつも使い捨てのプロファイルで動かす。 */
export const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

export const DEVICES = {
  iphone: { width: 393, height: 852, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
  ipad: { width: 820, height: 1180, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  desktop: { width: 1280, height: 800 },
} satisfies Readonly<Record<string, Viewport>>;
