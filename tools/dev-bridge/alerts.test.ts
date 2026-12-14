// 見ていない端末の知らせ（ui/Alerts.tsx）を、headless の Chrome で、偽の core につないで確かめる。
import { existsSync } from "node:fs";
import { join } from "node:path";
import puppeteer, { type Browser, type BrowserContext, type Page, type Viewport } from "puppeteer-core";
import { build } from "vite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { Terminal } from "../../src/protocol/index.ts";
import { type Attach, FakeFiles, FakeLayout, FakeSocket, terminal } from "../../src/web/test/fake-hub.ts";
import { type Bridge, builtPage, startBridge } from "./bridge.ts";
import { CHROME, DEVICES } from "./chrome.ts";
import type { Connect } from "./machines.ts";

const ROOT = join(import.meta.dirname, "../..");
/** dist/web と、ほかのテストの出し先とは別にする。 */
const BUILT = "dist/alerts-test";

const agent = (address: string, state: string) => terminal(address, { status: { state, msg: "", app: "claude" }, turn: 3, title: address });
const block = (address: string) => ({ id: `p-${address}`, type: "block", content: { terminal: address } });
const LAYOUT = {
  spaces: [
    {
      id: "web",
      name: "web",
      tabs: [
        { id: "dev", name: "dev", root: { type: "row", children: [block("t1")] } },
        { id: "logs", name: "logs", root: { type: "row", children: [block("t2")] } },
      ],
    },
    { id: "api", name: "api", tabs: [{ id: "main", name: "main", root: { type: "row", children: [block("t3")] } }] },
    { id: "docs", name: "docs", tabs: [{ id: "main", name: "main", root: { type: "row", children: [block("t4")] } }] },
    { id: "blog", name: "blog", tabs: [{ id: "main", name: "main", root: { type: "row", children: [block("t5")] } }] },
  ],
};

const core = { silent: false, refuseHello: null, terminals: [] as Terminal[], files: new FakeFiles(), layout: new FakeLayout() };
let line: FakeSocket;

const box: Connect = (receive, closed) => {
  const socket = new FakeSocket("ws://core/ws/box", core);
  socket.addEventListener("message", (event) => receive(new Uint8Array((event as MessageEvent).data)));
  socket.addEventListener("close", () => closed(1011));
  socket.open();
  line = socket;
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

const until = <T>(read: () => T) => vi.waitUntil(read, { timeout: 10_000 });

/** 端末の状態を変える。 */
const status = (address: string, state: string, msg = "") => line.event("status", address, { status: { state, msg, app: "claude" }, status_ms: 1 });

describe.skipIf(!existsSync(CHROME))("見ていない端末の知らせ", { timeout: 30_000 }, () => {
  let bridge: Bridge;
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;

  beforeAll(async () => {
    await build({ configFile: join(ROOT, "vite.config.ts"), root: join(ROOT, "src/web"), build: { outDir: join(ROOT, BUILT) }, logLevel: "warn" });
    bridge = await startBridge(0, { box }, () => builtPage(BUILT));
    browser = await puppeteer.launch({ executablePath: CHROME, headless: true });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await bridge?.close();
  });

  beforeEach(() => {
    core.terminals = ["t1", "t2", "t3", "t4", "t5"].map((address) => agent(address, "working"));
    core.layout.write(LAYOUT);
  });

  afterEach(async () => {
    await context.close();
  });

  async function openPage(device: Viewport): Promise<void> {
    context = await browser.createBrowserContext();
    page = await context.newPage();
    page.setDefaultTimeout(10_000);
    await page.setViewport(device);
    await page.goto(bridge.url);
    await page.locator('[data-space="web"]').click();
    await page.waitForFunction('document.querySelector(".slot .xterm-screen")?.textContent.includes("t1$")');
  }

  /** 出ている帯。上から順に、space と言葉。「+N more」も入る。 */
  const alerts = () => page.$$eval(".alerts > *", (items) => items.reverse().map((item) => item.textContent?.trim() ?? ""));

  test("ほかのタブの端末が入力を待ち始めたら帯が出て、押すとその端末が開き、帯は消える", async () => {
    await openPage(DEVICES.desktop);
    status("t2", "blocked", "Allow Bash?");
    await until(async () => (await alerts()).length > 0);
    expect(await alerts()).toEqual(["webAllow Bash?"]);
    expect(await page.$eval(".alert", (item) => item.getAttribute("data-alert"))).toBe("blocked");

    await page.locator(".alert .open").click();
    await page.waitForFunction('document.querySelector(".slot .xterm-screen")?.textContent.includes("t2$")');
    await until(async () => (await alerts()).length === 0);
  });

  test("見ている端末が待ち始めても、作業中に変わっても、帯は出ない", async () => {
    await openPage(DEVICES.desktop);
    status("t1", "blocked", "Allow Bash?");
    status("t3", "idle");
    status("t3", "working");
    // 次の変化の帯が出たら、前の変化も描き終えている。
    status("t4", "done", "Finished");
    await until(async () => (await alerts()).length > 0);
    expect(await alerts()).toEqual(["docsFinished"]);
  });

  test("× で消す。4 件目からは「+N more」にまとめ、押すと全部並べる", async () => {
    await openPage(DEVICES.desktop);
    for (const address of ["t2", "t3", "t4", "t5"]) status(address, "blocked", `${address} asks`);
    await until(async () => (await alerts()).length === 4);
    expect(await alerts()).toEqual(["blogt5 asks", "docst4 asks", "apit3 asks", "+1 more"]);

    await page.locator(".alert:not(.rest) ::-p-aria(Dismiss)").click();
    await until(async () => (await alerts()).length === 3);
    // まとめていた t2 が、消した t3 の代わりに並ぶ。
    expect(await alerts()).toEqual(["blogt5 asks", "docst4 asks", "webt2 asks"]);

    // 消した端末も、作業に戻ってからまた待ち始めたら、知らせ直す。
    status("t3", "working");
    status("t3", "blocked", "again");
    await until(async () => (await alerts()).includes("+1 more"));
    expect(await alerts()).toEqual(["apiagain", "blogt5 asks", "docst4 asks", "+1 more"]);
    await page.locator(".alert.rest").click();
    await until(async () => (await alerts()).length === 4);
    expect(await alerts()).toEqual(["apiagain", "blogt5 asks", "docst4 asks", "webt2 asks"]);
  });

  test("ほかで見られて「完了」でなくなったら、帯は消える", async () => {
    await openPage(DEVICES.desktop);
    status("t2", "done", "Finished");
    await until(async () => (await alerts()).length > 0);
    line.event("labels", "t2", { labels: { "herdr.seen": "3" } });
    await until(async () => (await alerts()).length === 0);
  });

  /** 設定の窓で、知らせの場所を上の中央にする。 */
  async function chooseTopCenter(): Promise<void> {
    await page.locator("::-p-aria(Settings)").click();
    await page.locator(".settings-nav ::-p-text(Notices)").click();
    await page.locator("::-p-text(Top center)").click();
    await page.keyboard.press("Escape");
    await page.waitForFunction('!document.querySelector(".settings")');
  }

  test("設定で上の中央を選ぶと、端末の側の上の真ん中に出る。開き直しても続く", async () => {
    await openPage(DEVICES.desktop);
    await chooseTopCenter();
    status("t2", "blocked", "Allow Bash?");
    await until(async () => (await alerts()).length > 0);
    const place = () =>
      page.$eval(".alerts", (item) => {
        const box = item.getBoundingClientRect();
        const stage = document.querySelector(".stage")?.getBoundingClientRect();
        return stage && { top: box.top - stage.top, center: Math.round(box.left + box.width / 2 - (stage.left + stage.width / 2)) };
      });
    expect(await place()).toEqual({ top: 14, center: 0 });

    await page.reload();
    await page.waitForSelector('[data-space="web"]');
    expect(await page.evaluate('localStorage.getItem("herdr-web-app.alerts-place")')).toBe('"top-center"');
  });

  test("iPhone の一覧で上の中央を選ぶと、画面の上に幅いっぱいで出る", async () => {
    await openPage(DEVICES.iphone);
    await page.locator(".back").click();
    await chooseTopCenter();
    status("t3", "blocked", "Allow Bash?");
    await until(async () => (await alerts()).length > 0);
    const box = await page.$eval(".alerts", (item) => {
      const { left, right, top } = item.getBoundingClientRect();
      return { left, right: innerWidth - right, top };
    });
    expect(box).toEqual({ left: 10, right: 10, top: 10 });
  });

  test("iPhone の一覧でも、画面の下に幅いっぱいで出て、押すとその端末を開く", async () => {
    await openPage(DEVICES.iphone);
    await page.locator(".back").click();
    status("t3", "blocked", "Allow Bash?");
    await until(async () => (await alerts()).length > 0);
    const box = await page.$eval(".alerts", (item) => {
      const { left, right, bottom } = item.getBoundingClientRect();
      return { left, right: innerWidth - right, bottom: innerHeight - bottom };
    });
    expect(box).toEqual({ left: 10, right: 10, bottom: 10 });
    await page.locator(".alert .open").click();
    await page.waitForFunction('document.querySelector(".slot .xterm-screen")?.textContent.includes("t3$")');
    await until(async () => (await alerts()).length === 0);
  });
});
