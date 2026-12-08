// space の一覧に出る状態の印を、headless の Chrome で、偽の core につないで確かめる。本物の端末とアプリには触れない。
// 環境変数 SHOTS_DIR があれば、画面を PNG で残す。
import { existsSync, mkdirSync } from "node:fs";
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
/** ほかのテストが使う dist と分ける。 */
const BUILT = "dist/space-status-test";
const SHOTS = process.env.SHOTS_DIR;

const agent = (address: string, state: string, fields: Partial<Terminal> = {}) =>
  terminal(address, { status: { state, msg: "", app: "claude" }, turn: 3, title: address, ...fields });
const block = (address: string) => ({ id: `p-${address}`, type: "block", content: { terminal: address } });
const tab = (id: string, name: string, ...addresses: string[]) => ({ id, name, root: { id: `r-${id}`, type: "row", children: addresses.map(block) } });
const space = (id: string, name: string, ...tabs: object[]) => ({ id, name, folder: `/home/me/${name}`, tabs });

/**
 * web はタブをまたいでエージェント 2 つ、docs は待機のエージェント、notes は終わったエージェントと素の端末、
 * shell は素の端末だけ。終わった端末だけの space はアプリが閉じるので（`withoutEnded`）、notes には素の端末も置く。
 */
const LAYOUT = {
  spaces: [
    space("spweb", "web", tab("tbdev", "dev", "t1", "t6"), tab("tblogs", "logs", "t2")),
    space("spdocs", "docs", tab("tbdocs", "docs", "t7")),
    space("spnotes", "notes", tab("tbnotes", "notes", "t3", "t5")),
    space("spshell", "shell", tab("tbshell", "shell", "t4")),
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

describe.skipIf(!existsSync(CHROME))("space の状態の印", { timeout: 30_000 }, () => {
  let bridge: Bridge;
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let problems: string[];

  beforeAll(async () => {
    await build({ configFile: join(ROOT, "vite.config.ts"), root: join(ROOT, "src/web"), build: { outDir: join(ROOT, BUILT) }, logLevel: "warn" });
    bridge = await startBridge(0, { box }, () => builtPage(BUILT));
    browser = await puppeteer.launch({ executablePath: CHROME, headless: true });
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await bridge?.close();
  });

  beforeEach(() => {
    core.terminals = [
      agent("t1", "working"),
      agent("t2", "blocked"),
      // 終わった端末は数えない。
      agent("t3", "blocked", { state: "finished" }),
      terminal("t4", { title: "zsh" }),
      terminal("t5", { title: "zsh" }),
      terminal("t6", { title: "zsh" }),
      agent("t7", "idle"),
    ];
    core.layout.write(LAYOUT);
    problems = [];
  });

  afterEach(async () => {
    await context.close();
    expect(problems).toEqual([]);
  });

  async function openList(viewport: Viewport): Promise<void> {
    context = await browser.createBrowserContext();
    page = await context.newPage();
    page.setDefaultTimeout(10_000);
    page.on("pageerror", (error) => problems.push(String(error)));
    await page.setViewport(viewport);
    await page.goto(bridge.url);
    await page.locator('[data-space="spweb"]').wait();
  }

  const shot = async (name: string) => {
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) });
  };

  /** space の行ごとの、名前と印の読み上げ。印がなければ空。 */
  const marks = () =>
    page.$$eval('[aria-label="Spaces"] .row', (rows) =>
      rows.map((row) => `${row.querySelector(".name")?.textContent} ${row.querySelector(".mark")?.getAttribute("aria-label") ?? ""}`.trim()),
    );

  test.each([
    ["PC", DEVICES.desktop, "pc"],
    ["iPhone", DEVICES.iphone, "iphone"],
  ])("%s の幅で、中のいちばん急ぐ状態が出る。エージェントのいない space には出さない", async (_, viewport, name) => {
    await openList(viewport);
    await until(async () => (await marks()).includes("web Needs you"));
    expect(await marks()).toEqual(["web Needs you", "docs Idle", "notes", "shell"]);
    await shot(`${name}-space-status`);
  });

  test("開いている space にも出て、状態が変わると印も変わる", async () => {
    await openList(DEVICES.desktop);
    await page.locator('[data-space="spweb"]').click();
    await page.waitForFunction('document.querySelector(".xterm-rows")?.textContent.includes("$")');
    await until(async () => (await marks()).includes("web Needs you"));
    await shot("pc-space-status-open");

    // 入力待ちが片づき、残るのは作業中だけ。
    line.event("status", "t2", { status: { state: "working", msg: "", app: "claude" }, status_ms: 1 });
    await until(async () => (await marks()).includes("web Working"));

    // エージェントがいなくなれば、素の端末が残っていても印は消える。
    line.event("finished", "t1", {});
    line.event("finished", "t2", {});
    await until(async () => (await marks()).join() === "web,docs Idle,notes,shell");
    await shot("pc-space-status-gone");
  });
});
