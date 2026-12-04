import type { Viewport } from "puppeteer-core";

/** 確かめに使う Chrome。いつも使い捨てのプロファイルで動かす。 */
export const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

export const DEVICES = {
  iphone: { width: 393, height: 852, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
  ipad: { width: 820, height: 1180, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  desktop: { width: 1280, height: 800 },
} satisfies Readonly<Record<string, Viewport>>;

/**
 * headless の Chrome にはソフトキーボードがない。iPhone の Safari がキーボードを出したときの
 * `visualViewport`（低くなり、上にずれる）を、`showKeyboard(高さ, ずれ)` で伝える。
 */
export const FAKE_KEYBOARD = `(() => {
  const real = window.visualViewport;
  const shown = { height: null, offsetTop: 0 };
  const fake = Object.assign(new EventTarget(), { scale: 1 });
  Object.defineProperty(fake, "height", { get: () => shown.height ?? real.height });
  Object.defineProperty(fake, "offsetTop", { get: () => shown.offsetTop });
  real.addEventListener("resize", () => fake.dispatchEvent(new Event("resize")));
  Object.defineProperty(window, "visualViewport", { value: fake });
  window.showKeyboard = (height, offsetTop) => {
    Object.assign(shown, { height, offsetTop });
    fake.dispatchEvent(new Event("resize"));
  };
})()`;
