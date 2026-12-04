// 公開するものと同じ画面を headless の Chrome で開き、偽の core につないで確かめる。本物の端末には触れない。
import { existsSync } from "node:fs";
import { join } from "node:path";
import puppeteer, { type Browser, type Page, type Viewport } from "puppeteer-core";
import { build } from "vite";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { FakeSocket, terminal } from "../../src/web/test/fake-hub.ts";
import { type Bridge, builtPage, startBridge } from "./bridge.ts";
import { CHROME, DEVICES } from "./chrome.ts";
import type { Connect } from "./machines.ts";

const ROOT = join(import.meta.dirname, "../..");
/** dist/web は、同時に動くほかのテストが読む。 */
const BUILT = "dist/page-test";

const core = { silent: false, refuseHello: null, terminals: [terminal("t1"), terminal("t2")] };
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

  async function openPage(viewport: Viewport): Promise<void> {
    page = await (await browser.createBrowserContext()).newPage();
    page.setDefaultTimeout(10_000);
    problems = [];
    page.on("pageerror", (error) => problems.push(String(error)));
    await page.setViewport(viewport);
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
});
