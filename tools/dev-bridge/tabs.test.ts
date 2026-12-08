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
const isDo = ({ argv }: ExecCall) => argv[0] === "herdr-app" && argv[1] === "do";
const NO_WINDOW = { code: 2, stderr: "herdr-app: no Herdr window at /x/herdr-app.sock: Connection refused (os error 61)\n" };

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

  describe("タブを閉じる ×", () => {
    /** アプリが、頼まれたとおりタブを閉じて、並びを書き直した。 */
    const appCloses = () => {
      const core = box;
      core.exec.answer = (call) => {
        if (isStatus(call)) return { code: 0, stdout: "{}" };
        if (!isDo(call)) return { refuse: "spawn_failed" };
        setTimeout(() => {
          // そのテストがもう終わっていれば、次のテストの core には書かない。
          if (box !== core) return;
          // アプリは、タブを閉じるときに、その端末も終わらせる。
          core.layout.write(layoutOf(tab("tblogs", "logs", "t2")));
          line().documentChanged();
          line().event("finished", "t1", {});
        }, 50);
        return { code: 0, stdout: "{}" };
      };
    };
    const closers = () => page.$$eval(".tabs .close", (buttons) => buttons.map((button) => button.getAttribute("aria-label")));
    const problem = () => page.$eval(".made .notice.problem", (line) => line.textContent).catch(() => null);
    /** 確かめの小窓の、見出しと本文。出ていなければ null。 */
    const asking = () =>
      page
        .$eval('.dialog[data-action="confirm"]', (box) => [box.querySelector("h2")?.textContent, box.querySelector("p")?.textContent])
        .catch(() => null);
    const press = (label: string) => page.locator(`.dialog .actions ::-p-text(${label})`).click();
    /** space がタブ 1 つだけの並び。閉じると space も終わる。 */
    const onlyTab = () => box.layout.write(layoutOf(tab("tbdev", "dev", "t1")));

    test("見ているタブにだけ出て、押すとアプリに閉じてもらう", async () => {
      appCloses();
      await openWeb(DEVICES.desktop);
      // アプリと同じに、× は見ているタブにだけ。
      expect(await closers()).toEqual(["Close dev"]);
      await shot("pc-tab-close");

      await page.locator(".tabs .close").click();
      await until(() => box.exec.calls.filter(isDo).at(0));
      const [command] = box.exec.calls.filter(isDo).map(({ argv }) => argv);
      expect(command?.slice(0, 3)).toEqual(["herdr-app", "do", "tab.close"]);
      expect(JSON.parse(command?.[3] ?? "")).toEqual({ id: "tbdev", confirmed: true });
      // ほかにもタブが残る space なので、アプリと同じく確かめない。
      expect(await asking()).toBeNull();
      // アプリが書き直した並びに従って、タブが消える。
      await until(async () => (await tabNames()).join() === "logs");
    });

    test("space の最後のタブは、閉じると space も終わるので、先に確かめる。Cancel では何も送らない", async () => {
      appCloses();
      onlyTab();
      await openWeb(DEVICES.desktop);
      await page.locator(".tabs .close").click();
      await until(async () => (await asking()) !== null);
      expect(await asking()).toEqual(["Close the space?", "This closes web and its terminals."]);
      // 押し間違いで消さないように、初めのフォーカスは Cancel。
      expect(await page.evaluate(() => document.activeElement?.textContent)).toBe("Cancel");
      await shot("pc-tab-close-confirm");

      await press("Cancel");
      await until(async () => (await asking()) === null);
      expect(box.exec.calls.filter(isDo)).toEqual([]);
      expect(await tabNames()).toEqual(["dev"]);
    });

    test("Esc と Enter でも閉じて、何も送らない", async () => {
      appCloses();
      onlyTab();
      await openWeb(DEVICES.desktop);
      for (const key of ["Escape", "Enter"] as const) {
        await page.locator(".tabs .close").click();
        await until(async () => (await asking()) !== null);
        await page.keyboard.press(key);
        await until(async () => (await asking()) === null);
      }
      expect(box.exec.calls.filter(isDo)).toEqual([]);
    });

    test("Close を押したときだけ、今までと同じ形で届く", async () => {
      appCloses();
      onlyTab();
      await openWeb(DEVICES.desktop);
      await page.locator(".tabs .close").click();
      await until(async () => (await asking()) !== null);
      await press("Close");
      await until(() => box.exec.calls.filter(isDo).at(0));
      const [command] = box.exec.calls.filter(isDo).map(({ argv }) => argv);
      expect(command?.slice(0, 3)).toEqual(["herdr-app", "do", "tab.close"]);
      expect(JSON.parse(command?.[3] ?? "")).toEqual({ id: "tbdev", confirmed: true });
    });

    test("指で使う画面でも、同じ小窓で確かめる", async () => {
      appCloses();
      onlyTab();
      await openWeb(DEVICES.ipad);
      await page.locator(".tabs .close").click();
      await until(async () => (await asking()) !== null);
      // ボタンは、指で押せる高さ。
      const heights = await page.$$eval(".dialog .actions button", (buttons) => buttons.map((button) => button.getBoundingClientRect().height));
      expect(heights).toEqual([44, 44]);
      await shot("ipad-tab-close-confirm");
    });

    test("iPhone の幅でも、タブ 1 つの space にタブの段と × が出て、Cancel では何も送らず、Close で届く", async () => {
      appCloses();
      onlyTab();
      await openWeb(DEVICES.iphone);
      // タブが 1 つでも段を出す。出さないと、space の最後のタブを閉じる道がない。
      expect(await tabNames()).toEqual(["dev"]);
      expect(await closers()).toEqual(["Close dev"]);
      // 帯が動いている途中を撮らないように、動きが終わるまで待つ。
      await page.waitForFunction("document.getAnimations().length === 0");
      await shot("iphone-one-tab");

      await page.locator(".tabs .close").click();
      await until(async () => (await asking()) !== null);
      expect(await asking()).toEqual(["Close the space?", "This closes web and its terminals."]);
      // 狭い画面では、下から出るシートで確かめる。下の辺が、見えている範囲の下端に合う。
      const sheet = await page.$eval('.dialog[data-action="confirm"]', (box) => ({
        sheet: box.classList.contains("sheet"),
        bottom: box.getBoundingClientRect().bottom,
        height: innerHeight,
      }));
      expect(sheet.sheet).toBe(true);
      expect(Math.round(sheet.bottom)).toBe(sheet.height);
      await shot("iphone-tab-close-confirm");

      await press("Cancel");
      await until(async () => (await asking()) === null);
      expect(box.exec.calls.filter(isDo)).toEqual([]);

      await page.locator(".tabs .close").click();
      await until(async () => (await asking()) !== null);
      await press("Close");
      await until(() => box.exec.calls.filter(isDo).at(0));
      const [command] = box.exec.calls.filter(isDo).map(({ argv }) => argv);
      expect(command?.slice(0, 3)).toEqual(["herdr-app", "do", "tab.close"]);
      expect(JSON.parse(command?.[3] ?? "")).toEqual({ id: "tbdev", confirmed: true });
    });

    test("指で使う画面でも、タブの段の同じところに出る", async () => {
      appCloses();
      await openWeb(DEVICES.ipad);
      expect(await closers()).toEqual(["Close dev"]);
      const [row, close] = await page.evaluate(() => [
        document.querySelector(".tabs")?.getBoundingClientRect().toJSON(),
        document.querySelector(".tabs .close")?.getBoundingClientRect().toJSON(),
      ]);
      expect(close.width).toBeGreaterThan(20);
      expect(close.top >= row.top && close.bottom <= row.bottom).toBe(true);
      await shot("ipad-tab-close");
    });

    test("アプリが動いていなければ、何も送らずに知らせる", async () => {
      box.exec.answer = (call) => (isStatus(call) ? NO_WINDOW : { refuse: "spawn_failed" });
      await openWeb(DEVICES.desktop);
      await page.locator(".tabs .close").click();
      await until(async () => (await problem()) !== null);
      expect(await problem()).toContain("Herdr app isn't running, so the tab can't be closed.");
      expect(box.exec.calls.filter(isDo)).toEqual([]);
      expect(box.runs.calls).toEqual([]);
      expect(await tabNames()).toEqual(["dev", "logs"]);
      await shot("pc-tab-close-no-app");
    });

    test("仮のタブには出さない。アプリがまだそのタブを知らないため", async () => {
      box.layout.write(layoutOf(tab("tbdev", "dev", "t1")));
      box.terminals = [...box.terminals, terminal("t9", { title: "zsh", labels: { "herdr.space": "spweb", "herdr.tab": "tbnew" } })];
      await openWeb(DEVICES.desktop);
      await until(async () => (await tabNames()).length === 2);
      await page.locator(".tab[data-provisional]").click();
      await until(async () => (await page.$eval('.tab[aria-current="true"]', (tab) => tab.hasAttribute("data-provisional"))) === true);
      expect(await closers()).toEqual([]);
    });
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
