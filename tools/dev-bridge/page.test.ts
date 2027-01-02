// 公開するものと同じ画面を headless の Chrome で開き、偽の core につないで確かめる。本物の端末には触れない。
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import puppeteer, { type Browser, type FileChooser, type HTTPRequest, type Page, type Viewport } from "puppeteer-core";
import { build } from "vite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { type Attach, FakeFiles, FakeSocket, terminal } from "../../src/web/test/fake-hub.ts";
import { APP_VERSION } from "../../src/web/version.ts";
import { type Bridge, builtPage, startBridge } from "./bridge.ts";
import { CHROME, DEVICES, FAKE_KEYBOARD, REPORT_VIOLATIONS, dropFiles, keyboardView, traceFinger } from "./chrome.ts";
import type { Connect } from "./machines.ts";
import { makePng, noise, PDF, UNREADABLE_HEIC, withExif } from "./sample-files.ts";

const ROOT = join(import.meta.dirname, "../..");
/** dist/web は、同時に動くほかのテストが読む。 */
const BUILT = "dist/page-test";
/** あれば、見出しの写しを PNG で残す。 */
const SHOTS = process.env.SHOTS_DIR;

const core = { silent: false, refuseHello: null, terminals: [terminal("t1"), terminal("t2")], files: new FakeFiles() };
/** 画面と core の、今の接続。 */
let line: FakeSocket;
/** 画面から core への回線の速さ。 */
let bytesPerSecond = Number.POSITIVE_INFINITY;
const box: Connect = (receive, closed) => {
  const socket = new FakeSocket("ws://core/ws/box", core);
  socket.addEventListener("message", (event) => receive(new Uint8Array((event as MessageEvent).data)));
  socket.addEventListener("close", () => closed(1011));
  socket.open();
  line = socket;
  let arrivesAt = 0;
  let ended = false;
  return {
    write(bytes) {
      const now = performance.now();
      arrivesAt = Math.max(arrivesAt, now) + (bytes.length / bytesPerSecond) * 1000;
      if (arrivesAt <= now) socket.send(bytes);
      else setTimeout(() => ended || socket.send(bytes), arrivesAt - now);
    },
    end() {
      ended = true;
    },
  };
};

/** ほかのテストと同時に動くと、Chrome が答えるまでに間があく。 */
const until = <T>(read: () => T) => vi.waitUntil(read, { timeout: 10_000 });

/** フォーカスのある要素の名前。ボタンとリンクは読み上げる名前、欄は種類。 */
const FOCUSED = `(() => {
  const node = document.activeElement;
  if (node.localName === "input") return node.type;
  if (node.localName === "textarea") return "textarea";
  return node.getAttribute("aria-label") ?? node.textContent.trim();
})()`;

describe.skipIf(!existsSync(CHROME))("Chrome で開いた画面", { timeout: 30_000 }, () => {
  let bridge: Bridge;
  let browser: Browser;
  let page: Page;
  let problems: string[];

  beforeAll(async () => {
    await build({
      configFile: join(ROOT, "vite.config.ts"),
      root: join(ROOT, "src/web"),
      build: { outDir: join(ROOT, BUILT) },
      logLevel: "warn",
    });
    bridge = await startBridge(0, { box }, () => builtPage(BUILT));
    browser = await puppeteer.launch({ executablePath: CHROME, headless: true });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await bridge?.close();
  });

  afterEach(async () => {
    await page.browserContext().close();
    expect(problems).toEqual([]);
  });

  /** `idleMs` は、人の操作がないときに休ませるまでの時間。渡したときだけ、本物の 30 分より短くする。 */
  async function openPage(viewport: Viewport, platform = "MacIntel", idleMs?: number): Promise<void> {
    page = await (await browser.createBrowserContext()).newPage();
    page.setDefaultTimeout(10_000);
    problems = [];
    page.on("pageerror", (error) => problems.push(String(error)));
    await page.exposeFunction("reportViolation", (what: string) => problems.push(`CSP: ${what}`));
    await page.evaluateOnNewDocument(
      REPORT_VIOLATIONS,
    );
    await page.setViewport(viewport);
    await page.setUserAgent({ platform });
    if (viewport.hasTouch) await page.evaluateOnNewDocument(FAKE_KEYBOARD);
    if (idleMs) await page.evaluateOnNewDocument(`globalThis.herdrIdleMs = ${idleMs}`);
    await page.goto(bridge.url);
  }

  const answered = new WeakSet<Attach>();
  /** つなぐ頼みを待って、core の代わりに答える。最初の画面を写し終えるまで待つ。 */
  async function accept(address: string): Promise<number> {
    const attach = await until(() => line.attaches.find((attach) => attach.terminal === address && !answered.has(attach)));
    answered.add(attach);
    attach.accept();
    line.data(attach.channel, "$ ");
    await until(() => line.credit(attach.channel) > 0);
    return attach.channel;
  }

  const rectOf = (selector: string) =>
    page.$eval(selector, (node) => node.getBoundingClientRect().toJSON() as Record<"x" | "y" | "width" | "height", number>);

  async function choose(address: string): Promise<number> {
    await page.locator(`[data-address="${address}"]`).click();
    return accept(address);
  }

  test("一覧から選んだ端末が写り、打った文字が届く", async () => {
    await openPage(DEVICES.desktop);
    const channel = await choose("t1");
    await page.waitForFunction('document.querySelector(".xterm-rows").textContent.startsWith("$")');
    await page.keyboard.type("ls");
    await until(() => line.typed(channel) === "ls");
  });

  test.each([DEVICES.ipad, DEVICES.desktop])("端末を選んでも、写す場所の大きさは変わらない（幅 $width）", async (viewport) => {
    await openPage(viewport);
    await page.waitForSelector('[data-address="t1"]');
    const before = await rectOf(".stage");
    await choose("t1");
    expect(await rectOf(".stage")).toEqual(before);
  });

  /** 購読の代わり。headless の Chrome は、プッシュサービスにつながらない。 */
  const FAKE_PUSH = `(() => {
    let current = null;
    const subscribe = async ({ applicationServerKey }) => (current = {
      options: { applicationServerKey: applicationServerKey.buffer },
      unsubscribe: async () => ((current = null), true),
      toJSON: () => ({ endpoint: "https://web.push.apple.com/test", keys: { p256dh: "p", auth: "a" } }),
    });
    const registration = { pushManager: { getSubscription: async () => current, subscribe } };
    const worker = Object.assign(new EventTarget(), { register: async () => registration, getRegistration: async () => registration, ready: Promise.resolve(registration) });
    Object.defineProperty(navigator, "serviceWorker", { value: worker });
    globalThis.PushManager ??= class {};
    globalThis.Notification = { permission: "default", requestPermission: async () => "granted" };
  })()`;

  test.each(["desktop", "iphone"] as const)("通知をオンにでき、届かなくなっていればオフに戻る。通知を押すと窓を閉じ、フォーカスを返さない（%s）", async (device) => {
    await openPage(DEVICES[device]);
    await page.evaluateOnNewDocument(FAKE_PUSH);
    const publicKey = `B${"A".repeat(86)}`;
    let settings: object | null = null;
    const asked: string[] = [];
    await page.setRequestInterception(true);
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (!path.startsWith("/api/push")) return void request.continue();
      asked.push(path);
      if (path === "/api/push/save") {
        const { blocked, done } = JSON.parse(request.postData() ?? "{}");
        settings = { blocked, done };
      } else if (path === "/api/push/test") settings = null;
      void request.respond({ contentType: "application/json", body: JSON.stringify({ publicKey, settings }) });
    });
    await page.reload();
    await page.locator("::-p-aria(Settings)").click();
    await page.locator(".settings-nav ::-p-text(Notices)").click();
    expect(await page.$eval(".settings-pane", (pane) => pane.getAttribute("aria-label"))).toBe("Notices");
    await page.locator(".push-settings ::-p-text(Turn on)").click();
    await page.waitForSelector(".push-settings [role=switch]");
    expect(await page.$$eval(".push-settings [role=switch]", (nodes) => nodes.map((node) => (node as HTMLInputElement).checked))).toEqual([true, false]);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `push-on-${device}.png`) });

    await page.locator(".push-settings ::-p-text(Send a test)").click();
    await page.waitForFunction('document.querySelector(".push-settings [role=status]")?.textContent.includes("no longer works")');
    await page.waitForSelector(".push-settings .enable");
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `push-expired-${device}.png`) });
    expect(asked).toEqual(["/api/push", "/api/push/save", "/api/push/test"]);

    await page.evaluate(`navigator.serviceWorker.dispatchEvent(new MessageEvent("message", { data: { kind: "push", machine: "box", address: "t1" } }))`);
    await accept("t1");
    expect(await page.$(".settings")).toBeNull();
    expect(await page.evaluate(FOCUSED)).not.toBe("Settings");
  });

  test("登録のない手元のサーバーで、設定から「すべて外す」を押しても、外せなかったと出るだけで、閉じれば端末を使い続けられる", async () => {
    await openPage(DEVICES.desktop);
    await page.locator("::-p-aria(Settings)").click();
    await page.waitForFunction('document.querySelector(".settings")?.innerText.includes("No browsers are registered here.")');
    for (const button of [".settings .remove-all", ".settings .unregister-ask .all"]) {
      await page.waitForFunction("document.getAnimations().length === 0");
      await page.locator(button).click();
    }
    await page.waitForFunction('document.body.innerText.includes("unclear whether it was removed")');
    expect(page.url()).toBe(bridge.url);
    await page.keyboard.press("Escape");
    await page.waitForFunction('!document.querySelector(".settings")');
    const channel = await choose("t1");
    await page.keyboard.type("ls");
    await until(() => line.typed(channel) === "ls");
  });

  test("設定で端末の文字を大きくすると、すぐに描き直して入る文字数を core に伝え、開き直しても続く", async () => {
    await openPage(DEVICES.desktop);
    // core は、頼まれた大きさに合わせる。合っているときだけ、画面の大きさが変わったら伝え直す。
    const fitted = async () => {
      const attach = await until(() => line.attaches.find((attach) => attach.terminal === "t1" && !answered.has(attach)));
      answered.add(attach);
      attach.accept({ cols: attach.cols, rows: attach.rows });
      line.data(attach.channel, "$ ");
      return attach;
    };
    await page.locator('[data-address="t1"]').click();
    const first = await fitted();
    await page.locator("::-p-aria(Settings)").click();
    await page.locator(".settings-nav ::-p-text(Text size)").click();
    await page.locator("::-p-aria(Larger)").click();
    await page.waitForFunction('document.querySelector(".text-size output")?.textContent === "14 px"');
    // 大きい文字では、同じ広さに入る文字が減る。選んで使っている端末なので、つなぎ直さずに大きさを伝える。
    // この偽の core は、伝えた大きさに変えたと知らせ返さないので、1 回だけ確かめる。
    const second = await until(() => line.frames.find((frame) => frame.channel === first.channel && frame.kind === "resize"));
    if (second?.kind !== "resize") throw new Error("not a resize");
    expect(second.cols).toBeLessThan(first.cols);
    expect(second.rows).toBeLessThan(first.rows);
    expect(await page.evaluate('localStorage.getItem("herdr-web-app.text-size")')).toBe("14");

    await page.reload();
    expect((await fitted()).cols).toBe(second.cols);
    await page.locator("::-p-aria(Settings)").click();
    await page.locator(".settings-nav ::-p-text(Text size)").click();
    await page.waitForFunction('document.querySelector(".text-size output")?.textContent === "14 px"');
    await page.locator("::-p-text(Reset to 13 px)").click();
    await page.waitForFunction('document.querySelector(".text-size output")?.textContent === "13 px"');
    expect(await page.evaluate('localStorage.getItem("herdr-web-app.text-size")')).toBeNull();
  });

  test("設定の About に版と、GitHub の Releases を新しいタブで開くリンクがある", async () => {
    await openPage(DEVICES.iphone);
    await page.locator("::-p-aria(Settings)").click();
    await page.locator(".settings-nav ::-p-text(About)").click();
    await page.waitForSelector(".about-version");
    expect(await page.$eval(".about-version", (node) => node.textContent)).toBe(`Version ${APP_VERSION}`);
    const link = await page.$eval(".settings-pane a", (node) => [node.getAttribute("href"), node.getAttribute("target"), node.getAttribute("rel")]);
    expect(link).toEqual(["https://github.com/QwerTayu/herdr-web-app/releases", "_blank", "noopener noreferrer"]);
  });

  describe("Feedback", () => {
    let folder: string;
    beforeAll(() => {
      folder = mkdtempSync(join(tmpdir(), "herdr-feedback-"));
      writeFileSync(join(folder, "shot.png"), makePng(40, 30, noise));
      writeFileSync(join(folder, "notes.txt"), "not an image");
      // 画面が作り直した画像と同じ形の名前の、画像でないもの。
      writeFileSync(join(folder, "image-1.png"), "not an image either");
    });
    afterAll(() => rmSync(folder, { recursive: true, force: true }));

    /** Hub に送ったフォームの中身を覚え、Hub の代わりに `status` と `body` で答える。 */
    async function answerFeedback(status: number, body = ""): Promise<() => Promise<unknown>> {
      await page.evaluateOnNewDocument(`
        const realFetch = window.fetch;
        window.__feedback = [];
        window.fetch = (url, init) => {
          if (url === "/api/feedback" && init?.body instanceof FormData) {
            window.__feedback.push([...init.body.entries()].map(([name, value]) =>
              typeof value === "string" ? [name, value] : [name, value.type, value.size]));
          }
          return realFetch(url, init);
        };
      `);
      await page.setRequestInterception(true);
      page.on("request", (request) => {
        if (request.url().endsWith("/api/feedback")) void request.respond({ status, contentType: "application/json", body });
        else void request.continue();
      });
      return () => page.evaluate("window.__feedback");
    }

    /** Hub の代わりに、/api/feedback の答えを、返した関数を呼ぶまで待たせる。 */
    async function holdFeedback(): Promise<(status: number) => Promise<void>> {
      const held: HTTPRequest[] = [];
      await page.setRequestInterception(true);
      page.on("request", (request) => {
        if (request.url().endsWith("/api/feedback")) held.push(request);
        else void request.continue();
      });
      return async (status) => {
        const request = await until(() => held.shift());
        await request.respond({ status, contentType: "application/json", body: "" });
      };
    }

    async function showFeedback() {
      await page.locator("::-p-aria(Settings)").click();
      await page.locator(".settings-nav ::-p-text(Feedback)").click();
      await page.waitForSelector(".feedback textarea");
    }

    async function openFeedback(viewport: Viewport, status = 204, body = "") {
      await openPage(viewport);
      const sent = await answerFeedback(status, body);
      await page.reload();
      await showFeedback();
      return sent;
    }

    const feedbackText = () => page.$eval(".feedback textarea", (node) => (node as HTMLTextAreaElement).value);

    test("文と画像と、添えることにした版を送ると、欄を空にしてお礼を出す。画像でないものは添えない", async () => {
      const sent = await openFeedback(DEVICES.desktop);
      await page.type(".feedback textarea", "パネルが切れる");
      for (const file of ["shot.png", "notes.txt"]) {
        const [chooser] = await Promise.all([page.waitForFileChooser(), page.locator("::-p-text(Add image)").click()]);
        await chooser.accept([join(folder, file)]);
      }
      await page.waitForSelector(".feedback-image img");
      await page.waitForFunction('document.querySelector(".feedback")?.innerText.includes("Only images can be attached.")');
      expect(await page.$$eval(".feedback-image", (nodes) => nodes.length)).toBe(1);
      // テストの Chrome は HeadlessChrome と名乗るので、種類は決めずに、画面に出したものと送ったものを比べる。
      const details = await page.$eval(".feedback-details", (node) => node.textContent ?? "");
      const [, browserLabel = "", screenSize = ""] = /^Version [^ ]+ · (.+) · (\d+×\d+)$/.exec(details) ?? [];
      expect(details.startsWith(`Version ${APP_VERSION} · `)).toBe(true);

      await page.locator(".feedback .go").click();
      await page.waitForFunction('document.querySelector(".feedback")?.innerText.includes("Sent. Thank you.")');
      const [form] = (await sent()) as [unknown[]][];
      expect(form?.map((entry) => entry.slice(0, 2))).toEqual([
        ["text", "パネルが切れる"],
        ["version", APP_VERSION],
        ["browser", browserLabel],
        ["screen", screenSize],
        ["image", "image/png"],
      ]);
      expect(await page.$eval(".feedback textarea", (node) => (node as HTMLTextAreaElement).value)).toBe("");
      expect(await page.$(".feedback-image")).toBeNull();
    });

    test("画像でないものは、作り直した画像と同じ形の名前でも添えない", async () => {
      await openFeedback(DEVICES.desktop);
      const [chooser] = await Promise.all([page.waitForFileChooser(), page.locator("::-p-text(Add image)").click()]);
      await chooser.accept([join(folder, "image-1.png")]);
      await page.waitForSelector(".feedback-image, .feedback .problem");
      expect(await page.$(".feedback-image")).toBeNull();
      expect(await page.$eval(".feedback .problem", (node) => node.textContent)).toBe("Only images can be attached.");
    });

    test("Hub が形を読めなかったときは、届かなかったとは言わず、書いた文を残す", async () => {
      await openFeedback(DEVICES.desktop, 400, JSON.stringify({ reason: "badRequest" }));
      await page.type(".feedback textarea", "keep me");
      await page.locator(".feedback .go").click();
      await page.waitForSelector(".feedback-send .problem");
      expect(await page.$eval(".feedback-send .problem", (node) => node.textContent)).toBe("The Hub couldn't read this feedback.");
      expect(await page.$eval(".feedback textarea", (node) => (node as HTMLTextAreaElement).value)).toBe("keep me");
    });

    test("送る間に区画を移って戻っても、Send は押せないまま。送り終えたら欄を空にしてお礼を出す", async () => {
      await openPage(DEVICES.desktop);
      const answer = await holdFeedback();
      await showFeedback();
      await page.type(".feedback textarea", "once");
      await page.locator(".feedback .go").click();
      await page.waitForFunction('document.querySelector(".feedback .go")?.textContent === "Sending…"');
      await page.locator(".settings-nav ::-p-text(About)").click();
      await page.locator(".settings-nav ::-p-text(Feedback)").click();
      await page.waitForSelector(".feedback textarea");
      expect(await page.$eval(".feedback .go", (node) => [(node as HTMLButtonElement).disabled, node.textContent])).toEqual([true, "Sending…"]);
      expect(await page.$eval(".feedback textarea", (node) => (node as HTMLTextAreaElement).disabled)).toBe(true);
      await answer(204);
      await page.waitForFunction('document.querySelector(".feedback")?.innerText.includes("Sent. Thank you.")');
      expect(await feedbackText()).toBe("");
    });

    test("登録がなくなったら、書きかけと添えた画像を捨てる。登録し直して開いても残っていない", async () => {
      await openPage(DEVICES.desktop);
      await showFeedback();
      await page.type(".feedback textarea", "private");
      const [chooser] = await Promise.all([page.waitForFileChooser(), page.locator("::-p-text(Add image)").click()]);
      await chooser.accept([join(folder, "shot.png")]);
      const image = await page.waitForSelector(".feedback-image img");
      const url = await image?.evaluate((node) => (node as HTMLImageElement).src);
      // ほかのタブで、このブラウザの登録を外してから、登録し直した。
      await page.evaluate('new BroadcastChannel("herdr-web-app").postMessage({ kind: "registrationNeeded" })');
      await page.waitForSelector(".registration");
      await page.evaluate('new BroadcastChannel("herdr-web-app").postMessage({ kind: "registered" })');
      await showFeedback();
      expect(await feedbackText()).toBe("");
      expect(await page.$(".feedback-image")).toBeNull();
      const loads = (src: string) =>
        new Promise<string>((resolve) => {
          const probe = new Image();
          probe.onload = () => resolve("shown");
          probe.onerror = () => resolve("gone");
          probe.src = src;
        });
      expect(await page.evaluate(loads, url ?? "")).toBe("gone");
    });

    test("添えないことにすると、文だけを送る。書きかけは、窓を閉じて開き直しても残る", async () => {
      const sent = await openFeedback(DEVICES.iphone);
      await page.type(".feedback textarea", "ok");
      await page.locator(".feedback-about input").click();
      expect(await page.$(".feedback-details")).toBeNull();
      await page.keyboard.press("Escape");
      await page.locator("::-p-aria(Settings)").click();
      await page.locator(".settings-nav ::-p-text(Feedback)").click();
      expect(await page.$eval(".feedback textarea", (node) => (node as HTMLTextAreaElement).value)).toBe("ok");
      await page.locator(".feedback .go").click();
      await page.waitForFunction('document.querySelector(".feedback")?.innerText.includes("Sent. Thank you.")');
      expect(await sent()).toEqual([[["text", "ok"]]]);
    });

    test("Tab で、書く欄・画像・添えるか・送るを順に回り、窓の頭に戻る。隠れたファイルの欄では止まらない", async () => {
      await openFeedback(DEVICES.desktop);
      await page.type(".feedback textarea", "tab");
      const visited: string[] = [];
      for (let i = 0; i < 10; i++) {
        await page.keyboard.press("Tab");
        visited.push((await page.evaluate(FOCUSED)) as string);
      }
      expect(visited).toEqual(["Add image", "checkbox", "Send", "Close", "Browsers", "Notices", "Text size", "About", "Feedback", "textarea"]);
    });
  });

  test("設定の About のリンクにも、Tab で移れる", async () => {
    await openPage(DEVICES.desktop);
    await page.locator("::-p-aria(Settings)").click();
    await page.locator(".settings-nav ::-p-text(About)").click();
    await page.waitForSelector(".about-version");
    const visited: string[] = [];
    for (let i = 0; i < 8; i++) {
      await page.keyboard.press("Tab");
      visited.push((await page.evaluate(FOCUSED)) as string);
    }
    // 押した About のボタンから回る。
    expect(visited).toEqual(["Feedback", "What's new (GitHub releases)", "Close", "Browsers", "Notices", "Text size", "About", "Feedback"]);
  });

  test("Feedback: この Hub で送れないときは、書いた文を残してわけを出す", async () => {
    await openPage(DEVICES.desktop);
    await page.locator("::-p-aria(Settings)").click();
    await page.locator(".settings-nav ::-p-text(Feedback)").click();
    await page.type(".feedback textarea", "keep me");
    await page.locator(".feedback .go").click();
    await page.waitForFunction('document.querySelector(".feedback")?.innerText.includes("Feedback isn\'t set up on this Hub.")');
    expect(await page.$eval(".feedback textarea", (node) => (node as HTMLTextAreaElement).value)).toBe("keep me");
  });

  test.each([DEVICES.desktop, DEVICES.iphone])("一覧の終わりに、ビルドに埋め込んだ版を出す（幅 $width）", async (viewport) => {
    await openPage(viewport);
    await page.waitForSelector(".list .version");
    expect(await page.$eval(".list .version", (node) => node.textContent)).toBe(`v${APP_VERSION}`);
  });

  test.each([
    ["desktop", DEVICES.desktop],
    ["iphone", DEVICES.iphone],
  ] as const)("Settings のボタンは、一覧の見出しの題のすぐ右にあり、押すと窓が開き、閉じるとボタンに戻る（%s）", async (name, viewport) => {
    await openPage(viewport);
    await page.waitForSelector('[data-address="t1"]');
    const opener = '::-p-aria([name="Settings"][role="button"])';
    const place = await page.$eval(opener, (node) => {
      const title = node.previousElementSibling;
      const [button, heading] = [node, title].map((one) => one?.getBoundingClientRect());
      return {
        header: node.parentElement?.matches(".list > header") ?? false,
        title: title?.textContent,
        text: node.textContent,
        tip: node.getAttribute("title"),
        gap: (button?.left ?? 0) - (heading?.right ?? 0),
        sameRow: Math.abs((button?.top ?? 0) + (button?.height ?? 0) / 2 - (heading?.top ?? 0) - (heading?.height ?? 0) / 2) < 2,
        height: button?.height,
      };
    });
    expect(place).toMatchObject({ header: true, title: "Herdr", text: "", tip: "Settings", sameRow: true });
    expect(place.gap).toBeGreaterThanOrEqual(0);
    expect(place.gap).toBeLessThan(8);
    expect(place.height).toBeGreaterThanOrEqual(44);
    // 一覧の終わりには、もう出さない。
    expect(await page.$$eval(".list .scroll .settings-open", (nodes) => nodes.length)).toBe(0);
    if (SHOTS) {
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: join(SHOTS, `settings-header-${name}.png`) as `${string}.png`, clip: await rectOf(".list > .bar") });
    }

    await page.locator(opener).click();
    await page.waitForSelector('.settings[role="dialog"]');
    await page.keyboard.press("Escape");
    await page.waitForFunction('!document.querySelector(".settings")');
    expect(await page.evaluate(FOCUSED)).toBe("Settings");
  });

  test("「すべてのブラウザの登録を外す」を素早く 2 回押しても、確かめを飛ばして外さない", async () => {
    // 確かめは「すべて外す」のボタンの場所に出る。
    await openPage(DEVICES.iphone);
    await page.waitForSelector('[data-address="t2"]');
    await page.locator("::-p-aria(Settings)").click();
    await page.waitForSelector(".settings .remove-all");
    const posts: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST") posts.push(new URL(request.url()).pathname);
    });
    const { x, y, width, height } = await rectOf(".settings .remove-all");
    const tap = () => page.touchscreen.tap(x + width * 0.9, y + height / 2);
    await tap();
    await tap();
    await page.waitForFunction('document.querySelector(".unregister-ask") && document.getAnimations().length === 0');
    expect(posts).toEqual([]);
    const confirm = await rectOf(".settings .unregister-ask .all");
    await page.touchscreen.tap(confirm.x + confirm.width / 2, confirm.y + confirm.height / 2);
    await until(() => posts.length > 0);
    expect(posts).toEqual(["/api/unregister-all"]);
  });

  test("端末を選ぶまで、Tab で見えない端末に入らない", async () => {
    await openPage(DEVICES.desktop);
    await page.waitForSelector('[data-address="t2"]');
    const visited = async (): Promise<string[]> => {
      const places: string[] = [];
      for (let i = 0; i < 8; i++) {
        await page.keyboard.press("Tab");
        places.push((await page.evaluate("document.activeElement.dataset.address ?? document.activeElement.className")) as string);
      }
      return places;
    };
    const before = await visited();
    expect(before).toContain("t2");
    expect(before).not.toContain("xterm-helper-textarea");

    const channel = await choose("t1");
    await page.keyboard.press("Tab");
    await until(() => line.typed(channel) === "\t");
    await page.goBack();
    // 見えなくなった端末から、フォーカスが外れる。
    await page.waitForFunction("document.activeElement === document.body");
    expect(await visited()).not.toContain("xterm-helper-textarea");
  });

  test.each([
    { encoding: "SGR", mode: "\x1b[?1003h\x1b[?1006h", click: "\x1b[<0;", move: "\x1b[<35;" },
    { encoding: "古い形", mode: "\x1b[?1003h", click: "\x1b[M ", move: "\x1b[MC" },
  ])("フォーカスのない端末の上をマウスが通っても、動きを報告しない（$encoding）", async ({ mode, click, move }) => {
    await openPage(DEVICES.desktop);
    const channel = await choose("t1");
    await page.evaluate("document.activeElement.blur()");
    line.data(channel, `${mode}ready`);
    await page.waitForFunction('document.querySelector(".xterm-rows").textContent.includes("ready")');
    await page.mouse.move(500, 200);
    await page.mouse.move(700, 300, { steps: 5 });
    // 届いた順に並ぶので、最初が押した報告なら、その前の動きは届いていない。
    await page.mouse.click(700, 300);
    const first = await until(() => line.typed(channel));
    expect(first.slice(0, click.length)).toBe(click);

    await page.mouse.move(600, 250);
    await until(() => line.typed(channel).includes(move));
  });

  test.each([
    { program: "マウスなし", mode: "\x1b[?1049h", up: "\x1b[A", down: "\x1b[B" },
    { program: "マウスあり", mode: "\x1b[?1049h\x1b[?1000h\x1b[?1006h", up: "\x1b[<64;", down: "\x1b[<65;" },
  ])("全画面のプログラムを指でなぞると、指の動いた行数だけ動く（$program）", async ({ mode, up, down }) => {
    await openPage(DEVICES.iphone);
    const channel = await choose("t1");
    line.data(channel, `${mode}ready`);
    await page.waitForFunction('document.querySelector(".xterm-rows").textContent.includes("ready")');
    const { height } = await rectOf(".xterm");
    const rowHeight = height / (line.attaches[0]?.rows ?? 0);

    /** `step` ピクセルずつ、`rows` 行分なぞる。 */
    const drag = async (from: number, rows: number, step: number) => {
      const distance = rows * rowHeight;
      const steps = Math.ceil(Math.abs(distance) / step);
      await page.touchscreen.touchStart(150, from);
      for (let i = 1; i <= steps; i++) await page.touchscreen.touchMove(150, from + (distance * i) / steps);
      await page.touchscreen.touchEnd();
    };
    const count = (part: string) => line.typed(channel).split(part).length - 1;
    // 半行を足して、端数の丸めで 1 行ずれないようにする。
    await drag(600, -8.5, 5);
    await until(() => count(down) >= 8);
    await drag(600, -20.5, 80);
    await until(() => count(down) >= 28);
    await drag(200, 8.5, 20);
    await until(() => count(up) >= 8);
    expect([count(up), count(down)]).toEqual([8, 28]);
  });

  test.each([
    { program: "マウスなし", mode: "\x1b[?1049h", up: "\x1b[A", down: "\x1b[B" },
    { program: "マウスあり", mode: "\x1b[?1049h\x1b[?1000h\x1b[?1006h", up: "\x1b[<64;", down: "\x1b[<65;" },
  ])("全画面のプログラムは、ホイールの 1 目盛りで 3 行動き、タッチパッドでは今までどおり動く（$program）", async ({ mode, up, down }) => {
    await openPage(DEVICES.desktop);
    const channel = await choose("t1");
    line.data(channel, `${mode}ready`);
    await page.waitForFunction('document.querySelector(".xterm-rows").textContent.includes("ready")');
    const { height } = await rectOf(".xterm-screen");
    const rowHeight = height / (line.attaches[0]?.rows ?? 0);
    const count = (part: string) => line.typed(channel).split(part).length - 1;
    await page.mouse.move(...(await center(".xterm-screen")));
    // タッチパッドの小さな動きは、今までどおり、動いた距離の 3 割だけ進む。2.5 行進むだけの距離を、10 ピクセルずつ送る。
    const steps = Math.round((2.5 * rowHeight) / 0.3 / 10);
    for (let i = 0; i < steps; i++) await page.mouse.wheel({ deltaY: -10 });
    await until(() => count(up) >= 2);
    // Windows のホイールの 1 目盛り。
    await page.mouse.wheel({ deltaY: 100 });
    await until(() => count(down) > 0);
    await pause(200);
    expect([count(up), count(down)]).toEqual([2, 3]);
  });

  test("マウスを使うプログラムには、横のホイールと Shift を押したホイールが、動いた桁の数だけ横の報告で届く", async () => {
    await openPage(DEVICES.desktop);
    const channel = await choose("t1");
    const { width } = await rectOf(".xterm-screen");
    const cell = width / (line.attaches[0]?.cols ?? 0);
    const count = (part: string) => line.typed(channel).split(part).length - 1;
    await page.mouse.move(...(await center(".xterm-screen")));
    // マウスを頼んでいない全画面のプログラムには、横の動きを伝えない。
    line.data(channel, "\x1b[?1049hready");
    await page.waitForFunction('document.querySelector(".xterm-rows").textContent.includes("ready")');
    await page.mouse.wheel({ deltaX: 100 });
    await pause(200);
    expect(line.typed(channel)).toBe("");

    line.data(channel, "\x1b[?1000h\x1b[?1006hmouse");
    await page.waitForFunction('document.querySelector(".xterm-rows").textContent.includes("mouse")');
    // タッチパッドは少し縦にもぶれる。66 は左、67 は右。
    for (let i = 0; i < 10; i++) await page.mouse.wheel({ deltaX: cell / 2 + 0.1, deltaY: 1 });
    await until(() => count("\x1b[<67;") >= 5);
    await page.keyboard.down("Shift");
    await page.mouse.wheel({ deltaY: -(3 * cell + 1) });
    await page.keyboard.up("Shift");
    await until(() => count("\x1b[<66;") >= 3);
    await pause(200);
    expect(line.typed(channel).match(/\x1b\[<\d+;/g)).toEqual([...Array(5).fill("\x1b[<67;"), ...Array(3).fill("\x1b[<66;")]);
  });

  test("Shift を押して回すと、少し横にぶれても、大きく動いた向きに動く。動きのないイベントをはさんでも、端数を失わない", async () => {
    await openPage(DEVICES.desktop);
    const channel = await choose("t1");
    line.data(channel, "\x1b[?1049h\x1b[?1000h\x1b[?1006hready");
    await page.waitForFunction('document.querySelector(".xterm-rows").textContent.includes("ready")');
    const cell = (await rectOf(".xterm-screen")).width / (line.attaches[0]?.cols ?? 0);
    await page.mouse.move(...(await center(".xterm-screen")));
    await page.keyboard.down("Shift");
    await page.mouse.wheel({ deltaX: 1, deltaY: -2.5 * cell });
    await page.mouse.wheel({ deltaX: 0, deltaY: 0 });
    await page.mouse.wheel({ deltaX: 1, deltaY: -0.6 * cell });
    await page.keyboard.up("Shift");
    await until(() => line.typed(channel) !== "");
    await pause(200);
    // 66 は左。2.5 桁と 0.6 桁で 3 桁。
    expect(line.typed(channel).match(/\x1b\[<\d+;/g)).toEqual(Array(3).fill("\x1b[<66;"));
  });

  describe("端末の大きさが 0 の間に動かしても、何も送らずに止まらず、戻ってからは端数の続きから動く", () => {
    async function openMouse(viewport: Viewport) {
      await openPage(viewport);
      const channel = await choose("t1");
      line.data(channel, "\x1b[?1049h\x1b[?1000h\x1b[?1006hready");
      await page.waitForFunction('document.querySelector(".xterm-rows").textContent.includes("ready")');
      const { width, height } = await rectOf(".xterm-screen");
      const { cols, rows } = line.attaches[0] ?? { cols: 0, rows: 0 };
      return { codes: () => line.typed(channel).match(/\x1b\[<\d+;/g) ?? [], cell: width / cols, row: height / rows };
    }
    /** 端末の幅か高さを 0 にして `act` をし、戻す。 */
    async function whileZero(side: "width" | "height", act: () => Promise<unknown>): Promise<void> {
      const resize = (to: string) => page.$eval(".xterm-screen", (screen, side, to) => (screen as HTMLElement).style.setProperty(side, to), side, to);
      const before = (await rectOf(".xterm-screen"))[side];
      await resize("0px");
      await act();
      await resize(`${before}px`);
    }

    test("横のホイール", async () => {
      const { codes, cell } = await openMouse(DEVICES.desktop);
      await page.mouse.move(...(await center(".xterm-screen")));
      await page.mouse.wheel({ deltaX: 1.6 * cell });
      await until(() => codes().length > 0);
      await whileZero("width", () => page.mouse.wheel({ deltaX: 5 * cell }));
      await page.mouse.wheel({ deltaX: 0.6 * cell });
      await until(() => codes().length > 1);
      await pause(200);
      expect(codes()).toEqual(Array(2).fill("\x1b[<67;"));
    });

    test.each([
      { way: "横", side: "width", code: "\x1b[<67;", step: [-1, 0] },
      { way: "縦", side: "height", code: "\x1b[<65;", step: [0, -1] },
    ] as const)("指のなぞり（$way）", async ({ side, code, step: [x, y] }) => {
      const { codes, cell, row } = await openMouse(DEVICES.iphone);
      const moveTo = (steps: number) => page.touchscreen.touchMove(300 + steps * x * cell, 400 + steps * y * row);
      await page.touchscreen.touchStart(300, 400);
      await moveTo(2.6);
      await until(() => codes().length > 1);
      await whileZero(side, () => moveTo(5));
      await moveTo(5.6);
      await page.touchscreen.touchEnd();
      await until(() => codes().length > 2);
      await pause(200);
      expect(codes()).toEqual(Array(3).fill(code));
    });
  });

  test("指で横になぞると、マウスを使うプログラムに横の報告だけが届く。始めに縦なら、途中で横に動いても縦のまま", async () => {
    await openPage(DEVICES.iphone);
    const channel = await choose("t1");
    line.data(channel, "\x1b[?1049h\x1b[?1000h\x1b[?1006hready");
    await page.waitForFunction('document.querySelector(".xterm-rows").textContent.includes("ready")');
    const { width } = await rectOf(".xterm-screen");
    const cell = width / (line.attaches[0]?.cols ?? 0);
    const codes = () => [...new Set(line.typed(channel).match(/\x1b\[<\d+;/g))];
    await page.touchscreen.touchStart(300, 300);
    for (let i = 1; i <= 10; i++) await page.touchscreen.touchMove(300 - i * 15, 300 + i * 4);
    await page.touchscreen.touchEnd();
    await until(() => line.typed(channel).split("\x1b[<67;").length - 1 >= Math.floor(150 / cell));
    expect(codes()).toEqual(["\x1b[<67;"]);
    await page.touchscreen.touchStart(200, 400);
    for (let i = 1; i <= 5; i++) await page.touchscreen.touchMove(200, 400 - i * 20);
    for (let i = 1; i <= 5; i++) await page.touchscreen.touchMove(200 + i * 20, 300);
    await page.touchscreen.touchEnd();
    await until(() => codes().length > 1);
    await pause(200);
    expect(codes()).toEqual(["\x1b[<67;", "\x1b[<65;"]);
  });

  test("指でなぞると、始めに少しほかの向きにぶれても、始めの場所から動いた桁か行の数だけ届く", async () => {
    await openPage(DEVICES.iphone);
    const channel = await choose("t1");
    line.data(channel, "\x1b[?1049h\x1b[?1000h\x1b[?1006hready");
    await page.waitForFunction('document.querySelector(".xterm-rows").textContent.includes("ready")');
    const { width, height } = await rectOf(".xterm-screen");
    const cell = width / (line.attaches[0]?.cols ?? 0);
    const row = height / (line.attaches[0]?.rows ?? 0);
    const codes = () => line.typed(channel).match(/\x1b\[<\d+;/g) ?? [];
    // 10px に足りない縦のぶれは、行の高さの半分を超える。
    await traceFinger(page, ".xterm-screen", [[300, 300], [297, 291], [300 - 2.7 * cell, 291]]);
    await until(() => codes().length > 0);
    await pause(200);
    expect(codes()).toEqual(Array(2).fill("\x1b[<67;"));

    // 少しずつ動かしても、向きが決まるまでの 10px を失わない。
    await traceFinger(page, ".xterm-screen", Array.from({ length: 12 }, (_, i) => [300 - (i / 2) * cell, 300] as const));
    await until(() => codes().length > 2);
    await pause(200);
    expect(codes()).toEqual(Array(7).fill("\x1b[<67;"));
    await traceFinger(page, ".xterm-screen", Array.from({ length: 10 }, (_, i) => [300, 300 - (i / 2) * row] as const));
    await until(() => codes().length > 7);
    await pause(200);
    expect(codes().slice(7)).toEqual(Array(4).fill("\x1b[<65;"));
  });

  test.each([
    { unit: "マス", mode: "", edge: "1" },
    { unit: "ピクセル", mode: "\x1b[?1016h", edge: "0" },
  ])("横になぞる指が端末の外に出ても、端末の端の場所で、横の報告が届く。場所は整数（$unit）", async ({ mode, edge }) => {
    await openPage(DEVICES.ipad);
    const channel = await choose("t1");
    line.data(channel, `\x1b[?1049h\x1b[?1000h\x1b[?1006h${mode}ready`);
    await page.waitForFunction('document.querySelector(".xterm-rows").textContent.includes("ready")');
    const box = await rectOf(".xterm-screen");
    const cell = box.width / (line.attaches[0]?.cols ?? 0);
    const [x, y] = [box.x + 3.3 * cell, box.y + 100.4];
    // 一覧が左にあるので、端末の外も画面の中。
    expect(box.x).toBeGreaterThan(8 * cell);
    // puppeteer の touchscreen は、指の場所を整数に丸める。本物の指の場所には、小数がある。
    const cdp = await page.createCDPSession();
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    for (let i = 1; i <= 7; i++) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x - i * 1.5 * cell, y }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    const reports = () => line.typed(channel).split("M").slice(0, -1);
    await until(() => reports().length > 0);
    await pause(200);
    expect(reports().filter((report) => !/^\x1b\[<67;\d+;\d+$/.test(report))).toEqual([]);
    expect(reports()).toHaveLength(10);
    expect(reports().at(-1)?.split(";")[1]).toBe(edge);
  });

  test("マウスを使うプログラムには、Alt を押して回すと Alt の付いた報告が 3 つ届く", async () => {
    await openPage(DEVICES.desktop);
    const channel = await choose("t1");
    line.data(channel, "\x1b[?1049h\x1b[?1000h\x1b[?1006hready");
    await page.waitForFunction('document.querySelector(".xterm-rows").textContent.includes("ready")');
    await page.mouse.move(...(await center(".xterm-screen")));
    await page.keyboard.down("Alt");
    await page.mouse.wheel({ deltaY: 100 });
    await page.keyboard.up("Alt");
    await until(() => line.typed(channel).length > 0);
    await pause(200);
    // 65 は下へのホイール、8 を足すと Alt。
    expect(line.typed(channel).match(/\x1b\[<\d+;/g)).toEqual(["\x1b[<73;", "\x1b[<73;", "\x1b[<73;"]);
  });

  test("シェルでは、ホイールで端末の中を遡り、core には何も送らない", async () => {
    await openPage(DEVICES.desktop);
    const channel = await choose("t1");
    line.data(channel, Array.from({ length: 100 }, (_, i) => `\r\nline ${i}`).join(""));
    await page.waitForFunction('document.querySelector(".xterm-rows").textContent.includes("line 99")');
    await page.mouse.move(...(await center(".xterm-screen")));
    await page.mouse.wheel({ deltaY: -100 });
    await page.waitForFunction('!document.querySelector(".xterm-rows").textContent.includes("line 99")');
    await pause(200);
    expect(line.typed(channel)).toBe("");
  });

  describe("kitty の文字の印で置いた画像", () => {
    const mark = "\u{10eeee}\u0305";
    /** 1 行目に印を 2 つ、2 行目に文を出す。`after` は、印のすぐ右に続ける。 */
    async function openMarks(after = ""): Promise<void> {
      await openPage(DEVICES.desktop);
      const channel = await choose("t1");
      line.data(channel, `\x1b[2J\x1b[2Hsome words\x1b[H\x1b[38;5;42m${mark}\u0305${mark}\u030d\x1b[39m${after}`);
      await page.waitForSelector(".term-kitty");
    }
    /** 1 行目の、印の字形と、ほかのものが、見えているか。 */
    const visibility = () =>
      page.evaluate(() => {
        const spans = [...document.querySelectorAll(".xterm-rows > div:first-child > span")];
        const of = (marks: boolean) =>
          spans.filter((span) => span.textContent.includes("\u{10eeee}") === marks).map((span) => getComputedStyle(span).visibility);
        return { marks: of(true), others: of(false) };
      });

    test("印の字形だけを隠し、同じ行のカーソルと、背景色の付いた空白は見せる", async () => {
      await openMarks("\x1b[41m   \x1b[0m");
      expect(await page.$$eval(".xterm-rows > div:first-child > .xterm-cursor, .xterm-rows > div:first-child > .xterm-bg-1", (spans) => spans.length)).toBe(2);
      expect(await visibility()).toEqual({ marks: ["hidden"], others: ["visible", "visible"] });
    });

    test.each<[string, (at: (col: number, row: number) => readonly [number, number]) => Promise<unknown>]>([
      ["端末から離れて", () => page.evaluate("document.activeElement.blur()")],
      ["端末を押して", (at) => page.mouse.click(...at(20, 5))],
      ["文字を選んで", async (at) => {
        await page.mouse.move(...at(0, 1));
        await page.mouse.down();
        await page.mouse.move(...at(6, 1), { steps: 3 });
        await page.mouse.up();
      }],
      ["パスにマウスを重ねて", (at) => page.mouse.move(...at(6, 0))],
    ])("%s行が描き直されても、印の字形は隠れたまま", async (_, act) => {
      // カーソルのある行は、xterm があとで描き直して onRender を呼ぶ。カーソルは別の行に置く。
      await openMarks(" ./main.rs\x1b[4H");
      const box = await rectOf(".xterm-screen");
      const { cols, rows } = line.attaches[0] ?? { cols: 0, rows: 0 };
      await page.$eval(".xterm-rows > div:first-child > span", (span) => span.setAttribute("data-before", ""));
      await act((col, row) => [box.x + ((col + 0.5) * box.width) / cols, box.y + ((row + 0.5) * box.height) / rows]);
      await page.waitForFunction('!document.querySelector("[data-before]")');
      expect((await visibility()).marks).toEqual(["hidden"]);
    });
  });

  const TERMINAL = ".xterm-helper-textarea";
  const FIELD = ".write textarea";
  const SEND = ".card .enter";
  const PAD = ".pad";

  const key = (label: string) => `.keys [aria-label="${label}"]`;
  const center = async (selector: string) => {
    const { x, y, width, height } = await rectOf(selector);
    return [x + width / 2, y + height / 2] as const;
  };
  const tap = async (selector: string) => page.touchscreen.tap(...(await center(selector)));
  /** 帯のボタンを押す。見えていなければ、先にめくる。 */
  async function press(label: string): Promise<void> {
    const number = await page.$eval(key(label), (node) => {
      const pages = [...node.ownerDocument.querySelectorAll(".page")];
      return pages.findIndex((page) => page.contains(node as never)) + 1;
    });
    if (number === 1 || number === 2) await turnTo(number);
    await tap(key(label));
  }
  const isFocused = async (selector: string) => (await page.$(`${selector}:focus`)) !== null;
  const stateOf = (label: string, state: string) => page.$eval(key(label), (node, name) => node.getAttribute(name), state);
  const textIn = (selector: string) => page.$eval(selector, (field) => (field as unknown as { value: string }).value);
  const isShown = (selector: string) => page.$eval(selector, (node) => node.getClientRects().length > 0).catch(() => false);
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  /** めくれる幅は整数に丸められるので、1 ピクセル近くずれて止まることがある。 */
  const isTurned = async (number: 1 | 2) =>
    Math.abs((await rectOf(`.page:nth-child(${number})`)).x - (await rectOf(".pages")).x) < 1.5;
  const untilTurned = (number: 1 | 2, timeout = 10_000) => vi.waitUntil(() => isTurned(number), { timeout });

  /** 帯を横になぞって、めくる。指は、ボタンの上から動かし始める。 */
  async function turnTo(number: 1 | 2, tries = 3): Promise<void> {
    if (await isTurned(number)) return;
    const [x, y] = await center(key(number === 2 ? "Arrows" : "Paste"));
    const distance = (await rectOf(".pages")).width * (number === 2 ? -0.75 : 0.75);
    await page.touchscreen.touchStart(x, y);
    for (let i = 1; i <= 10; i++) await page.touchscreen.touchMove(x + (distance * i) / 10, y);
    await page.touchscreen.touchEnd();
    // CPU の足りないマシンでは、100 回に 1 回ほど、Chrome が元のページに戻す。
    if (tries > 1) await untilTurned(number, 3_000).catch(() => turnTo(number, tries - 1));
    else await untilTurned(number);
  }

  /** つなぎ直した先の core の、返事を待っているところまで進める。 */
  async function reconnectAfter(act: () => unknown): Promise<void> {
    const before = line;
    await act();
    await until(() => line !== before && line.attaches.length > 0);
  }
  const drop = () => reconnectAfter(() => bridge.dropAll());

  describe("端末の下の帯", () => {
    /** クリップボードに、読まれたときに決まる文字がある。 */
    const answerClipboard = (text: string) =>
      page.evaluate(`navigator.clipboard.read = async () => [new ClipboardItem({ "text/plain": new Blob([${text}], { type: "text/plain" }) })]`);

    /** 「貼り付け」を押したあと、クリップボードを読み終えるか断られるかを、テストが決める。 */
    const holdClipboard = () =>
      page.evaluate(
        `navigator.clipboard.read = () => new Promise((resolve, reject) => {
          const item = (text) => new ClipboardItem({ "text/plain": new Blob([text], { type: "text/plain" }) });
          window.clipboard = { resolve: (text) => resolve([item(text)]), reject };
        })`,
      );

    // 700 ピクセルからの iPad では、一覧が横に並ぶので、帯は画面より狭い。
    test.each([320, 330, 345, 346, 360, 375, 390, 393, 744, 768, 820, 1024])("幅 %d ピクセルで、どのボタンも 44 ピクセルの高さで、重ならず、文字もはみ出さず、めくるところで切れない", async (width) => {
      await openPage({ ...(width >= 700 ? DEVICES.ipad : DEVICES.iphone), width });
      await choose("t1");
      for (const number of [1, 2] as const) {
        if (number === 2) await turnTo(2);
        const buttons = await page.$$eval(`.page:nth-child(${number}) button, .fixed button`, (nodes) =>
          nodes.map((node) => {
            const { left, right, height } = node.getBoundingClientRect();
            const { scrollWidth, clientWidth } = node as unknown as { scrollWidth: number; clientWidth: number };
            // めくると、ページの左端が、めくるところの左端で止まる。その幅から右にはみ出す分は隠れ、見えている所を押すと右のボタンになる。
            // めくり終わる間際にも動いているので、同じときに測る。
            const from = node.closest(".page")?.getBoundingClientRect().left;
            const strip = node.ownerDocument.querySelector(".pages")?.getBoundingClientRect().width ?? 0;
            const hidden = from === undefined ? 0 : right - from - strip;
            return { name: node.getAttribute("aria-label"), left, right, height, overflows: scrollWidth > clientWidth, hidden };
          }),
        );
        expect(buttons).toHaveLength(number === 1 ? 10 : 9);
        // 0.1 ピクセルまでは、小数の誤差。
        expect(buttons.filter(({ hidden }) => hidden > 0.1).map(({ name }) => name)).toEqual([]);
        let edge = 0;
        for (const { name, left, right, height, overflows } of buttons) {
          expect({ name, height, overflows, apart: left >= edge }).toEqual({ name, height: 44, overflows: false, apart: true });
          edge = right;
        }
        expect(edge).toBeLessThanOrEqual(width);
      }
    });

    test.each(["出したまま", "出さずに"])("ソフトキーボードを%s横になぞると、めくれる。押したことにはならない", async (how) => {
      await openPage(DEVICES.iphone);
      const channel = await choose("t1");
      if (how === "出したまま") {
        await tap(".xterm-screen");
        await page.evaluate("showKeyboard(500, 60)");
      }
      await answerClipboard('"pasted by mistake"');
      const focused = await isFocused(TERMINAL);
      const before = await page.evaluate("JSON.stringify([history.length, history.state, scrollX, scrollY])");
      for (const number of [2, 1, 2] as const) await turnTo(number);
      expect(await isFocused(TERMINAL)).toBe(focused);
      expect(await page.evaluate("JSON.stringify([history.length, history.state, scrollX, scrollY])")).toBe(before);
      // 届いた順に並ぶので、次に押したものだけが届いていれば、なぞったことは送っていない。
      await press("Ctrl+D");
      await until(() => line.typed(channel) === "\x04");
      expect(await stateOf("Arrows", "aria-expanded")).toBe("false");
    });

    test("画面の左端から始めた指は、Safari に渡さずに、めくるか押すかにする", async () => {
      await openPage(DEVICES.iphone);
      const channel = await choose("t1");
      await page.evaluate(
        'addEventListener("touchstart", (event) => { window.taken = event.defaultPrevented; }, { passive: true })',
      );
      await turnTo(2);
      expect(await page.evaluate("taken")).toBe(false);
      // めくれ終わるまで、指はブラウザのもの。
      await pause(300);
      const [, y] = await center(key("Paste"));
      await answerClipboard("`active ${navigator.userActivation.isActive}`");
      // クリップボードは、人が押したその場でだけ読める。
      await page.touchscreen.tap(12, y);
      await until(() => line.typed(channel) === "active true");
      await page.touchscreen.touchStart(3, y);
      for (let x = 10; x <= 100; x += 10) await page.touchscreen.touchMove(x, y);
      await page.touchscreen.touchEnd();
      expect(await page.evaluate("taken")).toBe(true);
      await untilTurned(1);
      await page.touchscreen.tap(12, y);
      await until(() => line.typed(channel) === "active true\x1b");
      // 押してから、ボタンの外に指をずらして離した。
      await page.touchscreen.touchStart(12, y);
      await page.touchscreen.touchMove(12, y - 100);
      await page.touchscreen.touchEnd();
      await press("Tab");
      await until(() => line.typed(channel) === "active true\x1b\t");
    });

    test("帯のキーが、端末に届く。Ctrl と Alt は、次に打った 1 文字に付き、付くことがわかる", async () => {
      await openPage(DEVICES.iphone);
      const channel = await choose("t1");
      await tap(".xterm-screen");
      for (const label of ["Esc", "Tab", "Shift+Tab", "Ctrl+C", "Enter"]) await press(label);
      await until(() => line.typed(channel) === "\x1b\t\x1b[Z\x03\r");

      await press("Ctrl");
      await turnTo(2);
      await press("Alt");
      expect([await stateOf("Ctrl", "aria-pressed"), await stateOf("Alt", "aria-pressed")]).toEqual(["true", "true"]);
      expect(await page.$$eval(".dots [data-held=true]", (dots) => dots.length)).toBe(2);
      await page.keyboard.type("r");
      await until(() => line.typed(channel).endsWith("\r\x1b\x12"));
      expect([await stateOf("Ctrl", "aria-pressed"), await stateOf("Alt", "aria-pressed")]).toEqual(["false", "false"]);
    });

    test("帯の Shift+Enter は、PC の Shift+Enter と同じ \\x1b\\r を送る。Ctrl や Alt を押してあっても同じ", async () => {
      await openPage(DEVICES.iphone);
      const channel = await choose("t1");
      await tap(".xterm-screen");
      await press("Shift+Enter");
      await until(() => line.typed(channel) === "\x1b\r");
      await press("Ctrl");
      await press("Shift+Enter");
      await until(() => line.typed(channel) === "\x1b\r\x1b\r");
      expect(await stateOf("Ctrl", "aria-pressed")).toBe("false");
    });

    test("端末で変換中に押すと、決まった文字のあとに届く。フォーカスは端末に残る", async () => {
      await openPage(DEVICES.iphone);
      const channel = await choose("t1");
      await tap(".xterm-screen");
      const cdp = await page.createCDPSession();
      const compose = (text: string) =>
        cdp.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
      const sent = (expected: string) => until(() => line.typed(channel) === expected);

      await compose("にほん");
      await press("Enter");
      await sent("にほん\r");
      await compose("ご");
      await press("Ctrl");
      await until(async () => (await stateOf("Ctrl", "aria-pressed")) === "true");
      await page.keyboard.type("c");
      await sent("にほん\rご\x03");
      await compose("ぶ");
      await press("Arrows");
      await press("Up");
      await sent("にほん\rご\x03ぶ\x1b[A");
      await answerClipboard('"pasted"');
      await compose("て");
      await press("Paste");
      await sent("にほん\rご\x03ぶ\x1b[Aてpasted");
      expect(await isFocused(TERMINAL)).toBe(true);
    });

    test("端末で変換中に押してから、決まる前に別の端末に移ると、どちらにも送らない", async () => {
      await openPage(DEVICES.ipad);
      const first = await choose("t1");
      await tap(".xterm-screen");
      // 外付けキーボードの iPad は、端末から離れても戻っても、すぐには決めないことがある。
      await page.$eval(TERMINAL, (node) => node.dispatchEvent(new (node.ownerDocument as any).defaultView.CompositionEvent("compositionstart", { bubbles: true })));
      await press("Esc");
      await page.$eval('[data-address="t2"]', (node) => (node as unknown as { click(): void }).click());
      const second = await accept("t2");
      await pause(500);
      expect([line.typed(first), line.typed(second)]).toEqual(["", ""]);
    });

    test("切れている間は押せず、押してもソフトキーボードが閉じない", async () => {
      await openPage(DEVICES.iphone);
      await choose("t1");
      await tap(".xterm-screen");
      expect(await isFocused(TERMINAL)).toBe(true);
      await drop();
      const enabled = await page.$$eval(".keys button:not(:disabled)", (nodes) => nodes.map((node) => node.getAttribute("aria-label")));
      expect(enabled).toEqual(["Arrows", "Input", "Keyboard"]);
      await press("Ctrl+C");
      expect(await isFocused(TERMINAL)).toBe(true);

      const channel = await accept("t1");
      await press("Ctrl+C");
      await until(() => line.typed(channel) === "\x03");
    });

    test.each([
      ["フォーカスなし", null],
      ["Terminal", TERMINAL],
      ["Input", FIELD],
    ])("ほかのボタンは、フォーカスを変えない（%s）", async (_, focus) => {
      await openPage(DEVICES.iphone);
      await choose("t1");
      if (focus === TERMINAL) await tap(".xterm-screen");
      if (focus === FIELD) await press("Input");
      const expectKept = async (label: string) => {
        const kept = focus ? await isFocused(focus) : await page.evaluate("document.activeElement === document.body");
        expect({ label, kept }).toEqual({ label, kept: true });
      };
      // 入力欄を出している間、Enter は入力欄にある。
      const enter = focus === FIELD ? [] : ["Enter"];
      for (const label of ["Esc", "Ctrl", "Ctrl+C", "Tab", "Shift+Tab", "Arrows", "Up", "Left", "Down", "Right", ...enter, "Arrows"]) {
        await press(label);
        await expectKept(label);
      }
      await turnTo(2);
      await answerClipboard('"pasted"');
      for (const label of ["Paste", "Alt", "Ctrl+D", "Backspace"]) {
        await press(label);
        await expectKept(label);
      }
      // 鉛筆を押さなければ、入力欄は出ない。
      expect(await isShown(FIELD)).toBe(focus === FIELD);
    });

    describe("「矢印」", () => {
      test("開くと、続けて何度でも押せる。プログラムが頼んだ形で送る", async () => {
        await openPage(DEVICES.iphone);
        const channel = await choose("t1");
        expect(await stateOf("Arrows", "aria-expanded")).toBe("false");
        await press("Arrows");
        expect(await stateOf("Arrows", "aria-expanded")).toBe("true");
        for (const label of ["Down", "Down", "Up", "Enter", "Left"]) await press(label);
        await until(() => line.typed(channel) === "\x1b[B\x1b[B\x1b[A\r\x1b[D");
        line.data(channel, "\x1b[?1h");
        await until(() => line.credit(channel) >= 7);
        await press("Right");
        await until(() => line.typed(channel).endsWith("\x1b[D\x1bOC"));
      });

      test("書いている途中の入力欄を触ると、隠れていたところが見えるように、閉じる", async () => {
        await openPage(DEVICES.iphone);
        await choose("t1");
        await press("Input");
        await press("Arrows");
        expect([await isShown(PAD), await isFocused(FIELD)]).toEqual([true, true]);
        const { x, y } = await rectOf(FIELD);
        await page.touchscreen.tap(x + 20, y + 20);
        await until(async () => !(await isShown(PAD)));
      });

      test("次の描画が遅れても、開いてすぐ入力欄を触ると、閉じる", async () => {
        await openPage(DEVICES.iphone);
        await choose("t1");
        await press("Input");
        await turnTo(1);
        // 負荷で次の描画が遅れたときと同じに、requestAnimationFrame の呼び返しを止める。
        await page.evaluate("window.requestAnimationFrame = () => 0");
        await press("Arrows");
        expect([await isShown(PAD), await isFocused(FIELD)]).toEqual([true, true]);
        const { x, y } = await rectOf(FIELD);
        await page.touchscreen.tap(x + 20, y + 20);
        await until(async () => !(await isShown(PAD)));
      });

      test("指の動きなしに押されても（VoiceOver など）、1 度だけ送る", async () => {
        await openPage(DEVICES.iphone);
        const channel = await choose("t1");
        await press("Arrows");
        await page.$eval(key("Up"), (node) => (node as unknown as { click(): void }).click());
        await press("Enter");
        expect(await until(() => line.typed(channel).endsWith("\r") && line.typed(channel))).toBe("\x1b[A\r");
      });

      test.each([
        ["もう 1 度「矢印」を押す", () => press("Arrows")],
        ["端末を触る", () => tap(".xterm-screen")],
        ["別の端末に移る", () => choose("t2")],
        ["入力欄を開く", () => press("Input")],
      ])("%sと、閉じる", async (_, act) => {
        await openPage(DEVICES.ipad);
        await choose("t1");
        await press("Arrows");
        // ほかのボタンや、めくることでは、閉じない。
        await turnTo(2);
        await press("Alt");
        await turnTo(1);
        expect(await isShown(PAD)).toBe(true);
        await act();
        await until(async () => !(await isShown(PAD)));
        expect(await stateOf("Arrows", "aria-expanded")).toBe("false");
      });

      type Finger = (type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel", dy?: number) => Promise<unknown>;
      test.each<[string, (finger: Finger) => Promise<unknown>]>([
        ["指を離す", (finger) => finger("touchEnd")],
        ["指がボタンの外に出る", (finger) => finger("touchMove", -150)],
        ["OS が指を取り上げる", (finger) => finger("touchCancel")],
        ["ほかのアプリに移る", () => page.evaluate("dispatchEvent(new Event('blur'))")],
        ["ページが隠れる", () => page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")],
        ["吹き出しが閉じる", () => page.$eval(key("Arrows"), (node) => (node as unknown as { click(): void }).click())],
        ["切れる", () => drop()],
      ])("押したままにすると繰り返し、%sと止まる", async (_, end) => {
        await openPage(DEVICES.iphone);
        const channel = await choose("t1");
        await press("Arrows");
        const held = line;
        const sent = () => held.typed(channel).split("\x1b[B").length - 1;
        const [x, y] = await center(key("Down"));
        const cdp = await page.createCDPSession();
        const finger: Finger = (type, dy = 0) =>
          cdp.send("Input.dispatchTouchEvent", {
            type,
            touchPoints: type === "touchStart" || type === "touchMove" ? [{ x, y: y + dy }] : [],
          });
        await finger("touchStart");
        await until(() => sent() > 4);
        await end(finger);
        await pause(100);
        const stopped = sent();
        await pause(600);
        expect(sent()).toBe(stopped);
        expect(held.typed(channel)).toBe("\x1b[B".repeat(stopped));
      });

      test.each([
        { name: "320 ピクセル", width: 320, height: 568, keyboard: 254 },
        { name: "iPhone", ...DEVICES.iphone, keyboard: 500 },
        // シミュレーターの Safari で測った低さ。
        { name: "横向きの iPhone", width: 874, height: 340, keyboard: 114 },
        { name: "iPad", ...DEVICES.ipad, keyboard: 700 },
        { name: "横向きの iPad", width: 1180, height: 746, keyboard: 340 },
      ])("$name で、ソフトキーボードや入力欄が出ていても、切れず、帯を隠さない", async ({ width, height, keyboard }) => {
        await openPage({ ...DEVICES.iphone, width, height });
        await choose("t1");
        const expectInside = async (bottom: number) => {
          const [pad, opener] = [await rectOf(PAD), await rectOf(key("Arrows"))];
          expect(pad.x).toBeGreaterThanOrEqual(0);
          expect(pad.x + pad.width).toBeLessThanOrEqual(width);
          expect(pad.y).toBeGreaterThanOrEqual(0);
          expect(pad.y + pad.height).toBeLessThanOrEqual(opener.y);
          const bar = await rectOf(".keys");
          expect(bar.y + bar.height).toBe(bottom);
          // ボタンの中央に、実際に触れる。
          for (const label of ["Up", "Left", "Down", "Right", "Arrows"]) {
            const [x, y] = await center(key(label));
            const hit = `document.elementFromPoint(${x}, ${y})?.closest("button")?.getAttribute("aria-label")`;
            expect(await page.evaluate(hit)).toBe(label);
            expect(await page.$eval(key(label), (node) => node.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
          }
        };
        await press("Arrows");
        await expectInside(height);
        await page.evaluate(`showKeyboard(${keyboard}, 0)`);
        await expectInside(keyboard);
        await press("Input");
        await press("Arrows");
        await expectInside(keyboard);
      });
    });

    describe("「Backspace」", () => {
      test("1 度押すと、DEL を 1 つだけ送る。入力欄を出している間も、欄ではなく端末で消す", async () => {
        await openPage(DEVICES.iphone);
        const channel = await choose("t1");
        await press("Backspace");
        await press("Input");
        await page.keyboard.type("ab");
        await press("Backspace");
        await press("Ctrl+D");
        // 届いた順に並ぶので、^D の前に 2 つだけなら、押した数だけ送っている。
        expect(await until(() => line.typed(channel).endsWith("\x04") && line.typed(channel))).toBe("\x7f\x7f\x04");
        expect(await textIn(FIELD)).toBe("ab");
      });

      type Finger = (type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel", dy?: number) => Promise<unknown>;
      test.each<[string, (finger: Finger) => Promise<unknown>]>([
        ["指を離す", (finger) => finger("touchEnd")],
        ["指がボタンの外に出る", (finger) => finger("touchMove", -150)],
        ["OS が指を取り上げる", (finger) => finger("touchCancel")],
      ])("押したままにすると繰り返し、%sと止まる", async (_, end) => {
        await openPage(DEVICES.iphone);
        const channel = await choose("t1");
        const sent = () => line.typed(channel).split("\x7f").length - 1;
        await turnTo(2);
        const [x, y] = await center(key("Backspace"));
        const cdp = await page.createCDPSession();
        const finger: Finger = (type, dy = 0) =>
          cdp.send("Input.dispatchTouchEvent", {
            type,
            touchPoints: type === "touchStart" || type === "touchMove" ? [{ x, y: y + dy }] : [],
          });
        await finger("touchStart");
        await until(() => sent() > 4);
        await end(finger);
        await pause(100);
        const stopped = sent();
        await pause(600);
        expect(sent()).toBe(stopped);
        expect(line.typed(channel)).toBe("\x7f".repeat(stopped));
      });
    });

    describe("「キーボード」", () => {
      /** 押したその場で、どこにフォーカスがあるか。iPhone の Safari は、あとからフォーカスしても、キーボードを出さない。 */
      const focusAfter = (label: string) =>
        page.$eval(key(label), (node) => {
          (node as unknown as { click(): void }).click();
          return (node.ownerDocument as unknown as { activeElement: { className: string; tagName: string } }).activeElement.tagName;
        });

      test("端末にフォーカスして出し、もう 1 度押すとしまう。どちらなのかがわかる", async () => {
        await openPage(DEVICES.iphone);
        await choose("t1");
        expect(await stateOf("Keyboard", "aria-pressed")).toBe("false");
        expect(await focusAfter("Keyboard")).toBe("TEXTAREA");
        expect(await isFocused(TERMINAL)).toBe(true);
        await page.waitForSelector(`${key("Keyboard")}[aria-pressed=true]`);
        expect(await focusAfter("Keyboard")).toBe("BODY");
        await page.waitForSelector(`${key("Keyboard")}[aria-pressed=false]`);
        // 端末を触っても出ない。打つ先になるだけ（フォーカスは移るが、キーボードは出ない）。
        await tap(".xterm-screen");
        await pause(200);
        expect(await stateOf("Keyboard", "aria-pressed")).toBe("false");
        await press("Keyboard");
        await page.waitForSelector(`${key("Keyboard")}[aria-pressed=true]`);
      });

      test("端末を触って、キーボードなしでフォーカスしてあるときは、触れた時点で欄を離し、離したときに改めてフォーカスする", async () => {
        await openPage(DEVICES.iphone);
        await choose("t1");
        await tap(".xterm-screen");
        await until(() => isFocused(TERMINAL));
        // iPhone は、同じ知らせの中で離してすぐフォーカスし直しても、キーボードを出さない。押す前に離れているかを見る。
        await page.evaluate(`document.addEventListener("click", () => { window.focusAtClick = document.activeElement.tagName; }, { capture: true })`);
        await press("Keyboard");
        expect(await page.evaluate("focusAtClick")).toBe("BODY");
        expect(await isFocused(TERMINAL)).toBe(true);
        await page.waitForSelector(`${key("Keyboard")}[aria-pressed=true]`);
      });

      test("OS がキーボードをしまっただけで、欄がフォーカスされたままでも、状態が合い、1 度で出る", async () => {
        await openPage(DEVICES.iphone);
        await choose("t1");
        await press("Keyboard");
        await page.waitForSelector(`${key("Keyboard")}[aria-pressed=true]`);
        // iPhone の Safari が、ファイルを選ぶメニューを出したときの知らせ。
        await page.$eval(TERMINAL, (node) => node.dispatchEvent(new (node.ownerDocument as any).defaultView.FocusEvent("blur")));
        await page.waitForSelector(`${key("Keyboard")}[aria-pressed=false]`);
        await page.evaluate('document.addEventListener("focusin", ({ target }) => { window.focusedAgain = target.className; })');
        await press("Keyboard");
        expect(await page.evaluate("focusedAgain")).toBe("xterm-helper-textarea");
        await page.waitForSelector(`${key("Keyboard")}[aria-pressed=true]`);
      });

      test.each([
        {
          name: "キーボードだけが消えた",
          hide: `showKeyboard(${keyboardView(DEVICES.iphone).height}, 60); showKeyboard(null, 0)`,
        },
        {
          // コントロールセンターや別のアプリから戻ると、iPhone はキーボードを出し直さないが、欄のフォーカスは残る。
          name: "ページが隠れた",
          hide: `Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
            document.dispatchEvent(new Event("visibilitychange"));
            delete document.visibilityState;`,
        },
      ])("$name のに欄がフォーカスされたままでも、状態が合い、1 度で出る", async ({ hide }) => {
        await openPage(DEVICES.iphone);
        await choose("t1");
        await press("Keyboard");
        await page.waitForSelector(`${key("Keyboard")}[aria-pressed=true]`);
        await page.evaluate(hide);
        await page.waitForSelector(`${key("Keyboard")}[aria-pressed=false]`);
        expect(await focusAfter("Keyboard")).toBe("TEXTAREA");
        await page.waitForSelector(`${key("Keyboard")}[aria-pressed=true]`);
      });

      test("入力欄を出していれば、閉じて、端末に打つほうに戻る", async () => {
        await openPage(DEVICES.iphone);
        await choose("t1");
        await press("Input");
        await page.keyboard.type("later");
        const modes = async () => [await stateOf("Keyboard", "aria-pressed"), await stateOf("Input", "aria-pressed")];
        expect(await modes()).toEqual(["false", "true"]);
        await press("Keyboard");
        await until(async () => !(await isShown(FIELD)));
        expect([await isFocused(TERMINAL), await textIn(FIELD)]).toEqual([true, "later"]);
        expect(await modes()).toEqual(["true", "false"]);
      });

      test("しまうと、端末が帯の上まで広がる", async () => {
        await openPage(DEVICES.iphone);
        await choose("t1");
        const before = await rectOf(".stage");
        await page.evaluate("showKeyboard(500, 60)");
        expect((await rectOf(".stage")).height).toBeLessThan(before.height);
        await page.evaluate("showKeyboard(null, 0)");
        expect(await rectOf(".stage")).toEqual(before);
      });
    });

    describe("入力欄", () => {
      const BRACKETED_PASTE = "\x1b[?2004h";
      const pasted = (text: string) => `\x1b[200~${text}\x1b[201~`;

      /** 端末を開き、貼り付けの印を頼むプログラムが動いているところで、入力欄を開く。 */
      async function openField(viewport: Viewport = DEVICES.iphone): Promise<number> {
        await openPage(viewport);
        const channel = await choose("t1");
        line.data(channel, BRACKETED_PASTE);
        await until(() => line.credit(channel) >= 10);
        await press("Input");
        return channel;
      }

      const send = () => tap(SEND);

      async function compose(...steps: string[]): Promise<void> {
        const cdp = await page.createCDPSession();
        for (const text of steps) {
          await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Process", windowsVirtualKeyCode: 229 });
          await cdp.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
        }
      }

      test("押したその場でフォーカスする。もう 1 度押すと、ソフトキーボードだけをしまう", async () => {
        await openPage(DEVICES.iphone);
        await choose("t1");
        expect(await isShown(FIELD)).toBe(false);
        const focused = await page.$eval(key("Input"), (node) => {
          (node as unknown as { click(): void }).click();
          return (node.ownerDocument as unknown as { activeElement: { placeholder?: string } }).activeElement.placeholder;
        });
        expect(focused).toBe("Message or command");
        await page.waitForSelector(`${key("Input")}[aria-pressed=true]`);
        // もう 1 度押すと、欄を出したまま、キーボードだけをしまう。
        await press("Input");
        expect([await isShown(FIELD), await page.evaluate("document.activeElement === document.body")]).toEqual([true, true]);
        await press("Input");
        expect(await isFocused(FIELD)).toBe(true);
      });

      test("コマンドも書くので、端末に打つときと同じく、大文字にも、ほかの語にも直させない", async () => {
        await openPage(DEVICES.iphone);
        await choose("t1");
        for (const field of [TERMINAL, FIELD]) {
          const asked = await page.$eval(field, (node) => ["autocapitalize", "autocorrect", "spellcheck"].map((name) => node.getAttribute(name)));
          expect(asked, field).toEqual(["off", "off", "false"]);
        }
      });

      test("端末を触ると、閉じて、端末に打つほうに戻る。なぞるだけなら、閉じない", async () => {
        await openPage(DEVICES.iphone);
        const channel = await choose("t1");
        await press("Input");
        const [x, y] = await center(".xterm-screen");
        await page.touchscreen.touchStart(x, y);
        for (let i = 1; i <= 5; i++) await page.touchscreen.touchMove(x, y - i * 20);
        await page.touchscreen.touchEnd();
        expect([await isShown(FIELD), await isFocused(FIELD)]).toEqual([true, true]);
        await page.touchscreen.tap(x, y);
        await until(async () => !(await isShown(FIELD)));
        await page.keyboard.type("ls");
        await until(() => line.typed(channel) === "ls");
      });

      test("入力欄を出している間、Enter は、帯から入力欄に移る。めくるところのキーは、そのまま", async () => {
        const labels = (selector: string) => page.$$eval(selector, (nodes) => nodes.map((node) => node.getAttribute("aria-label")));
        await openPage({ ...DEVICES.iphone, width: 320 });
        await choose("t1");
        const second = ["Paste", "Input", "Alt", "Ctrl+D", "Backspace"];
        expect(await labels(".fixed button")).toEqual(["Enter", "Shift+Enter", "Keyboard", "Files"]);
        expect(await labels(".page:nth-child(2) button")).toEqual(second);
        await press("Input");
        expect(await labels(".page:nth-child(2) button")).toEqual(second);
        expect(await labels(".fixed button")).toEqual(["Keyboard", "Files"]);
        expect(await labels(".card button")).toEqual(["Paste into input", "Enter"]);
        const sizes = await page.$$eval(".card button", (nodes) => nodes.map((node) => node.getBoundingClientRect()).map(({ width, height }) => [width, height]));
        expect(sizes).toEqual([
          [44, 44],
          [44, 44],
        ]);
      });

      test("何行でも書けて、1 度押すと Enter なしで端末に入れ、もう 1 度押すと Enter を打つ。欄は出たまま", async () => {
        const channel = await openField();
        await page.keyboard.type("one");
        await page.keyboard.press("Enter");
        await page.keyboard.type("two");
        await page.keyboard.press("Enter");
        expect([await textIn(FIELD), await page.$eval(SEND, (node) => node.getAttribute("aria-label"))]).toEqual(["one\ntwo\n", "Send to terminal"]);
        await send();
        await until(() => line.typed(channel) === pasted("one\rtwo"));
        expect([await textIn(FIELD), await isFocused(FIELD)]).toEqual(["", true]);

        await page.waitForSelector(`${SEND}[aria-label=Enter]`);
        await send();
        await until(() => line.typed(channel) === `${pasted("one\rtwo")}\r`);
        expect([await isShown(FIELD), await isFocused(FIELD)]).toEqual([true, true]);
      });

      test("貼り付けの印を頼まないシェルでも、書いた文を動かさない", async () => {
        await openPage(DEVICES.iphone);
        const channel = await choose("t1");
        await press("Input");
        await page.keyboard.type("rm -rf x");
        await page.keyboard.press("Enter");
        await send();
        await press("Esc");
        expect(await until(() => line.typed(channel).endsWith("\x1b") && line.typed(channel))).toBe("rm -rf x\x1b");
      });

      test("変換して決めた文字は、欄にも端末にも 1 度だけ入る", async () => {
        const channel = await openField(DEVICES.ipad);
        const cdp = await page.createCDPSession();
        for (const [steps, text] of [
          [["あ", "あい", "あいう"], "あいう"],
          [["に", "にほ", "日本"], "日本"],
        ] as const) {
          await compose(...steps);
          await cdp.send("Input.insertText", { text });
          // 決めてすぐに、次のキーを打つ。
          await page.keyboard.type("x");
        }
        expect(await textIn(FIELD)).toBe("あいうx日本x");
        await send();
        await until(() => line.typed(channel) === pasted("あいうx日本x"));
        await pause(300);
        expect([line.typed(channel), await textIn(FIELD)]).toEqual([pasted("あいうx日本x"), ""]);
      });

      test("変換中のまま押すと、その文字も 1 度だけ入れ、次に書く文に残さない", async () => {
        const channel = await openField();
        await page.keyboard.type("say ");
        await compose("に", "にほ", "にほんご");
        await send();
        await until(() => line.typed(channel) === pasted("say にほんご"));
        expect([await textIn(FIELD), await isFocused(FIELD)]).toEqual(["", true]);
        await page.keyboard.type("next");
        await send();
        await until(() => line.typed(channel) === pasted("say にほんご") + pasted("next"));
      });

      test("外付けキーボードで、Cmd+Enter は端末に入れ、Esc は端末に打つほうに戻る。変換中は、どちらも IME のもの", async () => {
        const channel = await openField(DEVICES.ipad);
        await compose("か", "かな");
        const cdp = await page.createCDPSession();
        for (const name of ["Enter", "Escape"]) {
          await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: name, modifiers: 4, windowsVirtualKeyCode: 229 });
        }
        expect(await isFocused(FIELD)).toBe(true);
        await cdp.send("Input.insertText", { text: "かな" });
        expect([await textIn(FIELD), line.typed(channel)]).toEqual(["かな", ""]);

        // 押したままで繰り返しても、入れるだけ。
        await page.keyboard.down("Meta");
        for (let i = 0; i < 3; i++) await page.keyboard.down("Enter");
        await page.keyboard.up("Enter");
        await page.keyboard.up("Meta");
        await until(() => line.typed(channel) === pasted("かな"));
        expect([await textIn(FIELD), await isFocused(FIELD)]).toEqual(["", true]);

        await page.keyboard.type("later");
        await page.keyboard.press("Escape");
        await until(async () => !(await isShown(FIELD)));
        expect(await isFocused(TERMINAL)).toBe(true);
        await page.keyboard.type("l");
        await until(() => line.typed(channel) === `${pasted("かな")}l`);
        expect(await textIn(FIELD)).toBe("later");
      });

      test("書きかけの文は、書いた端末だけのもの。別の端末には送らず、戻ると残っている", async () => {
        await openField(DEVICES.ipad);
        await page.keyboard.type("for t1");
        const second = await choose("t2");
        expect([await isShown(FIELD), await textIn(FIELD)]).toEqual([true, ""]);
        // 空なので、Enter だけが届く。
        await send();
        await until(() => line.typed(second) === "\r");
        await tap(FIELD);
        await page.keyboard.type("for t2");

        const first = await choose("t1");
        expect(await textIn(FIELD)).toBe("for t1");
        await send();
        await until(() => line.typed(first) === "for t1");
        await choose("t2");
        expect(await textIn(FIELD)).toBe("for t2");
      });

      test("変換中に別の端末に移っても、その文字を移った先に持ち込まない", async () => {
        await openField(DEVICES.ipad);
        await compose("か", "かな");
        await choose("t2");
        expect(await textIn(FIELD)).toBe("");
        await choose("t1");
        expect(await textIn(FIELD)).toBe("かな");
      });

      test("一覧に戻って、同じ端末を開き直しても残っている。ページを開き直すと、残らない", async () => {
        await openField();
        await page.keyboard.type("later");
        await page.goBack();
        await page.waitForSelector('[data-address="t1"]', { visible: true });
        await choose("t1");
        expect(await textIn(FIELD)).toBe("later");
        await reconnectAfter(() => page.reload());
        await accept("t1");
        await press("Input");
        expect(await textIn(FIELD)).toBe("");
      });

      test("切れている間は送れずに残り、つながったら送れる", async () => {
        await openField();
        await page.keyboard.type("long text");
        await drop();
        await send();
        await page.keyboard.down("Meta");
        await page.keyboard.press("Enter");
        await page.keyboard.up("Meta");
        expect([await textIn(FIELD), await isFocused(FIELD)]).toEqual(["long text", true]);

        const channel = await accept("t1");
        await send();
        await until(() => line.typed(channel) === "long text");
      });

      describe("黙って切れた回線に入れて、切れたとわかったら", () => {
        const notice = () => page.$eval(".notices > :last-child", (node) => node.textContent);

        afterEach(() => {
          core.silent = false;
        });

        /** 画面から送ったものが、core に届かなくなる。 */
        async function openFieldThenGoSilent(): Promise<void> {
          await openField();
          core.silent = true;
        }

        async function dropThenAccept(): Promise<number> {
          core.silent = false;
          await drop();
          return accept("t1");
        }

        test("文を欄に戻して、そう出す。次に押すと、Enter ではなく、その文を入れる", async () => {
          await openFieldThenGoSilent();
          await page.keyboard.type("long text");
          await send();
          await page.waitForSelector(`${SEND}[aria-label=Enter]`);
          const channel = await dropThenAccept();
          expect([await textIn(FIELD), await isFocused(FIELD), line.typed(channel)]).toEqual(["long text", true, ""]);
          expect(await notice()).toBe("Couldn't tell whether your text arrived. It's back in the input; if it's not in the terminal, send it again.Close");
          await page.waitForSelector(`${SEND}[aria-label="Send to terminal"]`);
          await send();
          await until(() => line.typed(channel) === "long text");
          expect([await textIn(FIELD), await notice()]).toEqual(["", ""]);
        });

        test("次の文を書き始めていれば、それを変えずに、入れた文を出す。「閉じる」を押しても、ソフトキーボードは閉じない", async () => {
          await openFieldThenGoSilent();
          await page.keyboard.type("long text");
          await send();
          await page.keyboard.type("next");
          await dropThenAccept();
          expect([await textIn(FIELD), await notice()]).toEqual([
            "next",
            "Couldn't tell whether the next text arrived. If it's not in the terminal, write it again.long textClose",
          ]);
          await tap(".notices .actions button");
          await until(async () => (await notice()) === "");
          expect([await textIn(FIELD), await isFocused(FIELD)]).toEqual(["next", true]);
        });
      });

      test("長く書くと、端末の大きさを変えずに、上に伸びる", async () => {
        await openField();
        const [stage, field] = [await rectOf(".stage"), await rectOf(FIELD)];
        // 短いうちは、端末を隠さない。
        expect((await rectOf(".card")).y).toBeGreaterThanOrEqual(stage.y + stage.height);
        for (let i = 0; i < 12; i++) await page.keyboard.press("Enter");
        const after = await rectOf(FIELD);
        expect(after.height).toBeGreaterThan(field.height);
        expect(after.y).toBeGreaterThan(stage.y);
        expect(after.y + after.height).toBe(field.y + field.height);
        expect(await rectOf(".stage")).toEqual(stage);
      });
    });

    /** composition.ts の初めに書いた、iPhone の Safari の動き。知らせの順は、シミュレーターの Safari で見たとおり。 */
    describe("変換中の欄から離れると、少しあとに文字を決めて、その欄にフォーカスを戻すブラウザで", () => {
      const compose = (selector: string) =>
        page.$eval(selector, (node) => {
          const area = node as any;
          const { CompositionEvent, InputEvent, setTimeout } = area.ownerDocument.defaultView;
          area.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
          area.value += "にほ";
          area.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
          const commit = () => {
            // 欄が隠れていると、行き先からは離れたのに、欄には戻れず、決まらない。
            area.ownerDocument.activeElement.blur();
            area.focus();
            if (area.ownerDocument.activeElement !== area) return;
            area.dataset.committed = `[${area.value}]`;
            area.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "にほ" }));
          };
          area.addEventListener("focusout", () => setTimeout(commit, 30), { once: true });
        });
      /** 決まったときに、欄にあった文字。 */
      const committed = (selector: string) =>
        until(() => page.$eval(selector, (node) => (node as unknown as { dataset: Record<string, string> }).dataset.committed));

      test("押すと、決まるのを待って 1 度だけ入れ、欄に戻る", async () => {
        await openPage(DEVICES.iphone);
        const channel = await choose("t1");
        await press("Input");
        await compose(FIELD);
        await tap(SEND);
        // 決まる前に空にすると、次に打った文字が入らなくなる。
        expect(await committed(FIELD)).toBe("[にほ]");
        await until(async () => (await textIn(FIELD)) === "");
        await pause(100);
        expect([line.typed(channel), await isFocused(FIELD)]).toEqual(["にほ", true]);
      });

      test("「キーボード」を押すと、閉じて、端末に移る。書いた文は残る", async () => {
        await openPage(DEVICES.iphone);
        await choose("t1");
        await press("Input");
        await compose(FIELD);
        await press("Keyboard");
        expect(await committed(FIELD)).toBe("[にほ]");
        await until(async () => !(await isShown(FIELD)));
        await pause(100);
        expect([await textIn(FIELD), await isFocused(TERMINAL)]).toEqual(["にほ", true]);
      });

      test("端末で変換中に帯のキーを押すと、決まるのを待って、そのあとに送る。端末に打ったまま", async () => {
        await openPage(DEVICES.iphone);
        const channel = await choose("t1");
        await tap(".xterm-screen");
        await compose(TERMINAL);
        await press("Enter");
        expect(await committed(TERMINAL)).toBe("[にほ]");
        await until(() => line.typed(channel) === "にほ\r");
        await pause(100);
        expect(await isFocused(TERMINAL)).toBe(true);
      });

      test.each([
        ["「入力欄」を押すと、キーボードだけをしまう", FIELD, () => press("Input"), "body"],
        ["端末を触ると、端末に移る", FIELD, () => tap(".xterm-screen"), TERMINAL],
        ["端末で変換中に入力欄を開くと、入力欄に移る", TERMINAL, () => press("Input"), FIELD],
      ])("%s", async (_, from, act, to) => {
        await openPage(DEVICES.iphone);
        await choose("t1");
        if (from === FIELD) await press("Input");
        else await tap(".xterm-screen");
        await compose(from);
        await act();
        await committed(from);
        await pause(100);
        expect(await page.$eval(to, (node) => node === (node.ownerDocument as any).activeElement)).toBe(true);
      });
    });

    test("離れても変換が続くブラウザ（iPad の外付けキーボード）で、端末に戻ってから決めると、端末に残る", async () => {
      await openPage(DEVICES.ipad);
      await choose("t1");
      await tap(".xterm-screen");
      await press("Keyboard");
      const notify = (type: string) =>
        page.$eval(
          TERMINAL,
          (node, type) => node.dispatchEvent(new (node.ownerDocument as any).defaultView.CompositionEvent(type, { bubbles: true })),
          type,
        );
      await notify("compositionstart");
      await press("Keyboard");
      expect(await isFocused(TERMINAL)).toBe(false);
      await press("Keyboard");
      await notify("compositionend");
      await pause(100);
      expect(await isFocused(TERMINAL)).toBe(true);
    });

    describe("「貼り付け」", () => {
      test("クリップボードを読めなければ、入力欄を開く。書きかけの文は残る", async () => {
        await openPage(DEVICES.iphone);
        const channel = await choose("t1");
        await holdClipboard();
        await press("Input");
        await page.keyboard.type("half ");
        await press("Keyboard");
        await until(async () => !(await isShown(FIELD)));
        await turnTo(2);
        await press("Paste");
        await page.evaluate("clipboard.reject()");
        await page.waitForSelector(FIELD, { visible: true });
        expect([await textIn(FIELD), await isFocused(FIELD)]).toEqual(["half ", true]);
        await page.keyboard.type("done");
        await tap(SEND);
        await until(() => line.typed(channel) === "half done");
      });

      test("読む間に切れたら、貼り付けずに、そう出す。つながってからも貼り付けず、入力欄も出さない", async () => {
        await openPage(DEVICES.iphone);
        await choose("t1");
        await holdClipboard();
        await press("Paste");
        await drop();
        await page.evaluate('clipboard.resolve("long text")');
        await page.waitForSelector(".hint p");
        expect(await page.$eval(".hint", (node) => node.textContent)).toBe("Not pasted because the connection dropped. Press again.");
        const channel = await accept("t1");
        // 届いた順に並ぶので、次に押したものだけが届いていれば、貼り付けは送っていない。
        await press("Ctrl+D");
        await until(() => line.typed(channel) !== "");
        expect([line.typed(channel), await isShown(FIELD)]).toEqual(["\x04", false]);
      });

      describe("入力欄の「貼り付け」は", () => {
        const PASTE = ".card .paste";

        test("カーソルのあるところに入れ、端末には入れない。選んであれば、置き換える", async () => {
          await openPage(DEVICES.iphone);
          const channel = await choose("t1");
          await answerClipboard('"two "');
          await press("Input");
          await page.keyboard.type("one XX three");
          await page.$eval(FIELD, (node) => (node as unknown as { setSelectionRange(start: number, end: number): void }).setSelectionRange(4, 7));
          await tap(PASTE);
          await until(async () => (await textIn(FIELD)) === "one two three");
          expect([await isFocused(FIELD), line.typed(channel)]).toEqual([true, ""]);
          await page.keyboard.type("and ");
          await tap(SEND);
          await until(() => line.typed(channel) === "one two and three");
        });

        test("切れていても使える。読ませてもらえなければ、欄にフォーカスする", async () => {
          await openPage(DEVICES.iphone);
          await choose("t1");
          await holdClipboard();
          await press("Input");
          await drop();
          await tap(PASTE);
          await page.evaluate('clipboard.resolve("text")');
          await until(async () => (await textIn(FIELD)) === "text");
          await press("Input");
          await tap(PASTE);
          await page.evaluate("clipboard.reject()");
          await until(() => isFocused(FIELD));
          expect(await textIn(FIELD)).toBe("text");
        });

        test("読む間に別の端末に移ったら、移った先の欄に入れない", async () => {
          await openPage(DEVICES.ipad);
          await choose("t1");
          await holdClipboard();
          await press("Input");
          await tap(PASTE);
          await choose("t2");
          await page.evaluate('clipboard.resolve("for t1")');
          await pause(100);
          expect(await textIn(FIELD)).toBe("");
        });
      });

      describe("文字のないとき", () => {
        const PNG = makePng(60, 40, () => [40, 40, 40]);
        const HINT = ".hint p";

        beforeEach(() => {
          core.files = new FakeFiles();
        });

        /** 本物のクリップボードに入れて、「貼り付け」を押す。何度読んだかを数える。 */
        async function copyThenPress(parts: Readonly<Record<string, string | Buffer>>, viewport: Viewport = DEVICES.iphone): Promise<number> {
          await openPage(viewport);
          await page.browserContext().overridePermissions(new URL(bridge.url).origin, ["clipboard-read", "clipboard-sanitized-write"]);
          const channel = await choose("t1");
          const encoded = Object.entries(parts).map(([type, data]) => [type, Buffer.from(data).toString("base64")]);
          await page.evaluate(`(async () => {
            const blob = (type, data) => new Blob([Uint8Array.from(atob(data), (char) => char.charCodeAt(0))], { type });
            const parts = ${JSON.stringify(encoded)}.map(([type, data]) => [type, blob(type, data)]);
            if (parts.length > 0) await navigator.clipboard.write([new ClipboardItem(Object.fromEntries(parts))]);
            window.reads = [];
            for (const name of ["read", "readText"]) {
              const real = navigator.clipboard[name].bind(navigator.clipboard);
              navigator.clipboard[name] = () => { reads.push(name); return real(); };
            }
          })()`);
          await turnTo(2);
          await press("Paste");
          return channel;
        }

        test("画像だけなら、開いている端末に送る。読むのは 1 度だけ", async () => {
          const channel = await copyThenPress({ "image/png": PNG });
          const file = await until(() => core.files.landed[0]);
          expect(file).toMatchObject({ terminal: "t1", name: expect.stringMatching(/^image-\d{8}-\d{6}\.png$/) });
          await until(() => line.typed(channel) === `${file.path} `);
          expect(await page.evaluate("reads")).toEqual(["read"]);
        });

        test("文字もあれば、文字を貼り付ける", async () => {
          const channel = await copyThenPress({ "image/png": PNG, "text/plain": "cells" });
          await until(() => line.typed(channel) === "cells");
          expect([core.files.received, await page.evaluate("reads")]).toEqual([0, ["read"]]);
        });

        test("文字があれば、一緒にある画像が読めなくても、文字を貼り付ける", async () => {
          await openPage(DEVICES.iphone);
          const channel = await choose("t1");
          await page.evaluate(`navigator.clipboard.read = async () => [{ types: ["text/plain", "image/png"], getType: async (type) => {
            if (type !== "text/plain") throw new DOMException("読めない", "NotFoundError");
            return new Blob(["cells"], { type });
          } }]`);
          await press("Paste");
          await until(() => line.typed(channel) === "cells");
          expect(await isShown(FIELD)).toBe(false);
        });

        test("画像を読む間に別の端末に移ったら、どこにも送らず、そう出す", async () => {
          await openPage(DEVICES.ipad);
          await choose("t1");
          await page.evaluate(`navigator.clipboard.read = () => new Promise((resolve) => {
            const blob = new Blob(["image"], { type: "image/png" });
            window.answer = () => resolve([new ClipboardItem({ "image/png": blob })]);
          })`);
          await turnTo(2);
          await press("Paste");
          const channel = await choose("t2");
          await page.evaluate("answer()");
          await page.waitForFunction('document.querySelector(".left .sending")?.innerText.includes("“clipboard-image.png”: Not sent: you left the terminal.")');
          expect([core.files.received, line.typed(channel)]).toEqual([0, ""]);
        });

        test.each([
          ["何もない", "navigator.clipboard.read = async () => []"],
          ["読める種類がない", 'navigator.clipboard.read = async () => [new ClipboardItem({ "web text/x-other": new Blob(["x"], { type: "text/x-other" }) })]'],
          ["画像を読めないブラウザ", "navigator.clipboard.read = undefined; navigator.clipboard.readText = async () => ''"],
        ])("%sなら、文字がないことと、画像の送り方を出す。次に触ると消える", async (_, answer) => {
          await openPage(DEVICES.iphone);
          const channel = await choose("t1");
          await page.evaluate(answer);
          await turnTo(2);
          await press("Paste");
          await page.waitForSelector(HINT);
          expect(await page.$eval(HINT, (node) => node.textContent)).toBe("The clipboard has no text. To send an image, use Files on the right.");
          expect(await isShown(FIELD)).toBe(false);
          const [hint, bar] = [await rectOf(HINT), await rectOf(".keys")];
          expect(hint.y + hint.height).toBeLessThanOrEqual(bar.y);
          await press("Ctrl+D");
          await until(() => line.typed(channel) === "\x04");
          expect(await page.$(HINT)).toBeNull();
        });

        test.each([1, 14])("入力欄に %d 行書いていても、その文に重ねずに出す", async (lines) => {
          await openPage({ ...DEVICES.iphone, height: 500 });
          await choose("t1");
          await page.evaluate("navigator.clipboard.read = async () => []");
          await press("Input");
          for (let i = 1; i < lines; i++) await page.keyboard.press("Enter");
          await page.keyboard.type("half");
          for (const button of [".card .paste", key("Paste")]) {
            if (button !== ".card .paste") await turnTo(2);
            await tap(button);
            await page.waitForSelector(HINT);
            const [hint, card] = [await rectOf(HINT), await rectOf(".card")];
            expect(hint.y + hint.height, button).toBeLessThanOrEqual(card.y);
            expect(hint.y, button).toBeGreaterThanOrEqual(0);
          }
        });

        test("入力欄の上に場所がないほど低い画面では、欄に重ねて出し、打つと消える", async () => {
          await openPage({ ...DEVICES.iphone, width: 667, height: 114 });
          await choose("t1");
          await page.evaluate("navigator.clipboard.read = async () => []");
          await press("Input");
          await tap(".card .paste");
          await page.waitForSelector(HINT);
          const [hint, bar] = [await rectOf(HINT), await rectOf(".keys")];
          expect(hint.y).toBeGreaterThanOrEqual(0);
          expect(hint.y + hint.height).toBeLessThanOrEqual(bar.y);
          // 出してから、打ったことを見始めるまでに、少し間がある。
          await pause(200);
          await page.keyboard.type("a");
          // 打たなくても、8 秒で消える。
          await vi.waitUntil(async () => (await page.$(HINT)) === null, { timeout: 3_000 });
          expect(await textIn(FIELD)).toBe("a");
        });

        test("画像を読めないブラウザでも、文字は貼り付ける", async () => {
          await openPage(DEVICES.iphone);
          const channel = await choose("t1");
          await page.evaluate("navigator.clipboard.read = undefined; navigator.clipboard.readText = async () => 'text'");
          await turnTo(2);
          await press("Paste");
          await until(() => line.typed(channel) === "text");
        });

        test("入力欄に画像を貼り付けると、書きかけの文を残して、端末に送る。文字は欄に入る", async () => {
          await openPage(DEVICES.ipad);
          await page.browserContext().overridePermissions(new URL(bridge.url).origin, ["clipboard-read", "clipboard-sanitized-write"]);
          const channel = await choose("t1");
          await press("Input");
          await page.keyboard.type("half ");
          const paste = async (type: string, data: Buffer) => {
            await page.evaluate(`(async () => {
              const blob = new Blob([Uint8Array.from(atob("${data.toString("base64")}"), (char) => char.charCodeAt(0))], { type: "${type}" });
              await navigator.clipboard.write([new ClipboardItem({ "${type}": blob })]);
            })()`);
            await page.keyboard.down("Meta");
            await page.keyboard.press("v", { commands: ["Paste"] });
            await page.keyboard.up("Meta");
          };
          await paste("image/png", PNG);
          const file = await until(() => core.files.landed[0]);
          await until(() => line.typed(channel) === `${file.path} `);
          expect([await textIn(FIELD), await isFocused(FIELD)]).toEqual(["half ", true]);
          await paste("text/plain", Buffer.from("done"));
          await until(async () => (await textIn(FIELD)) === "half done");
          expect(line.typed(channel)).toBe(`${file.path} `);
        });
      });

      test.each([
        ["読み終えても、そこには貼り付けない", 'clipboard.resolve("for t1")'],
        ["断られても、そこでは入力欄を開かない", "clipboard.reject()"],
      ])("読む間に別の端末に移ったら、%s", async (_, answer) => {
        await openPage(DEVICES.ipad);
        await choose("t1");
        await holdClipboard();
        await turnTo(2);
        await press("Paste");
        const channel = await choose("t2");
        await page.evaluate(answer);
        // 届いた順に並ぶので、次に押したものだけが届いていれば、貼り付けは送っていない。
        await press("Ctrl+C");
        expect(await until(() => line.typed(channel))).toBe("\x03");
        expect(await isShown(FIELD)).toBe(false);
      });
    });

    // page.live.ts の同じ名前の確かめと対になる。
    test.each([
      { how: "縦", viewport: DEVICES.iphone },
      { how: "横", viewport: DEVICES.iphoneLandscape },
    ])("ソフトキーボードが出ると、帯がその上に付き、端末が低くなる。閉じると戻る（$how）", async ({ viewport }) => {
      await openPage(viewport);
      const channel = await choose("t1");
      const sizes = () => line.frames.flatMap((frame) => (frame.channel === channel && frame.kind === "resize" ? [frame] : []));
      const before = line.attaches.findLast((attach) => attach.terminal === "t1");
      if (!before) throw new Error("端末につないでいない");

      const view = keyboardView(viewport);
      await page.evaluate(`showKeyboard(${view.height}, ${view.top})`);
      const lower = await until(() => sizes().findLast((frame) => frame.rows < before.rows));
      const bar = await rectOf(".keys");
      expect(bar.y + bar.height).toBe(view.top + view.height);

      // core は、変えた大きさを知らせで返す。返るまでは、画面はもう 1 度伝えない。
      line.event("size", "t1", { cols: lower.cols, rows: lower.rows });
      await page.evaluate("showKeyboard(null, 0)");
      await until(() => sizes().at(-1)?.rows === before.rows);
    });

    test("指で触れない PC では、帯も入力欄も出さない", async () => {
      await openPage(DEVICES.desktop);
      await choose("t1");
      expect([await isShown(".keys"), await isShown(FIELD)]).toEqual([false, false]);
    });
  });

  describe("PC の Ctrl+C と Ctrl+V", () => {
    /** headless の Chrome のクリップボードは、動かしているマシンのものとは別。 */
    const clipboard = {
      read: () => page.evaluate("navigator.clipboard.readText()"),
      write: (text: string) => page.evaluate(`navigator.clipboard.writeText(${JSON.stringify(text)})`),
    };

    /**
     * `command` は、ページが止めなければ、その OS のブラウザがすること。動かしている OS にかかわらず、させる。
     * null なら、キーを押すだけにする。命令を直に起こすと、Chrome がコピーできると見るか（入力欄に選んだ文字があるか）を
     * 飛ばして copy イベントが出るので、Windows の Chrome で写せないことを見逃す。
     */
    async function press(key: string, command: string | null, { shift = false, times = 1, modifier = "Control" as "Control" | "Meta" } = {}): Promise<void> {
      await page.keyboard.down(modifier);
      if (shift) await page.keyboard.down("Shift");
      for (let i = 0; i < times; i++) await page.keyboard.down(key as "c", { commands: command ? [command] : [] });
      await page.keyboard.up(key as "c");
      if (shift) await page.keyboard.up("Shift");
      await page.keyboard.up(modifier);
    }

    /** 端末に "$ hello world" と出ていて、hello を選んである。 */
    async function openSelected(platform: string): Promise<number> {
      await openPage(DEVICES.desktop, platform);
      await page.browserContext().overridePermissions(new URL(bridge.url).origin, ["clipboard-read", "clipboard-sanitized-write"]);
      const channel = await choose("t1");
      line.data(channel, "hello world");
      await page.waitForFunction('document.querySelector(".xterm-rows").textContent.includes("world")');
      const { x, y } = await rectOf(".xterm-screen");
      await page.mouse.click(x + 30, y + 8, { count: 2 });
      await page.waitForSelector(".xterm-selection div");
      return channel;
    }

    test.each(["Win32", "Linux x86_64"])("%s では、ブラウザと同じように写して貼り付ける", async (platform) => {
      const channel = await openSelected(platform);
      await press("c", null, { times: 3 });
      await page.waitForFunction('!document.querySelector(".xterm-selection div")');
      expect(await clipboard.read()).toBe("hello");
      await press("c", null);
      await until(() => line.typed(channel) === "\x03");

      await clipboard.write("pasted");
      await press("v", "Paste");
      await until(() => line.typed(channel) === "\x03pasted");
      await press("v", "PasteAndMatchStyle", { shift: true });
      await until(() => line.typed(channel) === "\x03pasted\x16");
    });

    test("macOS では、どちらも端末に送る", async () => {
      const channel = await openSelected("MacIntel");
      await clipboard.write("pasted");
      await press("c", "Copy");
      await press("v", "Paste");
      await until(() => line.typed(channel) === "\x03\x16");
      expect(await clipboard.read()).toBe("pasted");
    });

    test.each([
      { platform: "Win32", copy: () => press("c", null) },
      { platform: "MacIntel", copy: () => press("c", "Copy", { modifier: "Meta" }) },
    ])("$platform: ほかの画面の大きさで写っていても、1 度目のドラッグで選んで写せる。大きさは、選ばずに押したときに取る", async ({ platform, copy }) => {
      await openPage(DEVICES.desktop, platform);
      await page.browserContext().overridePermissions(new URL(bridge.url).origin, ["clipboard-read", "clipboard-sanitized-write"]);
      const channel = await choose("t1");
      const own = line.attaches.findLast((attach) => attach.terminal === "t1");
      if (!own) throw new Error("端末につないでいない");
      line.data(channel, "hello world");
      await page.waitForFunction('document.querySelector(".xterm-rows").textContent.includes("world")');
      await clipboard.write("before");
      // ほかの画面が使い始め、この画面より大きくした。文字を縮めて全体を見せる。
      const elsewhere = { cols: 220, rows: 70 };
      line.event("size", "t1", elsewhere);
      await page.waitForFunction('parseFloat(getComputedStyle(document.querySelector(".xterm-rows")).fontSize) < 13');
      // 大きさを取ると、本物の core は行の数が変わったと知らせ、xterm は選んだ文字を消す。
      const resizes = () => line.frames.filter((frame) => frame.channel === channel && frame.kind === "resize");
      const row = await rectOf(".xterm-rows > div");
      const cell = (col: number) => [row.x + ((col + 0.5) * row.width) / elsewhere.cols, row.y + row.height / 2] as const;

      // "$ hello world" の h から、world のあとの空きまで。
      await page.mouse.move(...cell(2));
      await page.mouse.down();
      await page.mouse.move(...cell(13), { steps: 8 });
      await page.mouse.up();
      await copy();
      await until(async () => (await clipboard.read()) === "hello world");
      expect(line.typed(channel)).toBe("");
      expect(resizes()).toEqual([]);

      await page.mouse.click(...cell(30));
      await until(() => resizes().length > 0);
      expect(resizes()).toEqual([{ channel, kind: "resize", cols: own.cols, rows: own.rows }]);
    });

    test("プログラムが OSC 52 で写した文字が、押さなくてもクリップボードに入る", async () => {
      await openPage(DEVICES.desktop);
      await page.browserContext().overridePermissions(new URL(bridge.url).origin, ["clipboard-read", "clipboard-sanitized-write"]);
      const channel = await choose("t1");
      await clipboard.write("before");
      line.data(channel, `\x1b]52;c;${Buffer.from("日本語 text").toString("base64")}\x07`);
      await until(async () => (await clipboard.read()) === "日本語 text");
    });
  });

  describe("Ctrl+Enter", () => {
    /** プログラムがキーの形を頼む。`mark` が出るまで待つ。 */
    async function ask(channel: number, sequence: string, mark: string): Promise<void> {
      line.data(channel, sequence + mark);
      await page.waitForFunction(`document.querySelector(".xterm-rows").textContent.includes("${mark}")`);
    }

    async function pressEnter(...held: ("Control" | "Alt" | "Shift")[]): Promise<void> {
      for (const modifier of held) await page.keyboard.down(modifier);
      await page.keyboard.press("Enter");
      for (const modifier of held) await page.keyboard.up(modifier);
    }

    test.each(["MacIntel", "Win32"])("%s のキーボードでは、見分けられる形を頼んだプログラムにだけ、Ctrl の付いた形で届く", async (platform) => {
      await openPage(DEVICES.desktop, platform);
      const channel = await choose("t1");
      await pressEnter("Control");
      await until(() => line.typed(channel) === "\r");

      await ask(channel, "\x1b[>5u", "asked");
      await pressEnter("Control");
      await pressEnter("Control", "Alt");
      const distinct = "\r\x1b[13;5u\x1b[13;7u";
      await until(() => line.typed(channel) === distinct);
      await pressEnter();
      await pressEnter("Shift");
      await pressEnter("Alt");
      await pressEnter("Control", "Shift");
      const others = `${distinct}\r\x1b\r\x1b\r\r`;
      await until(() => line.typed(channel) === others);

      await ask(channel, "\x1b[<u", "left");
      await pressEnter("Control");
      await until(() => line.typed(channel) === `${others}\r`);
    });

    test("iPad の外付けキーボードが Enter の番号で知らせる Ctrl+C と Ctrl+M は、Ctrl+Enter と取り違えない", async () => {
      await openPage(DEVICES.ipad, "iPad");
      const channel = await choose("t1");
      await tap(".xterm-screen");
      await ask(channel, "\x1b[>5u", "asked");
      for (const key of ["c", "m", "Enter"]) {
        const init = { key, keyCode: 13, ctrlKey: true, bubbles: true, cancelable: true };
        await page.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", ${JSON.stringify(init)}))`);
      }
      await until(() => line.typed(channel) === "\x03\r\x1b[13;5u");
    });

    test("帯の Ctrl のあとの Enter は、帯のボタンでも、ソフトキーボードでも、PC の Ctrl+Enter と同じに届く", async () => {
      await openPage(DEVICES.iphone);
      const channel = await choose("t1");
      await tap(".xterm-screen");
      await ask(channel, "\x1b[>5u", "asked");
      await press("Ctrl");
      await press("Enter");
      await until(() => line.typed(channel) === "\x1b[13;5u");
      await press("Ctrl");
      await pressEnter();
      await until(() => line.typed(channel) === "\x1b[13;5u\x1b[13;5u");
      expect(await stateOf("Ctrl", "aria-pressed")).toBe("false");

      await ask(channel, "\x1b[<u", "left");
      await press("Ctrl");
      await press("Enter");
      await until(() => line.typed(channel) === "\x1b[13;5u\x1b[13;5u\r");
    });
  });

  describe("ファイルを送る", () => {
    const BUTTON = key("Files");
    const NOTICE = ".notices .sending";
    const SHOT = /^image-\d{8}-\d{6}\.png$/;
    const PHOTO = /^image-\d{8}-\d{6}\.jpg$/;
    const gray = () => [40, 40, 40] as const;
    let folder: string;

    beforeAll(() => {
      folder = mkdtempSync(join(tmpdir(), "herdr-files-"));
    });
    afterAll(() => rmSync(folder, { recursive: true, force: true }));

    beforeEach(() => {
      core.files = new FakeFiles();
      bytesPerSecond = Number.POSITIVE_INFINITY;
    });

    const save = (name: string, bytes: Uint8Array | string): string => {
      const path = join(folder, name);
      writeFileSync(path, bytes);
      return path;
    };

    /** 「ファイル」を押し、選ぶ画面を開く。 */
    async function startPicking(): Promise<FileChooser> {
      const [chooser] = await Promise.all([page.waitForFileChooser(), tap(BUTTON)]);
      return chooser;
    }
    const pick = async (...paths: string[]) => (await startPicking()).accept(paths);

    const landed = (count: number) => until(() => core.files.landed.length >= count && core.files.landed.slice());
    const nameOfFirst = async () => (await landed(1))[0]?.name;
    const notice = (text: string) =>
      page.waitForFunction(`document.querySelector("${NOTICE}").innerText.includes(${JSON.stringify(text)})`);
    const pathsOf = () => core.files.landed.map(({ path }) => `${path} `).join("");
    /** 大きすぎるなどで、このブラウザでは開けない画像にする。 */
    const failToDecode = () => page.evaluate('Object.assign(window, { decode: createImageBitmap, createImageBitmap: () => Promise.reject(new Error("開けない")) })');
    const decodeAgain = () => page.evaluate("Object.assign(window, { createImageBitmap: decode })");

    /** 届いた画像を Chrome で開き、大きさと、左上・右上・左下・右下の色を見る。 */
    async function look(bytes: Uint8Array | undefined) {
      return page.evaluate(`(async () => {
        const bytes = Uint8Array.from(atob("${Buffer.from(bytes ?? []).toString("base64")}"), (char) => char.charCodeAt(0));
        const bitmap = await createImageBitmap(new Blob([bytes]));
        const { width, height } = bitmap;
        const context = new OffscreenCanvas(width, height).getContext("2d");
        context.drawImage(bitmap, 0, 0);
        const colors = [[2, 2], [width - 3, 2], [2, height - 3], [width - 3, height - 3]].map(([x, y]) => {
          const [red, green, blue] = context.getImageData(x, y, 1, 1).data;
          return red > 200 && green > 200 && blue > 200 ? "white" : red > 150 && blue < 100 ? "red" : blue > 150 && red < 100 ? "blue" : "other";
        });
        return { width, height, colors };
      })()`) as Promise<{ width: number; height: number; colors: string[] }>;
    }

    test("画像と PDF を一緒に選ぶと、選んだ順に送り、場所を貼り付ける。PDF は元のまま届く", async () => {
      await openPage(DEVICES.iphone);
      const channel = await choose("t1");
      const png = makePng(60, 40, gray);
      await pick(save("IMG 0001.PNG", png), save("報告書 final.pdf", PDF));
      const [image, pdf] = await landed(2);
      expect(image?.name).toMatch(SHOT);
      expect(Buffer.from(image?.bytes ?? [])).toEqual(png);
      expect(pdf).toMatchObject({ terminal: "t1", name: "final.pdf" });
      expect(Buffer.from(pdf?.bytes ?? [])).toEqual(PDF);
      await until(() => line.typed(channel) === pathsOf());
      await page.waitForFunction(`document.querySelector("${NOTICE}").textContent === ""`);
    });

    test("日本語の名前の文字のファイルは、日本語を除いた名前で、元のまま届く", async () => {
      await openPage(DEVICES.iphone);
      const channel = await choose("t1");
      line.data(channel, "\x1b[?2004h");
      const text = "一行目\r\n二行目\n";
      await pick(save("実験メモ.txt", text));
      const [file] = await landed(1);
      expect(file?.name).toMatch(/^file-\d{8}-\d{6}\.txt$/);
      expect(Buffer.from(file?.bytes ?? []).toString()).toBe(text);
      await until(() => line.typed(channel) === `\x1b[200~${file?.path} \x1b[201~`);
    });

    test.each(["", "\x1b[?2004h"])("敵意のある名前でも、貼り付くのは 1 つのパスだけ（%j）", async (mode) => {
      await openPage(DEVICES.iphone);
      const channel = await choose("t1");
      line.data(channel, `${mode}ready`);
      await page.waitForFunction('document.querySelector(".xterm-rows").textContent.includes("ready")');
      await pick(save("-a;$(touch pwned)`id`\x1b[201~\r\ntouch pwned\r '\".txt", "x"));
      await landed(1);
      const typed = await until(() => line.typed(channel));
      expect(typed).toBe(mode ? "\x1b[200~/state/files/t1/a_touch_pwned_id_201_touch_pwned.txt \x1b[201~" : "/state/files/t1/a_touch_pwned_id_201_touch_pwned.txt ");
    });

    /** ほかのアプリでコピーしたファイルは、Chrome の中では用意できないので、貼り付けた知らせを作る。 */
    const pasteFile = (name: string, bytes: Uint8Array | string) =>
      page.evaluate(`(() => {
        const bytes = Uint8Array.from(atob("${Buffer.from(bytes).toString("base64")}"), (char) => char.charCodeAt(0));
        const clipboardData = new DataTransfer();
        clipboardData.items.add(new File([bytes], ${JSON.stringify(name)}));
        document.querySelector("${TERMINAL}").dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
      })()`);

    describe("知らせのボタンを押しても", () => {
      const inTerminal = async () => (await page.$(`${TERMINAL}:focus`)) !== null;
      const closed = () => page.waitForFunction(`document.querySelector("${NOTICE}").textContent === ""`);

      test("PC では、端末からフォーカスが移らず、続けて打てる", async () => {
        await openPage(DEVICES.desktop);
        const channel = await choose("t1");
        await pasteFile("empty.txt", "");
        await page.locator(`${NOTICE} ::-p-text(Close)`).click();
        await closed();
        expect(await inTerminal()).toBe(true);
        await page.keyboard.type("ls");
        await until(() => line.typed(channel) === "ls");
      });

      test("iPhone では、ソフトキーボードが閉じない。知らせの文を押しても閉じない", async () => {
        await openPage(DEVICES.iphone);
        await choose("t1");
        const { x, y } = await rectOf(".xterm-screen");
        await page.touchscreen.tap(x + 100, y + 300);
        core.files.holding = true;
        await pasteFile("long.bin", Buffer.alloc(300_000, 1));
        await notice("Sending files…");
        for (const part of ["span", "button"]) {
          const { x, y, width, height } = await rectOf(`${NOTICE} ${part}`);
          await page.touchscreen.tap(x + width / 2, y + height / 2);
          expect(await inTerminal(), part).toBe(true);
        }
        await closed();
        core.files.release();
      });

      test("キーボードでは、F6 で知らせに移り、押すと端末に戻る。知らせがなければ、F6 は端末に届く", async () => {
        await openPage(DEVICES.desktop);
        const channel = await choose("t1");
        await pasteFile("empty.txt", "");
        await notice("“empty.txt”");
        await page.keyboard.press("F6");
        expect(await page.evaluate("document.activeElement.textContent")).toBe("Close");
        await page.keyboard.press("F6");
        expect(await inTerminal()).toBe(true);
        await page.keyboard.press("F6");
        await page.keyboard.press("Enter");
        await closed();
        expect(await inTerminal()).toBe(true);
        await page.keyboard.type("ls");
        await page.keyboard.press("F6");
        await until(() => line.typed(channel) === "ls\x1b[17~");
      });

      test("キーボードで移ったボタンが、送り終えて消えても、端末に戻る", async () => {
        await openPage(DEVICES.desktop);
        await choose("t1");
        core.files.holding = true;
        await pasteFile("long.bin", Buffer.alloc(300_000, 1));
        await page.waitForFunction(`document.querySelector("${NOTICE} button")?.checkVisibility({ visibilityProperty: true })`);
        await page.keyboard.press("F6");
        expect(await page.evaluate("document.activeElement.textContent")).toBe("Cancel");
        core.files.release();
        await closed();
        expect(await inTerminal()).toBe(true);
      });
    });

    describe("長い名前のファイルがいくつも送れなくても", () => {
      const long = (head: string, tail: string) => `${head}${"長い名前".repeat(18)}${tail}`;

      test.each([
        // ソフトキーボードを出した、小さな iPhone。
        { width: 375, height: 380, lines: 0 },
        { width: 375, height: 240, lines: 0 },
        { width: 667, height: 200, lines: 0 },
        // 長い文を書いた入力欄は、端末に重なって、上に伸びている。
        { width: 375, height: 380, lines: 14 },
        { width: 375, height: 240, lines: 14 },
        { width: 667, height: 200, lines: 14 },
      ])("知らせは端末の中に収まり、「閉じる」と帯をいつも押せる（$width x $height、入力欄に $lines 行）", async ({ lines, ...size }) => {
        await openPage({ ...DEVICES.iphone, ...size });
        await choose("t1");
        if (lines > 0) await press("Input");
        for (let i = 0; i < lines; i++) await page.keyboard.press("Enter");
        core.files.refuse = { kind: "internal", message: "cannot write the file: no space left on device (os error 28)" };
        const big = Buffer.alloc(8 * 1024 * 1024 + 1, 1);
        const empty = [save(long("a", ".txt"), ""), save(long("b", ".txt"), "")];
        await pick(...empty, save(long("c", ".zip"), big), save(long("d", ".zip"), big), save(long("e", ".pdf"), "x"));
        await page.waitForSelector(`${NOTICE} ::-p-text(Close)`);
        /** 並んだボタンの、いちばん右。 */
        const pressable = (selector: string) =>
          page.evaluate(`(() => {
            const button = [...document.querySelectorAll(${JSON.stringify(selector)})].at(-1);
            const { x, y, width, height } = button.getBoundingClientRect();
            return [0.1, 0.5, 0.9].every((part) => button.contains(document.elementFromPoint(x + width / 2, y + height * part)));
          })()`);
        const [notices, stage] = [await rectOf(".notices"), await rectOf(".stage")];
        const overflow = notices.y + notices.height - (stage.y + stage.height);
        const [close, keys] = [await pressable(".notices .actions button"), await pressable(".keys button")];
        expect({ overflow: Math.max(0, overflow), close, keys }).toEqual({ overflow: 0, close: true, keys: true });
        expect(await page.$eval(NOTICE, (node) => node.textContent)).toContain("“a長い名前長い名前長い名前長…前長い名前.txt”");
        // 隠れた文は、動かせば読める。
        const last = await page.$eval(`${NOTICE} .text`, (node) => {
          const text = node as unknown as { scrollTop: number; scrollHeight: number; lastElementChild: { getBoundingClientRect(): { bottom: number } } };
          text.scrollTop = text.scrollHeight;
          return text.lastElementChild.getBoundingClientRect().bottom - node.getBoundingClientRect().bottom;
        });
        expect(last).toBeLessThan(1);
        await page.locator(`${NOTICE} ::-p-text(Close)`).click();
        await page.waitForFunction(`document.querySelector("${NOTICE}").textContent === ""`);
      });
    });

    describe("撮った場所などの記録を除けない写真（Chrome での HEIC）は、送る前に聞く", () => {
      const group = `${NOTICE} [role=group]`;

      test.each([
        ["Send anyway", ["IMG_0001.HEIC"]],
        ["Don't send", []],
      ])("「%s」", async (answer, names) => {
        await openPage(DEVICES.iphone);
        const channel = await choose("t1");
        await pick(save("IMG_0001.HEIC", UNREADABLE_HEIC), save("a.txt", "a"));
        await notice("This browser can't strip the location and date metadata from “IMG_0001.HEIC”. If you send it, the metadata goes along.");
        expect(core.files.landed.map(({ name }) => name)).toEqual(["a.txt"]);
        await page.locator(`${group} ::-p-text(${answer})`).click();
        await page.waitForFunction(`document.querySelector("${NOTICE}").textContent === ""`);
        await until(() => line.typed(channel) === pathsOf());
        expect(core.files.landed.map(({ name }) => name)).toEqual(["a.txt", ...names]);
        if (names.length > 0) expect(Buffer.from(core.files.landed[1]?.bytes ?? [])).toEqual(UNREADABLE_HEIC);
      });

      test("キーボードだけで答えて、続けて打てる。読み上げでは、ボタンの前に問いがわかる", async () => {
        await openPage(DEVICES.desktop);
        const channel = await choose("t1");
        await pasteFile("IMG_0001.HEIC", UNREADABLE_HEIC);
        // 読み上げる名前から探す。
        await page.waitForSelector(`::-p-aria([name="This browser can't strip the location and date metadata from “IMG_0001.HEIC”. If you send it, the metadata goes along."][role="group"])`);
        await page.keyboard.type("look:");
        await page.keyboard.press("F6");
        expect(await page.evaluate("document.activeElement.textContent")).toBe("Don't send");
        await page.keyboard.press("Tab");
        expect(await page.evaluate("document.activeElement.textContent")).toBe("Send anyway");
        await page.keyboard.press("Enter");
        await landed(1);
        await page.waitForFunction(`document.querySelector("${NOTICE}").textContent === ""`);
        await page.keyboard.type("!");
        await until(() => line.typed(channel) === `look: ${pathsOf()}!`);
      });
    });

    test("途中で切れたら、「もう一度送る」で、送っていないものを送れる", async () => {
      await openPage(DEVICES.iphone);
      await choose("t1");
      core.files.holding = true;
      await pick(save("long.bin", Buffer.alloc(300_000, 1)));
      await until(() => core.files.received > 0);
      const before = line;
      bridge.dropAll();
      await notice("“long.bin”: Couldn't send: the connection dropped.");
      core.files.holding = false;
      await until(() => line !== before && line.attaches.length > 0);
      const channel = await accept("t1");
      await page.locator(`${NOTICE} ::-p-text(Send again)`).click();
      await until(() => line.typed(channel) === "/state/files/t1/long.bin ");
      await page.waitForFunction(`document.querySelector("${NOTICE}").textContent === ""`);
    });

    test("8 MB を超えるファイルと空のファイルは、送らずにわけを出す。残りは送る", async () => {
      await openPage(DEVICES.iphone);
      const channel = await choose("t1");
      const big = save("big.zip", Buffer.alloc(8 * 1024 * 1024 + 1, 1));
      await pick(big, save("empty.txt", ""), save("ok.txt", "ok"));
      await notice("1 sent.");
      await notice("“big.zip”: Not sent: it's over 8 MB.");
      await notice("“empty.txt”: Not sent: the file is empty.");
      expect(core.files.received).toBe(2);
      expect(line.typed(channel)).toBe("/state/files/t1/ok.txt ");
      await page.locator(`${NOTICE} button`).click();
      await page.waitForFunction(`document.querySelector("${NOTICE}").textContent === ""`);
    });

    describe("画像は", () => {
      beforeEach(async () => {
        await openPage(DEVICES.ipad);
        await choose("t1");
      });

      test("小さい PNG なら、撮った場所などの記録だけを除いて、そのまま送る", async () => {
        const records = { tEXt: "Comment\0SECRET-PLACE", eXIf: "II*\0SECRET-PLACE", iTXt: "XML:com.adobe.xmp\0\0\0\0\0SECRET-PLACE" };
        await pick(save("screenshot.png", makePng(300, 200, noise, { records })));
        expect(await nameOfFirst()).toMatch(SHOT);
        expect(Buffer.from(core.files.landed[0]?.bytes ?? [])).toEqual(makePng(300, 200, noise));
      });

      test("回して見る印のある PNG は、小さくても描き直し、見えるとおりの向きで送る", async () => {
        // 左が赤、右が青。右に 90 度回して見るので、上が赤、下が青に見える。
        const halves = (x: number) => (x < 40 ? ([220, 0, 0] as const) : ([0, 0, 220] as const));
        const eXIf = "MM\0*\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0\x06\0\0\0\0\0\0";
        const turned = makePng(80, 40, halves, { records: { eXIf } });
        const seen = { width: 40, height: 80, colors: ["red", "red", "blue", "blue"] };
        expect(await look(turned)).toEqual(seen);
        await pick(save("turned.png", turned));
        expect(await nameOfFirst()).toMatch(SHOT);
        expect(await look(core.files.landed[0]?.bytes)).toEqual(seen);
        expect(Buffer.from(core.files.landed[0]?.bytes ?? []).includes("eXIf")).toBe(false);
      });

      test("重い PNG は、長い辺を 2000 にし、軽くなれば PNG のまま送る", async () => {
        const stripes = (x: number) => (x < 1500 ? ([200, 0, 0] as const) : ([0, 0, 200] as const));
        await pick(save("wide.png", makePng(3000, 600, stripes, { compressed: false })));
        expect(await nameOfFirst()).toMatch(SHOT);
        const colors = ["red", "blue", "red", "blue"];
        expect(await look(core.files.landed[0]?.bytes)).toEqual({ width: 2000, height: 400, colors });
      });

      test("細かくて重い PNG は JPEG にし、透明なところは白にする。8 MB を超えない", async () => {
        // 左上だけが透明。
        await pick(save("noise.png", makePng(2600, 2600, (x, y) => (x < 100 && y < 100 ? [0, 0, 0, 0] : noise(x, y)))));
        expect(await nameOfFirst()).toMatch(PHOTO);
        const { width, height, colors } = await look(core.files.landed[0]?.bytes);
        expect([width, height, colors[0]]).toEqual([2000, 2000, "white"]);
        expect(core.files.landed[0]?.bytes.length).toBeLessThan(8 * 1024 * 1024);
      });

      test("重くても小さい絵は、大きくしない", async () => {
        await pick(save("small.png", makePng(900, 500, gray, { compressed: false })));
        expect(await nameOfFirst()).toMatch(SHOT);
        expect(await look(core.files.landed[0]?.bytes)).toMatchObject({ width: 900, height: 500 });
      });

      test("写真（JPEG）は、小さくても描き直し、向きを直して、撮った場所などの記録を除く", async () => {
        // 左が赤、右が青。向き 6 は、右に 90 度回して見る印なので、上が赤、下が青に見える。
        const jpeg = await page.evaluate(`(async () => {
          const canvas = new OffscreenCanvas(80, 40);
          const context = canvas.getContext("2d");
          context.fillStyle = "rgb(220, 0, 0)";
          context.fillRect(0, 0, 40, 40);
          context.fillStyle = "rgb(0, 0, 220)";
          context.fillRect(40, 0, 40, 40);
          const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 1 });
          return btoa(String.fromCharCode(...new Uint8Array(await blob.arrayBuffer())));
        })()`) as string;
        const photo = withExif(Buffer.from(jpeg, "base64"), 6, "SECRET-PLACE");
        await pick(save("IMG_0001.JPG", photo));
        expect(await nameOfFirst()).toMatch(PHOTO);
        const bytes = core.files.landed[0]?.bytes;
        expect(await look(bytes)).toEqual({ width: 40, height: 80, colors: ["red", "red", "blue", "blue"] });
        const content = Buffer.from(bytes ?? []).toString("latin1");
        expect(content).not.toMatch(/Exif|SECRET-PLACE/);
        expect(photo.toString("latin1")).toMatch(/Exif.*SECRET-PLACE/s);

        // 描き直せないときも、記録は届かず、向きは直る。画質は元のまま。
        await failToDecode();
        await pick(save("IMG_0002.JPG", photo));
        const stripped = (await landed(2))[1];
        expect(stripped?.name).toMatch(PHOTO);
        await decodeAgain();
        expect(await look(stripped?.bytes)).toEqual({ width: 40, height: 80, colors: ["red", "red", "blue", "blue"] });
        expect(Buffer.from(stripped?.bytes ?? []).toString("latin1")).not.toContain("SECRET-PLACE");
      });

      test("描き直せない PNG も、記録だけを除いて送る", async () => {
        const records = { tEXt: "Comment\0SECRET-PLACE" };
        await failToDecode();
        await pick(save("huge.png", makePng(600, 500, noise, { compressed: false, records })));
        expect(await nameOfFirst()).toMatch(SHOT);
        expect(Buffer.from(core.files.landed[0]?.bytes ?? [])).toEqual(makePng(600, 500, noise, { compressed: false }));
      });

      test("小さい GIF は、動きを残して、コメントを除く", async () => {
        const start = Buffer.from("GIF89a\x01\0\x01\0\x80\0\0\xff\0\0\0\0\0", "latin1");
        const loop = Buffer.from("!\xff\x0bNETSCAPE2.0\x03\x01\0\0\0", "latin1");
        const comment = Buffer.from("!\xfe\x0cSECRET-PLACE\0", "latin1");
        const frame = Buffer.from("!\xf9\x04\0\x0a\0\0\0,\0\0\0\0\x01\0\x01\0\0\x02\x02D\x01\0", "latin1");
        await pick(save("loop.gif", Buffer.concat([start, loop, comment, frame, frame, Buffer.from(";")])));
        expect(await nameOfFirst()).toMatch(/^image-\d{8}-\d{6}\.gif$/);
        const bytes = core.files.landed[0]?.bytes;
        expect(Buffer.from(bytes ?? [])).toEqual(Buffer.concat([start, loop, frame, frame, Buffer.from(";")]));
        expect(await look(bytes)).toMatchObject({ width: 1, height: 1 });
      });

      test("名前ではなく中身で見分ける", async () => {
        const png = makePng(60, 40, gray);
        await pick(save("script.png", "#!/bin/sh\necho hi\n"), save("notes.txt", png));
        const [script, image] = await landed(2);
        expect(script?.name).toBe("script.png");
        expect(Buffer.from(script?.bytes ?? []).toString()).toBe("#!/bin/sh\necho hi\n");
        expect(image?.name).toMatch(SHOT);
      });
    });

    describe("PC で貼り付けると", () => {
      const PNG = makePng(60, 40, gray);

      /** headless の Chrome のクリップボードは、動かしているマシンのものとは別。 */
      async function copyAndPaste(...types: string[]): Promise<number> {
        await openPage(DEVICES.desktop);
        await page.browserContext().overridePermissions(new URL(bridge.url).origin, ["clipboard-read", "clipboard-sanitized-write"]);
        const channel = await choose("t1");
        await page.evaluate(`navigator.clipboard.write([new ClipboardItem(Object.fromEntries(${JSON.stringify(types)}.map((type) => [
          type,
          type === "image/png"
            ? new Blob([Uint8Array.from(atob("${PNG.toString("base64")}"), (char) => char.charCodeAt(0))], { type })
            : new Blob(["cells"], { type }),
        ])))])`);
        await page.keyboard.down("Meta");
        await page.keyboard.press("v", { commands: ["Paste"] });
        await page.keyboard.up("Meta");
        return channel;
      }

      test("画像なら送る", async () => {
        const channel = await copyAndPaste("image/png");
        expect(await nameOfFirst()).toMatch(SHOT);
        expect(await look(core.files.landed[0]?.bytes)).toMatchObject({ width: 60, height: 40 });
        await until(() => line.typed(channel) === pathsOf());
      });

      test("キーボードだけで送れて、続けて打てる", async () => {
        const channel = await copyAndPaste("image/png");
        await landed(1);
        await until(() => line.typed(channel) === pathsOf());
        await page.keyboard.type("!");
        await until(() => line.typed(channel) === `${pathsOf()}!`);
      });

      test("文字もあれば、文字を貼り付ける", async () => {
        const channel = await copyAndPaste("text/plain", "image/png");
        await until(() => line.typed(channel) === "cells");
        expect(core.files.received).toBe(0);
      });

      /** ほかのアプリでコピーしたファイルは、Chrome の中では用意できないので、届く知らせを作る。 */
      const pasteFiles = (text: string, ...names: string[]) => pasteWith({ "text/plain": text }, ...names);
      const pasteWith = (texts: Readonly<Record<string, string>>, ...names: string[]) =>
        page.evaluate(`(() => {
          const clipboardData = new DataTransfer();
          for (const [type, text] of Object.entries(${JSON.stringify(texts)})) if (text) clipboardData.setData(type, text);
          for (const name of ${JSON.stringify(names)}) clipboardData.items.add(new File(["content"], name));
          document.activeElement.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
        })()`);

      test.each([
        { how: "コピーしたファイルだけ", text: "" },
        { how: "Finder のように、名前が文字として付いたファイル", text: "a.pdf\rb.csv" },
        { how: "Linux のファイルの一覧のように、パスが文字として付いたファイル", text: "/home/me/a.pdf\nfile:///home/me/b.csv\n" },
      ])("$how なら、すべて送る", async ({ text }) => {
        await openPage(DEVICES.desktop);
        const channel = await choose("t1");
        await pasteFiles(text, "a.pdf", "b.csv");
        await landed(2);
        await until(() => line.typed(channel) === "/state/files/t1/a.pdf /state/files/t1/b.csv ");
      });

      test("表計算の文字が、一緒に入った絵の名前と同じでも、文字を貼り付ける", async () => {
        await openPage(DEVICES.desktop);
        const channel = await choose("t1");
        await pasteWith({ "text/plain": "image.png", "text/html": "<td>image.png</td>" }, "image.png");
        await until(() => line.typed(channel) === "image.png");
        expect(core.files.received).toBe(0);
      });
    });

    describe("落とすと", () => {
      test("端末の上なら送り、フォルダは断る。続けて打てる", async () => {
        await openPage(DEVICES.desktop);
        const channel = await choose("t1");
        const inner = join(folder, "my folder");
        mkdirSync(inner, { recursive: true });
        await page.evaluate("document.activeElement.blur()");
        await dropFiles(page, ".xterm-screen", save("a b.pdf", PDF), inner);
        await notice("“my folder”: Folders can't be sent.");
        expect(line.typed(channel)).toBe("/state/files/t1/a_b.pdf ");
        await page.keyboard.type("!");
        await until(() => line.typed(channel) === "/state/files/t1/a_b.pdf !");
      });

      test("一覧の上では送らない。落としたファイルを、ブラウザが開くこともない", async () => {
        await openPage(DEVICES.desktop);
        await choose("t1");
        await dropFiles(page, ".list", save("a.txt", "a"));
        // 送る順に並ぶので、次に送ったものだけが届いていれば、一覧に落としたものは送っていない。
        await dropFiles(page, ".xterm-screen", save("b.txt", "b"));
        await landed(1);
        expect(core.files.landed.map(({ name }) => name)).toEqual(["b.txt"]);
        // ページが止めなかったファイルを、ブラウザは開く。DevTools から落としても開かないので、止めたかどうかを見る。
        const stopped = await page.evaluate(`["dragover", "drop"].map((type) => {
          const dataTransfer = new DataTransfer();
          dataTransfer.items.add(new File(["a"], "a.txt"));
          return !document.querySelector(".list").dispatchEvent(new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true }));
        })`);
        expect(stopped).toEqual([true, true]);
      });
    });

    describe("途中で", () => {
      /** 大きめのファイルを送り始め、core はまだ答えていない。 */
      async function startSending(viewport: Viewport): Promise<number> {
        await openPage(viewport);
        const channel = await choose("t1");
        core.files.holding = true;
        await pick(save("long.bin", Buffer.alloc(300_000, 1)));
        await until(() => core.files.received > 0);
        await notice("Sending files…");
        return channel;
      }

      test("別の端末に移ると、どこにも貼り付けず、送っていないと出る", async () => {
        await startSending(DEVICES.ipad);
        const channel = await choose("t2");
        await page.waitForFunction('document.querySelector(".left .sending")?.innerText.includes("“long.bin”: Not sent: you left the terminal.")');
        core.files.release();
        await until(() => core.files.unfinished === 0);
        // 届いた順に並ぶので、次に押したものだけが届いていれば、パスは貼り付けていない。
        await page.locator('.keys [aria-label="Ctrl+C"]').click();
        expect(await until(() => line.typed(channel))).toBe("\x03");
        expect(core.files.landed).toEqual([]);
      });

      test("狭い画面で一覧に戻っても、送っていないと出る", async () => {
        await startSending(DEVICES.iphone);
        await page.locator(".back").click();
        await page.waitForFunction('document.querySelector(".list > .sending")?.innerText.includes("“long.bin”: Not sent: you left the terminal.")');
        expect(await page.$eval(".list > .sending", (node) => node.getBoundingClientRect().height)).toBeGreaterThan(0);
      });

      test("切れると、送れなかったと出て、つながっても送り直さない", async () => {
        await startSending(DEVICES.iphone);
        const before = line;
        bridge.dropAll();
        await notice("“long.bin”: Couldn't send: the connection dropped.");
        core.files.holding = false;
        await until(() => line !== before && line.attaches.length > 0);
        const channel = await accept("t1");
        await page.locator('.keys [aria-label="Ctrl+C"]').click();
        expect(await until(() => line.typed(channel))).toBe("\x03");
        expect(line.calls.filter((method) => method.startsWith("terminal.put"))).toEqual([]);
        await notice("“long.bin”: Couldn't send: the connection dropped.");
      });

      test.each([
        ["入力欄から文を送ると、パスの前に空白を入れる", ["Input"], "look:", "look: "],
        ["帯の矢印と Shift+Tab を押しただけなら、空白を入れない", ["Arrows", "Up", "Shift+Tab"], "", "\x1b[A\x1b[Z"],
      ])("%s", async (_, labels, draft, typed) => {
        const channel = await startSending(DEVICES.iphone);
        await turnTo(1);
        for (const label of labels) await press(label);
        if (draft) {
          await page.keyboard.type(draft);
          await tap(SEND);
        }
        await until(() => line.typed(channel) === typed.trimEnd());
        core.files.release();
        await until(() => line.typed(channel) === `${typed}${pathsOf()}` && core.files.landed.length === 1);
      });

      test("「やめる」を押すと、何も貼り付けない", async () => {
        const channel = await startSending(DEVICES.iphone);
        await page.locator(`${NOTICE} button`).click();
        await page.waitForFunction(`document.querySelector("${NOTICE}").textContent === ""`);
        core.files.release();
        await until(() => core.files.unfinished === 0);
        await page.locator('.keys [aria-label="Ctrl+C"]').click();
        expect(await until(() => line.typed(channel))).toBe("\x03");
        expect(core.files.landed).toEqual([]);
      });

      test("端末が終わると、送れなかったと出る", async () => {
        const channel = await startSending(DEVICES.iphone);
        line.end(channel, { reason: "exited", exitCode: 0, signal: null });
        await notice("“long.bin”: Couldn't send: the terminal has ended.");
        expect(await page.$eval(BUTTON, (button) => (button as unknown as { disabled: boolean }).disabled)).toBe(true);
      });

      test("1 Mbps の回線でも、打った文字は 1 秒待たずに届く", async () => {
        await openPage(DEVICES.desktop);
        const channel = await choose("t1");
        bytesPerSecond = 125_000;
        await dropFiles(page, ".xterm-screen", save("slow.bin", Buffer.alloc(1024 * 1024, 1)));
        // かたまりが大きくなりきってから測る。
        await until(() => core.files.received > 100_000);
        const waits: number[] = [];
        for (const key of "abcde") {
          const startedAt = performance.now();
          await page.keyboard.type(key);
          await vi.waitUntil(() => line.typed(channel).includes(key), { timeout: 10_000, interval: 5 });
          waits.push(performance.now() - startedAt);
        }
        expect(core.files.landed).toEqual([]);
        expect(Math.max(...waits)).toBeLessThan(1_000);
      });
    });

    describe("選ぶ画面を開いている間に", () => {
      /** 選ぶ欄を、押したときのまま置いてある。ページから外れた欄に選んだものが届くかは、ブラウザで違う。 */
      let expectFieldKept: () => Promise<void>;
      async function startHere(): Promise<FileChooser> {
        const chooser = await startPicking();
        const field = await page.$(".picker");
        expectFieldKept = async () => expect(await field?.evaluate((node) => node.isConnected)).toBe(true);
        return chooser;
      }

      test("切れても、つながり直したら、選んだものを同じ端末に送る", async () => {
        await openPage(DEVICES.iphone);
        await choose("t1");
        const chooser = await startHere();
        await drop();
        await expectFieldKept();
        await chooser.accept([save("photo.bin", "x")]);
        await notice("Files will be sent once connected.");
        const channel = await accept("t1");
        await until(() => line.typed(channel) === "/state/files/t1/photo.bin ");
      });

      test("帯をめくって、入力欄を開いても、選んだものを送る", async () => {
        await openPage(DEVICES.iphone);
        const channel = await choose("t1");
        const chooser = await startHere();
        await turnTo(2);
        await press("Input");
        await expectFieldKept();
        await chooser.accept([save("photo.bin", "x")]);
        await until(() => line.typed(channel) === "/state/files/t1/photo.bin ");
      });

      test.each([
        ["別の端末に移ると", DEVICES.ipad, () => choose("t2"), ".left .sending"],
        ["一覧に戻ると", DEVICES.iphone, () => page.goBack(), ".list > .sending"],
      ])("%s、どこにも貼り付けず、送っていないと出る", async (_, viewport, leave, where) => {
        await openPage(viewport);
        const channel = await choose("t1");
        const chooser = await startHere();
        await leave();
        await expectFieldKept();
        await chooser.accept([save("photo.bin", "x")]);
        await page.waitForFunction(`document.querySelector("${where}")?.innerText.includes("“photo.bin”: Not sent: you left the terminal.")`);
        expect([core.files.received, line.typed(channel), line.typed(channel + 1)]).toEqual([0, "", ""]);
      });
    });

    describe("「ファイル」のボタンは", () => {
      test.each([DEVICES.iphone, DEVICES.ipad])("見出しではなく、帯の右端に、いつも見えている。メニューが、そこから出る（幅 $width）", async (viewport) => {
        await openPage(viewport);
        await choose("t1");
        expect(await page.$$eval(".bar button, .stage button", (buttons) => buttons.map((button) => button.textContent))).not.toContain("Files");
        await page.evaluate("showKeyboard(500, 60)");
        await (await startPicking()).cancel();
        const [button, picker] = [await rectOf(BUTTON), await rectOf(".picker")];
        expect(viewport.width - (button.x + button.width)).toBeLessThan(6);
        expect(picker).toEqual(button);
      });

      test("入力欄を出していても、パスは欄ではなく端末に貼り付く。書きかけの文は残る", async () => {
        await openPage(DEVICES.iphone);
        const channel = await choose("t1");
        await press("Input");
        await page.keyboard.type("look");
        await pick(save("a.txt", "a"));
        await until(() => line.typed(channel) === "/state/files/t1/a.txt ");
        expect([await textIn(FIELD), await isFocused(FIELD)]).toEqual(["look", true]);
        // 送り終えてから押せば、パスのあとに続く。
        await tap(SEND);
        await until(() => line.typed(channel) === "/state/files/t1/a.txt look");
      });

      test("PC にはない", async () => {
        await openPage(DEVICES.desktop);
        await choose("t1");
        const named = await page.$$eval("button", (buttons) =>
          buttons.filter((button) => button.getClientRects().length > 0).map((button) => `${button.textContent}${button.getAttribute("aria-label") ?? ""}`),
        );
        expect(named.filter((name) => name.includes("Files"))).toEqual([]);
      });

      test("切れている間は押せず、押してもソフトキーボードが閉じない。押せるときも閉じない", async () => {
        await openPage(DEVICES.iphone);
        const channel = await choose("t1");
        await tap(".xterm-screen");
        await pick(save("a.txt", "a"));
        await until(() => line.typed(channel) === "/state/files/t1/a.txt ");
        expect(await isFocused(TERMINAL)).toBe(true);

        await drop();
        await page.waitForSelector(`${BUTTON}:disabled`);
        await tap(BUTTON);
        expect(await isFocused(TERMINAL)).toBe(true);
      });

      test("キーボードをしまって選べば、送ったあとも出さない", async () => {
        await openPage(DEVICES.iphone);
        const channel = await choose("t1");
        await pick(save("a.txt", "a"));
        await until(() => line.typed(channel) === "/state/files/t1/a.txt ");
        expect(await page.evaluate("document.activeElement === document.body")).toBe(true);
      });
    });
  });

  describe("人の操作がない間", () => {
    /** 休ませるまでの時間。Chrome が込み合っても、操作と操作の間には届かない長さ。 */
    const IDLE = 5_000;
    // 分の数だけは、縮めた時間から出る（本番は 30）。
    const NOTICE = 'document.body.innerText.includes("minutes without activity. Touch or press any key to reconnect.")';

    /** 休むまで待って、そのあと `act` で起こす。戻った先の端末のチャネルを返す。 */
    async function restThenWake(act: () => unknown): Promise<number> {
      await page.waitForFunction(NOTICE, { timeout: IDLE + 10_000 });
      const before = line;
      await act();
      await until(() => line !== before && line.attaches.length > 0);
      expect(line.attaches).toMatchObject([{ terminal: "t1", resumed: true }]);
      const channel = await accept("t1");
      await page.waitForFunction(`!(${NOTICE})`);
      return channel;
    }

    test("操作がないと休んで知らせが出る。キーで戻り、そのキーは端末に送らない", async () => {
      await openPage(DEVICES.desktop, "MacIntel", IDLE);
      const channel = await choose("t1");
      await page.keyboard.type("ls");
      await until(() => line.typed(channel) === "ls");

      const next = await restThenWake(() => page.keyboard.press("x"));
      // 起こしたキーが端末に届いていれば、ここで "xy" になる。
      await page.keyboard.type("y");
      await until(() => line.typed(next) === "y");
      await pause(300);
      expect(line.typed(next)).toBe("y");
    });

    test("タップでも戻る", async () => {
      await openPage(DEVICES.iphone, "MacIntel", IDLE);
      await choose("t1");
      await restThenWake(() => tap(".stage"));
    });

    test("Keyboard を押して起こすと、つなぎ直したあとも端末にフォーカスが残り、1 度でキーボードが出る", async () => {
      await openPage(DEVICES.iphone, "MacIntel", IDLE);
      await choose("t1");
      await page.evaluate('document.addEventListener("focusout", () => { window.lostFocus = (window.lostFocus ?? 0) + 1; })');
      await restThenWake(() => press("Keyboard"));
      await pause(500);
      expect(await page.evaluate("window.lostFocus ?? 0")).toBe(0);
      expect(await isFocused(TERMINAL)).toBe(true);
      expect(await stateOf("Keyboard", "aria-pressed")).toBe("true");
    });
  });
});
