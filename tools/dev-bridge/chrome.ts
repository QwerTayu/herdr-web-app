import type { Page, Viewport } from "puppeteer-core";

/**
 * 確かめに使う Chrome。いつも使い捨てのプロファイルで動かす。
 * Codex の sandbox（macOS）の中では、起動した Chrome が必ず落ち、macOS が「予期しない理由で終了しました」を出す。
 * 空にして、Chrome がないときと同じくテストを飛ばす。
 */
export const CHROME =
  process.env.CODEX_SANDBOX === "seatbelt" ? "" : (process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");

/**
 * 画面の CSP 違反を、出た文書と、止められた呼び出しのある場所と一緒に `reportViolation` に渡す。
 * `evaluateOnNewDocument` に渡す。CI だけで落ちたときに、どこから出たかをログで追えるようにする。
 * 形は「<directive> <blockedURI> (in page|<文書の URL>, from <ファイル>:<行>)」。
 */
export const REPORT_VIOLATIONS =
  'addEventListener("securitypolicyviolation", (event) => reportViolation(`${event.violatedDirective} ${event.blockedURI} (in ${window === window.top ? "page" : event.documentURI}, from ${event.sourceFile || "?"}:${event.lineNumber})`))';

export const DEVICES = {
  iphone: { width: 393, height: 852, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
  iphoneLandscape: { width: 852, height: 393, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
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

/** ソフトキーボードが隠す高さ。横向きの iPhone の Safari で測ると、393 のうち 114 しか残らなかった。 */
const KEYBOARD_PX = 279;

/**
 * その窓でソフトキーボードが出たときの、`showKeyboard` に渡す高さとずれ。窓より高い値を渡すと、
 * 見えている範囲が窓より高いことになり、端末は低くならずに高くなるので、窓の高さから出す。
 */
export function keyboardView({ height }: Viewport): { readonly height: number; readonly top: number } {
  return { height: height - KEYBOARD_PX, top: 60 };
}

/** Finder などから引いてきたファイルを、`selector` の真ん中に落とす。 */
export async function dropFiles(page: Page, selector: string, ...files: string[]): Promise<void> {
  const { x, y, width, height } = await page.$eval(selector, (node) => node.getBoundingClientRect().toJSON());
  const cdp = await page.createCDPSession();
  const at = { x: x + width / 2, y: y + height / 2, data: { items: [], files, dragOperationsMask: 1 } };
  for (const type of ["dragEnter", "dragOver", "drop"] as const) await cdp.send("Input.dispatchDragEvent", { type, ...at });
}

/**
 * 1 本の指で、`selector` の要素に触れ、`points` を順に通って離す。Chrome は、指が 15px 動くまでの touchmove を
 * ページに届けないので、届ける Safari と同じ並びのイベントを、ページの中で作る。
 */
export async function traceFinger(page: Page, selector: string, points: readonly (readonly [number, number])[]): Promise<void> {
  await page.$eval(
    selector,
    (target, points) => {
      const fire = (type: string, touches: Touch[]) => target.dispatchEvent(new TouchEvent(type, { touches, bubbles: true, cancelable: true }));
      points.forEach(([clientX, clientY], i) => fire(i === 0 ? "touchstart" : "touchmove", [new Touch({ identifier: 1, target, clientX, clientY })]));
      fire("touchend", []);
    },
    points,
  );
}
