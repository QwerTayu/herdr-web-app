// Agents の一覧の、状態が変わってからの時間とピンを、headless の Chrome で、偽の core につないで確かめる。
import { existsSync } from "node:fs";
import { join } from "node:path";
import puppeteer, { type Browser, type BrowserContext, type Page } from "puppeteer-core";
import { build } from "vite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { Terminal } from "../../src/protocol/index.ts";
import { FakeFiles, FakeLayout, FakeSocket, terminal } from "../../src/web/test/fake-hub.ts";
import { type Bridge, builtPage, startBridge } from "./bridge.ts";
import { CHROME, DEVICES } from "./chrome.ts";
import type { Connect } from "./machines.ts";

const ROOT = join(import.meta.dirname, "../..");
/** dist/web と、ほかのテストの出し先とは別にする。 */
const BUILT = "dist/pin-test";
const MINUTE = 60_000;

/** `minutes` 分前に状態が変わったエージェント。core は時刻を `status_ms` で送る。 */
const agent = (address: string, state: string, minutes: number | null, labels: Record<string, string> = {}): Terminal =>
  terminal(address, {
    status: { state, msg: "", app: "claude" },
    turn: 3,
    title: address,
    labels: { "herdr.seen": "3", ...labels },
    ...({ status_ms: minutes === null ? null : Date.now() - minutes * MINUTE } as Partial<Terminal>),
  });
const block = (address: string) => ({ id: `p-${address}`, type: "block", content: { terminal: address } });
const LAYOUT = {
  spaces: [
    {
      id: "web",
      name: "web",
      tabs: [{ id: "dev", name: "dev", root: { type: "row", children: ["t1", "t2", "t3", "t4"].map(block) } }],
    },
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
  return {
    write(bytes) {
      socket.send(bytes);
    },
    end() {},
  };
};

const until = <T>(read: () => T) => vi.waitUntil(read, { timeout: 10_000 });

describe.skipIf(!existsSync(CHROME))("Agents の時間とピン", { timeout: 30_000 }, () => {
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
    core.terminals = [agent("t1", "working", 12), agent("t2", "idle", 0.5), agent("t3", "idle", 3 * 60 + 5), agent("t4", "idle", null)];
    core.layout.write(LAYOUT);
  });

  afterEach(async () => {
    await context.close();
  });

  async function open(device: keyof typeof DEVICES): Promise<void> {
    context = await browser.createBrowserContext();
    page = await context.newPage();
    page.setDefaultTimeout(10_000);
    await page.setViewport(DEVICES[device]);
    await page.goto(bridge.url);
    if (device === "iphone") await page.locator(".segments .tab ::-p-text(Agents)").click();
    await page.waitForSelector('.agents [data-address="t1"]');
  }

  /** 行ごとの、住所と出ている時間。 */
  const times = () =>
    page.$$eval(".agents li.agent", (rows) =>
      rows.map((row) => `${row.querySelector(".row")?.getAttribute("data-address")} ${row.querySelector(".since")?.textContent}`),
    );
  const headings = () => page.$$eval(".agents h3", (heads) => heads.map((head) => head.textContent));
  const pinOf = (address: string) => `.agents li.agent:has([data-address="${address}"]) .pin`;
  const isShown = (selector: string) => page.$eval(selector, (node) => getComputedStyle(node).opacity === "1");
  const pinned = () => line.labelled.map(({ terminal: address, labels }) => `${address} ${JSON.stringify(labels)}`);

  test("状態が変わってからの時間を、アプリと同じ書き方で出す。core が時刻を言わなければ空", async () => {
    await open("desktop");
    expect((await times()).sort()).toEqual(["t1 12m", "t2 <1m", "t3 3h", "t4 "]);
  });

  test("PC: ピンはマウスを乗せた行だけ、時間の代わりに出る。押すとラベルを書き、Pinned に移る。もう一度押すと外す", async () => {
    await open("desktop");
    expect(await isShown(pinOf("t2"))).toBe(false);
    await page.hover('.agents [data-address="t2"]');
    expect(await isShown(pinOf("t2"))).toBe(true);
    expect(await page.$eval('.agents li.agent:has([data-address="t2"]) .since', (node) => getComputedStyle(node).visibility)).toBe("hidden");

    await page.locator(pinOf("t2")).click();
    await until(async () => (await headings())[0] === "Pinned 1");
    expect(pinned()).toEqual(['t2 {"herdr.pinned":"1"}']);
    expect(await page.$eval(".agents section[aria-label=Pinned] .pin", (node) => node.getAttribute("aria-label"))).toBe("Unpin");

    await page.hover('.agents [data-address="t2"]');
    await page.locator(pinOf("t2")).click();
    await until(async () => !(await headings()).includes("Pinned 1"));
    expect(pinned()).toEqual(['t2 {"herdr.pinned":"1"}', 't2 {"herdr.pinned":""}']);
  });

  test("PC: Tab でピンに移れる。移るとピンが時間の代わりに出る", async () => {
    await open("desktop");
    await page.focus('.agents [data-address="t2"]');
    await page.keyboard.press("Tab");
    expect(await page.evaluate((selector) => document.activeElement?.matches(selector), pinOf("t2"))).toBe(true);
    expect(await isShown(pinOf("t2"))).toBe(true);
    expect(await isShown(pinOf("t1"))).toBe(false);
    expect(await page.$eval('.agents li.agent:has([data-address="t2"]) .since', (node) => getComputedStyle(node).visibility)).toBe("hidden");
  });

  test("PC: ピンにマウスを乗せても、その行は乗せたときの色のまま", async (context) => {
    await open("desktop");
    // 行の色は、マウスのある画面（hover: hover）だけで変わる。Linux の headless の Chrome（CI）はマウスがないと答え、
    // CDP の Emulation.setEmulatedMedia でも hover は変えられない。そのときは確かめようがないので飛ばす。
    context.skip(!(await page.evaluate('matchMedia("(hover: hover)").matches')), "this Chrome has no hover (no mouse)");
    const background = () => page.$eval('.agents [data-address="t2"]', (node) => getComputedStyle(node).backgroundColor);
    const plain = await background();
    await page.hover('.agents [data-address="t2"]');
    const hovered = await background();
    expect(hovered).not.toBe(plain);
    await page.hover(pinOf("t2"));
    expect(await background()).toBe(hovered);

    // 選んだ行は、乗せても選んだ色のまま。
    await page.click('.agents [data-address="t2"]');
    await page.waitForSelector('.agents [data-address="t2"][aria-current="true"]');
    await page.mouse.move(0, 0);
    const selected = await background();
    await page.hover(pinOf("t2"));
    expect(await background()).toBe(selected);
  });

  test("アプリが留めたエージェントは、Pinned に Unpin のボタン付きで出る", async () => {
    core.terminals = [agent("t1", "working", 12), agent("t2", "idle", 1, { "herdr.pinned": "1" })];
    await open("desktop");
    expect(await headings()).toEqual(["Pinned 1", "Working 1"]);
    expect(await page.$eval(pinOf("t2"), (node) => node.getAttribute("aria-label"))).toBe("Unpin");
  });

  test("ピンを押しても、その端末は開かない", async () => {
    await open("desktop");
    await page.hover('.agents [data-address="t3"]');
    await page.locator(pinOf("t3")).click();
    await until(() => pinned().length > 0);
    expect(await page.$('.agents [aria-current="true"]')).toBeNull();
  });

  // 状態のない端末の行に出すと、指の画面では印がないぶん時間が右へずれ、ピンと重なった。押しても、Pinned には移らなかった。
  test.for(["desktop", "iphone"] as const)(
    "%s: エージェントが始めた端末の行には、アプリと同じく、時間もピンも出さない。エージェントでない端末も、エージェントも",
    async (device) => {
      const helpers = [terminal("t5", { title: "t5", parent: "t1" }), { ...agent("t6", "idle", 2), parent: "t1" }];
      core.terminals = [agent("t1", "working", 12), ...helpers];
      core.layout.write({
        spaces: [{ id: "web", name: "web", tabs: [{ id: "dev", name: "dev", root: { type: "row", children: ["t1", "t5", "t6"].map(block) } }] }],
      });
      await open(device);
      const parts = await page.$$eval(".agents li.agent", (rows) =>
        rows.map((row) => `${row.querySelector(".row")?.getAttribute("data-address")} ${row.querySelectorAll(".since, .pin").length}`),
      );
      expect(parts).toEqual(["t1 2", "t5 0", "t6 0"]);
    },
  );

  test("iPhone: 乗せられないので、どの行にも、時間と並んでピンが出る。指で押せる", async () => {
    await open("iphone");
    for (const address of ["t1", "t2", "t3"]) expect(await isShown(pinOf(address))).toBe(true);
    const { pin, since } = await page.$eval('.agents li.agent:has([data-address="t1"])', (row) => {
      const box = (selector: string) => {
        const { left, right, width } = row.querySelector(selector)!.getBoundingClientRect();
        return { left, right, width };
      };
      return { pin: box(".pin"), since: box(".since") };
    });
    // 時間は隠れず、ピンと重ならない。
    expect(since.right).toBeLessThanOrEqual(pin.left);
    expect(pin.width).toBeGreaterThanOrEqual(30);
    await page.locator(pinOf("t1")).click();
    await until(() => pinned().length > 0);
    expect(pinned()).toEqual(['t1 {"herdr.pinned":"1"}']);
  });
});
