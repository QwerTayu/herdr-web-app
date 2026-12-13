/**
 * 登録したブラウザの一覧に出す、ブラウザの種類。「Chrome · macOS」のように、人が見分けられれば足りる。
 *
 * iPad の Safari は、Mac と同じ User-Agent を名乗る。指で触れる点が 2 つ以上あれば iPad とみなす。
 * iPhone と iPad では、ホーム画面のアプリと Safari のタブが別の Cookie を持つので、どちらかも書く。
 */
export function browserLabel(userAgent: string, touchPoints: number, standalone: boolean): string {
  const device = deviceOf(userAgent, touchPoints);
  const name = nameOf(userAgent);
  const mobile = device === "iPhone" || device === "iPad";
  return [mobile && standalone ? "Home Screen app" : name, device].filter((part) => part !== null).join(" · ");
}

function nameOf(ua: string): string {
  if (/\bEdg(A|iOS)?\//.test(ua)) return "Edge";
  if (/\b(Firefox|FxiOS)\//.test(ua)) return "Firefox";
  if (/\b(Chrome|CriOS)\//.test(ua)) return "Chrome";
  if (/\bSafari\//.test(ua)) return "Safari";
  return "Browser";
}

function deviceOf(ua: string, touchPoints: number): string | null {
  if (/\biPhone\b/.test(ua)) return "iPhone";
  if (/\biPad\b/.test(ua) || (/\bMacintosh\b/.test(ua) && touchPoints > 1)) return "iPad";
  if (/\bMacintosh\b/.test(ua)) return "macOS";
  if (/\bAndroid\b/.test(ua)) return "Android";
  if (/\bWindows\b/.test(ua)) return "Windows";
  if (/\bCrOS\b/.test(ua)) return "ChromeOS";
  if (/\bLinux\b/.test(ua)) return "Linux";
  return null;
}

/** このブラウザの種類。 */
export function thisBrowser(): string {
  const standalone = matchMedia("(display-mode: standalone)").matches || ("standalone" in navigator && navigator.standalone === true);
  return browserLabel(navigator.userAgent, navigator.maxTouchPoints, standalone);
}
