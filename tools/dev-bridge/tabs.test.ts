// タブの段を、headless の Chrome で、偽の core につないで確かめる。本物の端末とアプリには触れない。
// 環境変数 SHOTS_DIR があれば、画面を PNG で残す。
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import puppeteer, { type Browser, type Page, type Viewport } from "puppeteer-core";
import { build } from "vite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { Terminal } from "../../src/protocol/index.ts";
import { type Attach, type ExecCall, FakeExecs, FakeFiles, FakeLayout, FakeRuns, FakeSocket, terminal } from "../../src/web/test/fake-hub.ts";
import { type Bridge, builtPage, startBridge } from "./bridge.ts";
import { CHROME, DEVICES } from "./chrome.ts";
import type { Connect } from "./machines.ts";

const ROOT = join(import.meta.dirname, "../..");
/** ほかのテストが使う dist と分ける。 */
const BUILT = "dist/tabs-test";
const SHOTS = process.env.SHOTS_DIR;

const block = (address: string) => ({ id: `p-${address}`, type: "block", content: { terminal: address } });
const tab = (id: string, name: string, ...addresses: string[]) => ({ id, name, root: { id: `r-${id}`, type: "row", children: addresses.map(block) } });
const layoutOf = (...tabs: object[]) => ({ spaces: [{ id: "spweb", name: "web", folder: "/home/me/web", tabs }] });
const LAYOUT = layoutOf(tab("tbdev", "dev", "t1"), tab("tblogs", "logs", "t2"));

type Core = {
  silent: boolean;
  refuseHello: null;
  terminals: Terminal[];
  files: FakeFiles;
  layout: FakeLayout;
  exec: FakeExecs;
  runs: FakeRuns;
  /** 今の接続。 */
  line?: FakeSocket;
};

let box: Core;

/** core に代わって、つなぐ頼みにすぐ答え、初めの画面を送る。 */
const connect: Connect = (receive, closed) => {
  const socket = new FakeSocket("ws://core/ws/box", box);
  socket.addEventListener("message", (event) => receive(new Uint8Array((event as MessageEvent).data)));
  socket.addEventListener("close", () => closed(1011));
  socket.open();
  box.line = socket;
  const answered = new Set<Attach>();
  return {
    write(bytes) {
      socket.send(bytes);
      for (const attach of socket.attaches) {
        if (answered.has(attach)) continue;
        answered.add(attach);
        attach.accept();
        socket.data(attach.channel, `${attach.terminal}$ `);
      }
    },
    end() {},
  };
};

const line = () => {
  if (!box.line) throw new Error("つながっていない");
  return box.line;
};

const isStatus = ({ argv }: ExecCall) => argv[0] === "herdr-app" && argv[1] === "status";

const until = <T>(read: () => T) => vi.waitUntil(read, { timeout: 10_000 });

describe.skipIf(!existsSync(CHROME))("タブの段", { timeout: 30_000 }, () => {
  let bridge: Bridge;
  let browser: Browser;
  let page: Page;
  let problems: string[];

  beforeAll(async () => {
    await build({ configFile: join(ROOT, "vite.config.ts"), root: join(ROOT, "src/web"), build: { outDir: join(ROOT, BUILT) }, logLevel: "warn" });
    bridge = await startBridge(0, { box: connect }, () => builtPage(BUILT));
    browser = await puppeteer.launch({ executablePath: CHROME, headless: true });
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await bridge?.close();
  });

  beforeEach(() => {
    box = {
      silent: false,
      refuseHello: null,
      terminals: [terminal("t1", { title: "zsh" }), terminal("t2", { title: "zsh" })],
      files: new FakeFiles(),
      layout: new FakeLayout(),
      exec: new FakeExecs(),
      runs: new FakeRuns(),
    };
    box.layout.write(LAYOUT);
    box.exec.answer = (call) => (isStatus(call) ? { code: 0, stdout: "{}" } : { refuse: "spawn_failed" });
    problems = [];
  });

  afterEach(async () => {
    await page.browserContext().close();
    expect(problems).toEqual([]);
  });

  async function openWeb(viewport: Viewport): Promise<void> {
    page = await (await browser.createBrowserContext()).newPage();
    page.setDefaultTimeout(10_000);
    page.on("pageerror", (error) => problems.push(String(error)));
    await page.setViewport(viewport);
    await page.goto(bridge.url);
    await page.locator('[data-space="spweb"]').click();
    await page.waitForFunction('document.querySelector(".xterm-rows")?.textContent.includes("$")');
  }

  const shot = async (name: string) => {
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) });
  };
  const tabNames = () => page.$$eval(".tabs .tab .name", (names) => names.map((name) => name.textContent ?? ""));
  const current = () => page.$eval('.tab[aria-current="true"] .name', (name) => name.textContent);
  /** 見えている端末が打った合図（`t1$ `）。 */
  const onScreen = () => page.$$eval(".slot .xterm-rows", (rows) => rows.map((row) => row.textContent?.trim() ?? ""));

  test("端末が終わると、その端末とタブが消え、ほかのタブに移る", async () => {
    await openWeb(DEVICES.desktop);
    expect([await tabNames(), await current()]).toEqual([["dev", "logs"], "dev"]);
    expect(await onScreen()).toEqual(["t1$"]);

    // 人が `exit` を打ち、プログラムが終わった。アプリが動いていなくても、core はこれを流す。
    line().event("finished", "t1", {});
    await until(async () => (await tabNames()).join() === "logs");
    await until(async () => (await onScreen()).join() === "t2$");
    expect(await current()).toBe("logs");
    await shot("pc-after-exit");
  });

  test("space にタブがなくなれば、一覧に戻る", async () => {
    box.layout.write(layoutOf(tab("tbdev", "dev", "t1")));
    await openWeb(DEVICES.desktop);
    line().event("finished", "t1", {});
    await until(async () => (await page.$(".tabs .tab")) === null);
    // アプリが並びを書き直すのを少し待ってから、一覧に戻る。
    await until(async () => (await page.$eval(".workspace", (view) => view.getAttribute("data-view"))) === "list");
    expect(await page.$$eval(".slot", (slots) => slots.length)).toBe(0);
  });
});
