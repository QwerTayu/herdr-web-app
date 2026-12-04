// 公開するものと同じ画面を headless の Chrome で開き、偽の core につないで確かめる。本物の端末には触れない。
import { existsSync } from "node:fs";
import { join } from "node:path";
import puppeteer, { type Browser, type Page, type Viewport } from "puppeteer-core";
import { build } from "vite";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { FakeFiles, FakeSocket, terminal } from "../../src/web/test/fake-hub.ts";
import { type Bridge, builtPage, startBridge } from "./bridge.ts";
import { CHROME, DEVICES } from "./chrome.ts";
import type { Connect } from "./machines.ts";

const ROOT = join(import.meta.dirname, "../..");
/** dist/web は、同時に動くほかのテストが読む。 */
const BUILT = "dist/page-test";

const core = { silent: false, refuseHello: null, terminals: [terminal("t1"), terminal("t2")], files: new FakeFiles() };
/** 画面と core の、今の接続。 */
let line: FakeSocket;
const box: Connect = (receive, closed) => {
  const socket = new FakeSocket("ws://core/ws/box", core);
  socket.addEventListener("message", (event) => receive(new Uint8Array((event as MessageEvent).data)));
  socket.addEventListener("close", () => closed(1011));
  socket.open();
  line = socket;
  return { write: (bytes) => socket.send(bytes), end() {} };
};

/** ほかのテストと同時に動くと、Chrome が答えるまでに間があく。 */
const until = <T>(read: () => T) => vi.waitUntil(read, { timeout: 10_000 });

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

  async function openPage(viewport: Viewport, platform = "MacIntel"): Promise<void> {
    page = await (await browser.createBrowserContext()).newPage();
    page.setDefaultTimeout(10_000);
    problems = [];
    page.on("pageerror", (error) => problems.push(String(error)));
    await page.setViewport(viewport);
    await page.setUserAgent({ platform });
    await page.goto(bridge.url);
  }

  /** つなぐ頼みを待って、core の代わりに答える。最初の画面を写し終えるまで待つ。 */
  async function accept(address: string): Promise<number> {
    const attach = await until(() => line.attaches.findLast(({ terminal }) => terminal === address));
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

  test.each([
    ["このブラウザの登録を外す", "外す"],
    ["すべてのブラウザの登録を外す", "すべて外す"],
  ])("登録のない手元のサーバーで「%s」を押しても、外せなかったと出るだけで、端末を使い続けられる", async (...labels) => {
    await openPage(DEVICES.desktop);
    for (const label of labels) {
      await page.waitForFunction("document.getAnimations().length === 0");
      await page.locator(`::-p-aria([name="${label}"][role="button"])`).click();
    }
    await page.waitForFunction('document.body.innerText.includes("外せたかどうかわかりません")');
    expect(page.url()).toBe(bridge.url);
    const channel = await choose("t1");
    await page.keyboard.type("ls");
    await until(() => line.typed(channel) === "ls");
  });

  test("「すべてのブラウザの登録を外す」を素早く 2 回押しても、確かめを飛ばして外さない", async () => {
    // 一覧が画面より長いと、「すべて外す」が同じ場所に出る。
    await openPage({ ...DEVICES.iphone, height: 300 });
    await page.waitForSelector('[data-address="t2"]');
    const posts: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST") posts.push(new URL(request.url()).pathname);
    });
    await page.evaluate('document.querySelector(".unregister:last-child").scrollIntoView()');
    const { x, y, width, height } = await rectOf(".unregister:last-child");
    const tap = () => page.touchscreen.tap(x + width * 0.9, y + height / 2);
    await tap();
    await tap();
    await page.waitForFunction('document.querySelector(".unregister-ask") && document.getAnimations().length === 0');
    expect(posts).toEqual([]);
    await tap();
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

  const TERMINAL = ".xterm-helper-textarea";
  const PASTE = ".keys .paste";
  const FIELD = ".paste-field textarea";
  const SEND = ".paste-field [type=submit]";

  /** 「貼り付け」を押したあと、クリップボードを読み終えるか断られるかを、テストが決める。 */
  const holdClipboard = () =>
    page.evaluate(
      "navigator.clipboard.readText = () => new Promise((resolve, reject) => Object.assign(window, { clipboard: { resolve, reject } }))",
    );

  describe("端末の下の帯", () => {
    const tap = async (selector: string) => {
      const { x, y, width, height } = await rectOf(selector);
      await page.touchscreen.tap(x + width / 2, y + height / 2);
    };
    const isFocused = async (selector: string) => (await page.$(`${selector}:focus`)) !== null;
    const textIn = (selector: string) => page.$eval(selector, (field) => (field as unknown as { value: string }).value);

    /** 切れて、つなぎ直した先の core の返事を待っているところ。 */
    async function drop(): Promise<void> {
      const before = line;
      bridge.dropAll();
      await until(() => line !== before && line.attaches.length > 0);
    }

    test("切れている間は押せず、押してもソフトキーボードが閉じない", async () => {
      await openPage(DEVICES.iphone);
      await choose("t1");
      await page.locator(".xterm-screen").click();
      expect(await isFocused(TERMINAL)).toBe(true);
      await drop();
      expect(await page.$$eval(".keys button:not(:disabled)", (buttons) => buttons.length)).toBe(0);
      await tap('.keys [aria-label="Ctrl+C"]');
      expect(await isFocused(TERMINAL)).toBe(true);

      const channel = await accept("t1");
      await page.locator('.keys [aria-label="Ctrl+C"]').click();
      await until(() => line.typed(channel) === "\x03");
    });

    test("貼り付ける欄の文字は、切れている間は送れずに残り、つながったら送れる", async () => {
      await openPage(DEVICES.iphone);
      await choose("t1");
      await holdClipboard();
      await page.locator(PASTE).click();
      await page.evaluate("clipboard.reject()");
      await page.waitForSelector(FIELD);
      await page.keyboard.type("long text");
      await drop();
      await tap(SEND);
      expect(await textIn(FIELD)).toBe("long text");
      expect(await isFocused(FIELD)).toBe(true);

      const channel = await accept("t1");
      await page.locator(SEND).click();
      await until(() => line.typed(channel) === "long text");
      await page.waitForSelector(PASTE);
      expect(await isFocused(TERMINAL)).toBe(true);
    });

    test("クリップボードを読む間に切れたら、読んだ文字を欄に残す", async () => {
      await openPage(DEVICES.iphone);
      await choose("t1");
      await holdClipboard();
      await page.locator(PASTE).click();
      await drop();
      await page.evaluate('clipboard.resolve("long text")');
      await page.waitForSelector(FIELD);
      expect(await textIn(FIELD)).toBe("long text");
    });
  });

  describe("貼り付けの途中で別の端末に移ったら", () => {
    test("貼り付ける欄の文字を、移った先に持ち込まない", async () => {
      await openPage(DEVICES.ipad);
      await choose("t1");
      await holdClipboard();
      await page.locator(PASTE).click();
      await page.evaluate("clipboard.reject()");
      await page.waitForSelector(FIELD);
      await page.keyboard.type("for t1");
      await choose("t2");
      await page.waitForSelector(PASTE);
      expect(await page.$(FIELD)).toBeNull();
    });

    test("読み終えたクリップボードを、移った先に貼り付けない", async () => {
      await openPage(DEVICES.ipad);
      await choose("t1");
      await holdClipboard();
      await page.locator(PASTE).click();
      const channel = await choose("t2");
      await page.evaluate('clipboard.resolve("for t1")');
      // 届いた順に並ぶので、次に押したものだけが届いていれば、貼り付けは送っていない。
      await page.locator('.keys [aria-label="Ctrl+C"]').click();
      expect(await until(() => line.typed(channel))).toBe("\x03");
      expect(await page.$(FIELD)).toBeNull();
    });
  });

  describe("PC の Ctrl+C と Ctrl+V", () => {
    /** headless の Chrome のクリップボードは、動かしているマシンのものとは別。 */
    const clipboard = {
      read: () => page.evaluate("navigator.clipboard.readText()"),
      write: (text: string) => page.evaluate(`navigator.clipboard.writeText(${JSON.stringify(text)})`),
    };

    /** `command` は、ページが止めなければ、その OS のブラウザがすること。動かしている OS にかかわらず、させる。 */
    async function press(key: string, command: string, { shift = false, times = 1 } = {}): Promise<void> {
      await page.keyboard.down("Control");
      if (shift) await page.keyboard.down("Shift");
      for (let i = 0; i < times; i++) await page.keyboard.down(key as "c", { commands: [command] });
      await page.keyboard.up(key as "c");
      if (shift) await page.keyboard.up("Shift");
      await page.keyboard.up("Control");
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
      await press("c", "Copy", { times: 3 });
      await page.waitForFunction('!document.querySelector(".xterm-selection div")');
      expect(await clipboard.read()).toBe("hello");
      await press("c", "Copy");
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
  });
});
