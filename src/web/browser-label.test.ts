import { describe, expect, test } from "vitest";
import { browserLabel } from "./browser-label.ts";

const UA = {
  macChrome:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
  macSafari: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15",
  iphoneSafari:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1",
  iphoneChrome:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/142.0.0.0 Mobile/15E148 Safari/604.1",
  windowsEdge:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36 Edg/142.0.0.0",
  linuxFirefox: "Mozilla/5.0 (X11; Linux x86_64; rv:145.0) Gecko/20100101 Firefox/145.0",
  android:
    "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36",
};

describe("browserLabel", () => {
  test.each<[string, string, number, boolean, string]>([
    ["Mac の Chrome", UA.macChrome, 0, false, "Chrome · macOS"],
    ["Mac の Safari", UA.macSafari, 0, false, "Safari · macOS"],
    ["Mac を名乗る iPad の Safari", UA.macSafari, 5, false, "Safari · iPad"],
    ["iPad のホーム画面のアプリ", UA.macSafari, 5, true, "Home Screen app · iPad"],
    ["iPhone の Safari", UA.iphoneSafari, 5, false, "Safari · iPhone"],
    ["iPhone のホーム画面のアプリ", UA.iphoneSafari, 5, true, "Home Screen app · iPhone"],
    ["iPhone の Chrome", UA.iphoneChrome, 5, false, "Chrome · iPhone"],
    ["Windows の Edge", UA.windowsEdge, 0, false, "Edge · Windows"],
    ["Linux の Firefox", UA.linuxFirefox, 0, false, "Firefox · Linux"],
    ["Android の Chrome（Linux とは書かない）", UA.android, 5, false, "Chrome · Android"],
    ["PC のアプリとして開いた Chrome は、そのまま", UA.macChrome, 0, true, "Chrome · macOS"],
    ["知らないもの", "curl/8.0", 0, false, "Browser"],
  ])("%s", (_, ua, touchPoints, standalone, label) => {
    expect(browserLabel(ua, touchPoints, standalone)).toBe(label);
  });
});
