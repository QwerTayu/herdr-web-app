// 名前でグループに分けた space の一覧を、headless の Chrome で、偽の core につないで確かめる。本物の端末には触れない。
import { existsSync } from "node:fs";
import { join } from "node:path";
import puppeteer, { type Browser, type BrowserContext, type Page, type Viewport } from "puppeteer-core";
import { build } from "vite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { type Attach, FakeFiles, FakeLayout, FakeSocket, terminal } from "../../src/web/test/fake-hub.ts";
import { type Bridge, builtPage, startBridge } from "./bridge.ts";
import { CHROME, DEVICES } from "./chrome.ts";
import type { Connect } from "./machines.ts";

const ROOT = join(import.meta.dirname, "../..");
/** dist/web と、ほかのテストの出し先とは別にする。 */
const BUILT = "dist/space-groups-test";

const block = (address: string) => ({ id: `p-${address}`, type: "block", content: { terminal: address } });
const space = (id: string, name: string, address: string) => ({
  id,
  name,
  folder: `/home/me/${id}`,
  tabs: [{ id: `tb${id}`, name: "dev", root: { type: "row", children: [block(address)] } }],
});
/** 見出しが 3 つ。まん中の Personal だけ、中に `├─ ` の space がある。 */
const LAYOUT = {
  spaces: [
    space("docs", "Documents", "t1"),
    space("personal", "Personal", "t2"),
    space("web", "├─ web", "t3"),
    space("notes", "├─ notes", "t4"),
    space("scratch", "scratch", "t5"),
  ],
};

const core = {
  silent: false,
  refuseHello: null,
  terminals: ["t1", "t2", "t3", "t4", "t5"].map((address) => terminal(address, { title: address })),
  files: new FakeFiles(),
  layout: new FakeLayout(),
};

const box: Connect = (receive, closed) => {
  const socket = new FakeSocket("ws://core/ws/box", core);
  socket.addEventListener("message", (event) => receive(new Uint8Array((event as MessageEvent).data)));
  socket.addEventListener("close", () => closed(1011));
  socket.open();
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

describe.skipIf(!existsSync(CHROME))("名前で分けた space のグループ", { timeout: 30_000 }, () => {
  let bridge: Bridge;
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let problems: string[];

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
    core.layout.write(LAYOUT);
    problems = [];
  });

  afterEach(async () => {
    await context.close();
    expect(problems).toEqual([]);
  });

  async function openPage(viewport: Viewport): Promise<void> {
    context = await browser.createBrowserContext();
    page = await context.newPage();
    page.setDefaultTimeout(10_000);
    page.on("pageerror", (error) => problems.push(String(error)));
    await page.setViewport(viewport);
    await page.goto(bridge.url);
    await until(async () => (await names()).length > 0);
  }

  const SPACES = 'section[aria-label="Spaces"]';
  /** 一覧に出ている space。字下げしたものは頭に「> 」、閉じた見出しは名前の後ろに数が付く。 */
  const names = () =>
    page.$$eval(`${SPACES} .row`, (rows) =>
      rows.map((row) => {
        const indented = Number.parseFloat(getComputedStyle(row).paddingLeft) > 8.5;
        return `${indented ? "> " : ""}${row.querySelector(".name")?.textContent ?? ""}${row.querySelector(".count")?.textContent ?? ""}`;
      }),
    );
  /** 開け閉めの矢印。どの見出しのもので、開いているか。 */
  const arrows = () =>
    page.$$eval(`${SPACES} .fold`, (list) => list.map((fold) => `${fold.getAttribute("aria-label")} ${fold.getAttribute("aria-expanded")}`));

  const fold = () => page.locator(`${SPACES} .fold`).click();

  describe.each([
    ["PC", DEVICES.desktop],
    ["iPhone", DEVICES.iphone],
  ])("%s の大きさ", (_where, viewport) => {
    test("「├─ 」の space は字下げして並び、中に space がある見出しだけに矢印が出る", async () => {
      await openPage(viewport);
      expect(await names()).toEqual(["Documents", "Personal", "> ├─ web", "> ├─ notes", "scratch"]);
      expect(await arrows()).toEqual(["Personal group true"]);
    });

    test("閉じると中が隠れて数が出る。開くと戻る", async () => {
      await openPage(viewport);
      await fold();
      await until(async () => (await names()).length === 3);
      expect(await names()).toEqual(["Documents", "Personal(2)", "scratch"]);
      expect(await arrows()).toEqual(["Personal group false"]);
      await fold();
      await until(async () => (await names()).length === 5);
      expect(await names()).toEqual(["Documents", "Personal", "> ├─ web", "> ├─ notes", "scratch"]);
    });

    test("閉じたことは、読み込み直しても覚えている", async () => {
      await openPage(viewport);
      await fold();
      await until(async () => (await names()).length === 3);
      await page.reload();
      await until(async () => (await names()).length > 0);
      expect(await names()).toEqual(["Documents", "Personal(2)", "scratch"]);
    });
  });

  test("閉じても、いま開いている space は隠さない", async () => {
    await openPage(DEVICES.desktop);
    await page.locator('[data-space="web"]').click();
    await until(async () => (await page.$$eval(`${SPACES} .row[aria-current="true"]`, (rows) => rows.length)) === 1);
    await fold();
    await until(async () => (await names()).length === 4);
    expect(await names()).toEqual(["Documents", "Personal(2)", "> ├─ web", "scratch"]);
  });

  test("「├─ 」を使わない並びは、今までどおり平らに見える", async () => {
    core.layout.write({ spaces: [space("docs", "Documents", "t1"), space("scratch", "scratch", "t5")] });
    await openPage(DEVICES.desktop);
    expect(await names()).toEqual(["Documents", "scratch"]);
    expect(await arrows()).toEqual([]);
  });
});
