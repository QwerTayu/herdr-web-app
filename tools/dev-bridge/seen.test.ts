// 見ている人に代わって既読の印を書くところを、headless の Chrome で、偽の core につないで確かめる。
import { existsSync } from "node:fs";
import { join } from "node:path";
import puppeteer, { type Browser, type BrowserContext, type Page } from "puppeteer-core";
import { build } from "vite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { Terminal } from "../../src/protocol/index.ts";
import { type Attach, FakeFiles, FakeLayout, FakeSocket, terminal } from "../../src/web/test/fake-hub.ts";
import { type Bridge, builtPage, startBridge } from "./bridge.ts";
import { CHROME, DEVICES } from "./chrome.ts";
import type { Connect } from "./machines.ts";

const ROOT = join(import.meta.dirname, "../..");
/** dist/web と、ほかのテストの出し先とは別にする。 */
const BUILT = "dist/seen-test";

/** 作業を終えて、まだ誰も見ていないエージェント。 */
const agent = (address: string, state: string, fields: Partial<Terminal> = {}) =>
  terminal(address, { status: { state, msg: "", app: "claude" }, turn: 3, title: address, ...fields });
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

describe.skipIf(!existsSync(CHROME))("既読の印", { timeout: 30_000 }, () => {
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
    core.terminals = [agent("t1", "done"), agent("t2", "done")];
    core.layout.write(LAYOUT);
  });

  afterEach(async () => {
    await context.close();
  });

  async function openTab(name: string): Promise<void> {
    context = await browser.createBrowserContext();
    page = await context.newPage();
    page.setDefaultTimeout(10_000);
    await page.setViewport(DEVICES.desktop);
    await page.goto(bridge.url);
    await page.locator('[data-space="web"]').click();
    await page.locator(`.tabs .tab ::-p-text(${name})`).click();
    await page.waitForFunction('document.querySelector(".slot .xterm-screen")?.textContent.includes("$")');
  }

  /** 一覧の Agents に出ている、端末ごとの状態。 */
  const statuses = () =>
    page.$$eval(".agents .row", (rows) =>
      rows.map((row) => `${row.getAttribute("data-address")} ${row.querySelector(".mark")?.getAttribute("aria-label")}`).sort(),
    );

  const labelled = () =>
    line.labelled.map(
      ({ terminal: address, labels }) =>
        `${address} ${Object.entries(labels)
          .map(([name, value]) => `${name}=${value}`)
          .join(",")}`,
    );

  test("見えている端末の「完了」は「待機」に変わり、見た回が core に届く。見えていないものは「完了」のまま", async () => {
    await openTab("dev");
    await until(async () => (await statuses()).includes("t1 Idle"));
    expect(await statuses()).toEqual(["t1 Idle", "t2 Done"]);
    expect(labelled()).toEqual(["t1 herdr.seen=3"]);
  });

  test("見えている間に作業が終わったら、そのときに書く", async () => {
    core.terminals = [agent("t1", "working"), agent("t2", "done")];
    await openTab("dev");
    expect(labelled()).toEqual([]);
    line.event("status", "t1", { status: { state: "done", msg: "", app: "claude" }, status_ms: 1 });
    await until(() => labelled().length > 0);
    expect(labelled()).toEqual(["t1 herdr.seen=3"]);
  });
});
