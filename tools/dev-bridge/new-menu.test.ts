// 「+」のメニューを、headless の Chrome で開き、偽の core につないで確かめる。本物の端末には触れない。
// 環境変数 SHOTS_DIR があれば、iPhone・iPad・PC の大きさの画面を、そこに PNG で残す。
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import puppeteer, { type Browser, type Page, type Viewport } from "puppeteer-core";
import { build } from "vite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { Terminal } from "../../src/protocol/index.ts";
import { type Attach, type ExecAnswer, type ExecCall, FakeExecs, FakeFiles, FakeLayout, FakeRuns, FakeSocket, terminal } from "../../src/web/test/fake-hub.ts";
import { type Bridge, builtPage, startBridge } from "./bridge.ts";
import { CHROME, DEVICES, FAKE_KEYBOARD } from "./chrome.ts";
import type { Connect } from "./machines.ts";

const ROOT = join(import.meta.dirname, "../..");
/** ほかのテストが使う dist と分ける。 */
const BUILT = "dist/new-menu-test";
const SHOTS = process.env.SHOTS_DIR;

const block = (address: string) => ({ id: `p-${address}`, type: "block", content: { terminal: address } });
const tab = (id: string, name: string, ...addresses: string[]) => ({ id, name, root: { id, type: "row", children: addresses.map(block) } });
const LAYOUT = { spaces: [{ id: "spweb", name: "web", folder: "/home/me/web", tabs: [tab("tbdev", "", "t1")] }] };

/** マシン 1 台の偽の core。 */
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

const newCore = (terminals: Terminal[]): Core => ({
  silent: false,
  refuseHello: null,
  terminals,
  files: new FakeFiles(),
  layout: new FakeLayout(),
  exec: new FakeExecs(),
  runs: new FakeRuns(),
});

let box: Core;
let server: Core;

/** core に代わって、つなぐ頼みにすぐ答え、初めの画面を送る。 */
function connectTo(core: () => Core, name: string): Connect {
  return (receive, closed) => {
    const socket = new FakeSocket(`ws://core/ws/${name}`, core());
    socket.addEventListener("message", (event) => receive(new Uint8Array((event as MessageEvent).data)));
    socket.addEventListener("close", () => closed(1011));
    socket.open();
    core().line = socket;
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
}

const lineOf = (core: Core) => {
  if (!core.line) throw new Error("つながっていない");
  return core.line;
};

/** アプリが、答えたあとで、`core` に端末を始め、並びにタブを足した。テストが終わってから届いても、そのテストの core に届く。 */
function appMade(core: Core, created: Terminal, layout: object): void {
  const line = lineOf(core);
  setTimeout(() => {
    core.terminals = [...core.terminals, created];
    line.event("created", created.address, created);
    core.layout.write(layout);
    line.documentChanged();
  }, 50);
}

/** マシンでの `command -v` の答え。 */
const installed = (...names: string[]): ExecAnswer => ({
  code: 0,
  stdout: ["herdr-check-start", ...names.map((name) => `herdr-has:${name}`), "herdr-check-complete", ""].join("\n"),
});
const isCheck = ({ argv }: ExecCall) => argv[0] === "sh" && (argv[2] ?? "").includes("herdr-check-start");
const isHome = ({ argv }: ExecCall) => argv[0] === "sh" && argv[2] === 'printf %s "$HOME"';
const isStatus = ({ argv }: ExecCall) => argv[0] === "herdr-app" && argv[1] === "status";
const isDo = ({ argv }: ExecCall) => argv[0] === "herdr-app" && argv[1] === "do";
const NO_WINDOW: ExecAnswer = { code: 2, stderr: "herdr-app: no Herdr window at /x/herdr-app.sock: Connection refused (os error 61)\n" };

const until = <T>(read: () => T) => vi.waitUntil(read, { timeout: 10_000 });

describe.skipIf(!existsSync(CHROME))("「+」のメニュー", { timeout: 30_000 }, () => {
  let bridge: Bridge;
  let browser: Browser;
  let page: Page;
  let problems: string[];

  beforeAll(async () => {
    await build({ configFile: join(ROOT, "vite.config.ts"), root: join(ROOT, "src/web"), build: { outDir: join(ROOT, BUILT) }, logLevel: "warn" });
    bridge = await startBridge(0, { box: connectTo(() => box, "box"), server: connectTo(() => server, "server") }, () => builtPage(BUILT));
    browser = await puppeteer.launch({ executablePath: CHROME, headless: true });
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await bridge?.close();
  });

  beforeEach(() => {
    box = newCore([terminal("t1", { cwd: "/home/me/web", title: "zsh" })]);
    box.layout.write(LAYOUT);
    // box の core は server を足していて、box でアプリが動いている。
    box.layout.machines = [{ name: "srv", id: "core-server", host: "server" }];
    box.exec.answer = (call) => (isCheck(call) ? installed("claude", "codex") : isStatus(call) ? { code: 0, stdout: "{}" } : { refuse: "spawn_failed" });
    server = newCore([]);
    server.layout.write({ spaces: [] });
    server.exec.answer = (call) => (isCheck(call) ? installed("claude") : isHome(call) ? { code: 0, stdout: "/home/me" } : { refuse: "spawn_failed" });
    problems = [];
  });

  afterEach(async () => {
    await page.browserContext().close();
    expect(problems).toEqual([]);
  });

  async function openPage(viewport: Viewport, { appWindow = false, noPointer = false } = {}): Promise<void> {
    page = await (await browser.createBrowserContext()).newPage();
    page.setDefaultTimeout(10_000);
    page.on("pageerror", (error) => problems.push(String(error)));
    await page.setViewport(viewport);
    if (viewport.hasTouch) await page.evaluateOnNewDocument(FAKE_KEYBOARD);
    if (noPointer) {
      // ポインタの機器を 1 つも持たない画面。Linux の headless の Chrome が、まさにこう答える。
      await page.evaluateOnNewDocument(`(() => {
        const real = window.matchMedia.bind(window);
        window.matchMedia = (query) => (query.includes("pointer:") ? { ...real(query), matches: query.includes("none") } : real(query));
      })()`);
    }
    if (appWindow) {
      // Mac の、アプリとして入れた Chrome の窓。
      await page.evaluateOnNewDocument(`(() => {
        const real = window.matchMedia.bind(window);
        window.matchMedia = (query) => (query === "(display-mode: standalone)" ? { ...real(query), matches: true } : real(query));
        Object.defineProperty(navigator, "platform", { value: "MacIntel" });
        Object.defineProperty(navigator, "userAgentData", { value: { brands: [{ brand: "Google Chrome", version: "143" }] } });
      })()`);
    }
    await page.goto(bridge.url);
  }

  async function openWeb(viewport: Viewport, options = {}): Promise<void> {
    await openPage(viewport, options);
    await page.locator('[data-space="spweb"]').click();
    await page.waitForFunction('document.querySelector(".slot .xterm-screen")?.textContent.includes("$")');
  }

  const shot = async (name: string) => {
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) });
  };
  const items = () =>
    page.$$eval(".menu :is(.item, .caption, .note, hr)", (nodes) =>
      nodes.map((node) => {
        if (node.tagName === "HR") return "----";
        const text = [...node.querySelectorAll(".label, .tail")].map((part) => part.textContent).join(" ") || (node.textContent ?? "");
        return `${text}${(node as HTMLButtonElement).disabled ? "（押せない）" : ""}`;
      }),
    );
  /**
   * `selector` のどれもが、`container` の中に、0 でない大きさで描かれている。ほかの部品と同じ class の名前を使うと、
   * その部品の決まり（隠す、位置を変える）が当たって、見えなくなることがある。
   */
  const drawnInside = (selector: string, container: string) =>
    page.$$eval(
      selector,
      (nodes, container) => {
        const outer = document.querySelector(container)?.getBoundingClientRect();
        return nodes.map((node) => {
          const { left, right, top, bottom, width, height } = node.getBoundingClientRect();
          const inside = outer && left >= outer.left && right <= outer.right && top >= outer.top && bottom <= outer.bottom;
          return `${node.textContent}: ${width > 0 && height > 0 && inside ? "見える" : "見えない"}`;
        });
      },
      container,
    );
  const tabNames = () => page.$$eval(".tabs .tab", (tabs) => tabs.map((tab) => `${tab.textContent}${tab.hasAttribute("data-provisional") ? "（仮）" : ""}`));
  const press = (label: string) => page.locator(`.menu ::-p-text(${label})`).click();
  /** 「+」を押して、入っているかの答えで行が増え終わるまで待つ。 */
  async function openMenu(plus: string): Promise<void> {
    await page.locator(plus).click();
    await page.waitForSelector(".menu");
    await until(async () => !(await items()).includes("Checking installed agents…"));
  }
  const attachOf = (core: Core, address: string) => until(() => lineOf(core).attaches.findLast((attach) => attach.terminal === address));
  /** その core の端末に届いた打鍵を、全部つなげたもの。 */
  const typedTo = (core: Core) => lineOf(core).attaches.map(({ channel }) => lineOf(core).typed(channel)).join("");
  const focusedIn = (selector: string) => page.evaluate((selector) => document.activeElement?.closest(selector) !== null, selector);

  test("PC: タブが 1 つでもタブの段を出し、右端の「+」でアプリと同じ中身のメニューを出す", async () => {
    await openWeb(DEVICES.desktop);
    expect(await tabNames()).toEqual(["zsh"]);
    expect(await page.$eval(".tabs", (row) => row.lastElementChild?.getAttribute("aria-label"))).toBe("New");
    await page.locator(".tabs .new").click();
    await page.waitForSelector(".menu");
    await until(async () => (await items()).includes("Claude Code 1"));
    expect(await items()).toEqual([
      "Terminal",
      "Start an agent",
      "Claude Code 1",
      "Codex 2",
      "Antigravity not installed（押せない）",
      "Pi not installed（押せない）",
      "----",
      "New space",
      "New worktree…",
      "Open worktree…",
    ]);
    expect(await drawnInside(".menu .tail", ".menu")).toEqual(["1: 見える", "2: 見える", "not installed: 見える", "not installed: 見える"]);
    // 入っているかは、足す先の space のマシンで、10 秒で打ち切って調べる。
    expect(box.exec.calls.filter(isCheck).map(({ timeout }) => timeout)).toEqual([10]);
    await shot("pc-menu");
    // 開いている間は、端末ではなくメニューがキーを受ける。Esc で閉じると、端末に戻る。
    await page.keyboard.press("Escape");
    await until(async () => (await page.$(".menu")) === null);
    await page.keyboard.type("ls");
    await until(() => lineOf(box).attaches.some(({ channel }) => lineOf(box).typed(channel) === "ls"));
  });

  test("PC: アプリが答えれば、アプリにタブを頼み、作ったタブの端末をこの画面の大きさで開く", async () => {
    box.exec.answer = (call) => {
      if (isStatus(call)) return { code: 0, stdout: "{}" };
      if (isCheck(call)) return installed("claude");
      if (!isDo(call)) return { refuse: "spawn_failed" };
      // アプリが、端末を始めてタブを足した。アプリの「+」のメニューと同じく、タブに名前は付かない。
      const created = terminal("t9", { cwd: "/home/me/web", title: "Claude Code", labels: { "herdr.space": "spweb", "herdr.tab": "tbnew" } });
      appMade(box, created, { spaces: [{ ...LAYOUT.spaces[0], tabs: [tab("tbdev", "", "t1"), tab("tbnew", "", "t9")] }] });
      return { code: 0, stdout: JSON.stringify({ space: "spweb", tab: "tbnew", terminal: "t9" }) };
    };
    await openWeb(DEVICES.desktop);
    await openMenu(".tabs .new");
    await press("Claude Code");
    const attach = await attachOf(box, "t9");
    expect(attach.resumed).toBe(false);
    const [command] = box.exec.calls.filter(isDo).map(({ argv }) => argv);
    expect(command?.slice(0, 3)).toEqual(["herdr-app", "do", "tab.new"]);
    expect(JSON.parse(command?.[3] ?? "")).toEqual({ space: "spweb", argv: ["claude"], folder: "/home/me/web" });
    expect(box.runs.calls).toEqual([]);
    // 名前のないタブの帯は、動いているプログラムに従う。
    await until(async () => (await tabNames()).join() === "zsh,Claude Code");
    expect(await page.$eval('.tab[aria-current="true"]', (tab) => tab.textContent)).toBe("Claude Code");
  });

  test("PC: アプリが動いていなければ、ラベルを付けて端末を始め、アプリが拾うまで仮のタブに見せる", async () => {
    box.exec.answer = (call) => (isStatus(call) ? NO_WINDOW : isCheck(call) ? installed("claude") : { refuse: "spawn_failed" });
    await openWeb(DEVICES.desktop);
    await openMenu(".tabs .new");
    await press("Terminal");
    const [run] = await until(() => (box.runs.calls.length > 0 ? box.runs.calls : null));
    expect(run).toMatchObject({ argv: [], cwd: "/home/me/web", keep: true, labels: { "herdr.space": "spweb" } });
    expect(run?.size?.cols).toBeGreaterThan(20);
    expect(box.exec.calls.filter(isDo)).toEqual([]);
    const attach = await attachOf(box, "t100");
    expect(attach.resumed).toBe(false);
    await until(async () => (await tabNames()).join() === "zsh,t100（仮）");
    await shot("pc-provisional-tab");

    // アプリが起きて、同じ id のまま拾った。
    const tabId = run?.labels["herdr.tab"] ?? "";
    box.layout.write({ spaces: [{ ...LAYOUT.spaces[0], tabs: [tab("tbdev", "", "t1"), tab(tabId, "", "t100")] }] });
    lineOf(box).documentChanged();
    await until(async () => (await tabNames()).join() === "zsh,t100");
    expect(lineOf(box).attaches.filter(({ terminal }) => terminal === "t100")).toHaveLength(1);
  });

  test("PC: メニューを開いている間は、Tab で後ろの端末にフォーカスが抜けない", async () => {
    box.exec.answer = (call) => (isStatus(call) ? NO_WINDOW : isCheck(call) ? installed("claude") : { refuse: "spawn_failed" });
    await openWeb(DEVICES.desktop);
    await openMenu(".tabs .new");
    for (let i = 0; i < 8; i++) await page.keyboard.press("Tab");
    expect(await focusedIn(".menu")).toBe(true);
    await page.keyboard.type("ls");
    expect(typedTo(box)).toBe("");
  });

  test("PC: 打っている端末の cwd が空なら、その space のフォルダで始める", async () => {
    // core が cwd を伝えられない端末。空のフォルダをそのまま渡すと、どこで始まるか決まらない。
    box = newCore([terminal("t1", { cwd: "", title: "zsh" })]);
    box.layout.write(LAYOUT);
    box.exec.answer = (call) => (isStatus(call) ? NO_WINDOW : isCheck(call) ? installed() : { refuse: "spawn_failed" });
    await openWeb(DEVICES.desktop);
    await openMenu(".tabs .new");
    await press("Terminal");
    const [run] = await until(() => (box.runs.calls.length > 0 ? box.runs.calls : null));
    expect(run?.cwd).toBe("/home/me/web");
  });

  test("PC: メニューを開いたまま数のキーを押すと、その番号のエージェントを始める", async () => {
    box.exec.answer = (call) => (isStatus(call) ? NO_WINDOW : isCheck(call) ? installed("claude", "codex") : { refuse: "spawn_failed" });
    await openWeb(DEVICES.desktop);
    await page.locator(".tabs .new").click();
    await until(async () => (await items()).includes("Codex 2"));
    await page.keyboard.press("2");
    const [run] = await until(() => (box.runs.calls.length > 0 ? box.runs.calls : null));
    expect(run?.argv.slice(0, 2)).toEqual(["sh", "-c"]);
    expect(run?.argv.slice(3)).toEqual(["sh", "codex", "--no-daemon"]);
  });

  test("PC: アプリが断ったら、そのわけを出し、端末は始めない", async () => {
    box.exec.answer = (call) =>
      isStatus(call) ? { code: 0, stdout: "{}" } : isDo(call) ? { code: 1, stdout: JSON.stringify({ error: 'no space "spweb"' }) } : { refuse: "spawn_failed" };
    await openWeb(DEVICES.desktop);
    await openMenu(".tabs .new");
    await press("Terminal");
    await page.waitForSelector('.made ::-p-text(The app refused: no space "spweb")');
    expect(box.runs.calls).toEqual([]);
    await shot("pc-refused");
    await page.locator(".made button").click();
    await until(async () => (await page.$(".made")) === null);
  });

  test("PC: アプリが 2 秒で答えなければ、答えないとみなして、ラベルを付けて端末を始める", async () => {
    box.exec.answer = (call) => (isStatus(call) ? { code: null, timedOut: true } : isCheck(call) ? installed() : { refuse: "spawn_failed" });
    await openWeb(DEVICES.desktop);
    await openMenu(".tabs .new");
    await press("Terminal");
    await until(() => box.runs.calls.length === 1);
    expect(box.exec.calls.find(isStatus)?.timeout).toBe(2);
    expect(box.exec.calls.filter(isDo)).toEqual([]);
    await until(async () => (await tabNames()).join() === "zsh,t100（仮）");
  });

  test("PC: 頼んだあとでアプリが時間切れになったら、2 つ作らないように端末は始めず、わからないと出す", async () => {
    box.exec.answer = (call) => (isStatus(call) ? { code: 0, stdout: "{}" } : isDo(call) ? { code: null, timedOut: true } : { refuse: "spawn_failed" });
    await openWeb(DEVICES.desktop);
    await openMenu(".tabs .new");
    await press("Terminal");
    await page.waitForSelector(".made ::-p-text(unclear whether it was added)");
    expect(box.exec.calls.find(isDo)?.timeout).toBe(15);
    expect(box.runs.calls).toEqual([]);
  });

  test("PC: ほかのマシンに New space を作るときは、そのマシンを足した Mac のアプリに頼む", async () => {
    box.exec.answer = (call) => {
      if (isStatus(call)) return { code: 0, stdout: "{}" };
      if (!isDo(call)) return { refuse: "spawn_failed" };
      const created = terminal("t4", { cwd: "/home/me", labels: { "herdr.space": "spnew", "herdr.tab": "tbfirst" } });
      appMade(server, created, { spaces: [{ id: "spnew", name: "", folder: "/home/me", tabs: [tab("tbfirst", "", "t4")] }] });
      return { code: 0, stdout: JSON.stringify({ space: "srv/spnew", tab: "srv/tbfirst", terminal: "srv/t4" }) };
    };
    await openPage(DEVICES.desktop);
    await page.waitForSelector('[data-space="spweb"]');
    // 何も開いていないので、「+」は一覧の見出しにある。マシンが 2 台なので、作る先を選ぶ。
    await page.locator(".list .bar .new").click();
    await until(async () => (await items()).includes("server"));
    expect(await items()).toEqual([
      "Terminal（押せない）",
      "Start an agent（押せない）",
      "----",
      "New space on",
      "box",
      "server",
      "----",
      "New worktree…（押せない）",
      "Open worktree…（押せない）",
    ]);
    await shot("pc-list-menu");
    await page.locator(".menu ::-p-text(server)").click();
    await attachOf(server, "t4");
    const command = box.exec.calls.find(isDo)?.argv;
    expect(JSON.parse(command?.[3] ?? "")).toEqual({ machine: "srv" });
    expect(server.exec.calls.filter(isStatus)).toHaveLength(1);
  });

  test("iPad: タブの段の右端の「+」で、押せる高さのメニューを出す", async () => {
    await openWeb(DEVICES.ipad);
    await page.locator(".tabs .new").click();
    await until(async () => (await items()).includes("Claude Code"));
    // 指だけの画面では、数を出さない。
    expect((await items()).slice(2, 4)).toEqual(["Claude Code", "Codex"]);
    await shot("ipad-menu");
  });

  test("iPhone: 見出しの右端の「+」で、下から出るシートを出す。外を押すと閉じる", async () => {
    await openWeb(DEVICES.iphone);
    await page.locator(".main .bar .new").click();
    await page.waitForSelector(".menu.sheet");
    await until(async () => (await items()).includes("Claude Code"));
    expect(await page.$eval(".sheet-title", (title) => title.textContent)).toBe("Add to web");
    const { height } = await page.$eval(".menu.sheet .item", (item) => item.getBoundingClientRect().toJSON());
    expect(height).toBe(44);
    await shot("iphone-menu");
    await page.mouse.click(10, 10);
    await until(async () => (await page.$(".menu")) === null);
  });

  test("iPhone: 一覧から足すときの知らせは、一覧の画面で見える。別の画面に移ると残らない", async () => {
    box.exec.answer = (call) => (isStatus(call) ? { code: 0, stdout: "{}" } : isDo(call) ? "hold" : { refuse: "spawn_failed" });
    await openPage(DEVICES.iphone);
    await page.waitForSelector('[data-space="spweb"]');
    await page.locator(".list .bar .new").click();
    await page.waitForSelector(".menu.sheet");
    await until(async () => (await items()).includes("box"));
    await press("box");
    // 足している間の知らせ。一覧の画面でも見えていること。
    await page.waitForSelector(".made ::-p-text(Adding)");
    expect(await drawnInside(".list > .made .notice", ".workspace")).toEqual(["Adding…: 見える"]);
    await shot("iphone-list-making");

    box.exec.answer = (call) => (isStatus(call) ? { code: 0, stdout: "{}" } : isDo(call) ? { code: 1, stdout: JSON.stringify({ error: "no" }) } : { refuse: "spawn_failed" });
    box.exec.release();
    await page.waitForSelector(".made ::-p-text(The app refused: no)");
    expect(await drawnInside(".list > .made .notice span", ".workspace")).toEqual(["The app refused: no: 見える"]);
    await shot("iphone-list-failed");

    // 別の画面に移ったら、その知らせは残らない。
    await page.locator('[data-space="spweb"]').click();
    await until(async () => (await page.$(".made")) === null);
    await shot("iphone-after-open");
  });

  test("iPhone: 一覧の「+」では、New space だけを押せる", async () => {
    await openPage(DEVICES.iphone);
    await page.waitForSelector('[data-space="spweb"]');
    await page.locator(".list .bar .new").click();
    await page.waitForSelector(".menu.sheet");
    expect(await page.$eval(".sheet-title", (title) => title.textContent)).toBe("Open a space to add things to it");
    await shot("iphone-list-menu");
  });

  describe("worktree", () => {
    /** box の git。web のフォルダは app のチェックアウト。 */
    const git = (call: ExecCall): ExecAnswer | null => {
      const [program, sub, ...rest] = call.argv;
      if (program !== "git") return null;
      if (sub === "rev-parse") return { code: 0, stdout: rest.includes("--show-toplevel") ? "/home/me/web\n" : "/home/me/web/.git\n" };
      if (sub === "check-ref-format") return { code: rest[1]?.includes(" ") ? 1 : 0 };
      if (sub === "show-ref") return { code: 1 };
      if (sub === "worktree" && rest[0] === "list") {
        return { code: 0, stdout: "worktree /home/me/web\nbranch refs/heads/main\n\nworktree /home/me/.herdr/worktrees/web/fix\nbranch refs/heads/fix\n" };
      }
      if (sub === "for-each-ref") return { code: 0, stdout: `main\t${Math.floor(Date.now() / 1000) - 3600}\nfix\t${Math.floor(Date.now() / 1000) - 7200}\n` };
      if (sub === "worktree" && rest[0] === "add") return { code: 0 };
      return { code: 128, stderr: "fatal: unknown" };
    };

    beforeEach(() => {
      box.exec.answer = (call) =>
        git(call) ?? (isHome(call) ? { code: 0, stdout: "/home/me" } : isStatus(call) ? NO_WINDOW : isCheck(call) ? installed() : { refuse: "spawn_failed" });
    });

    test("New worktree: 名前を断られたらわけを出し、直せば作って、そこを space にする", async () => {
      await openWeb(DEVICES.desktop);
      await openMenu(".tabs .new");
      await press("New worktree…");
      await page.waitForSelector(".dialog .field");
      await page.keyboard.type("new menu");
      await page.keyboard.press("Enter");
      await page.waitForSelector(".dialog .error ::-p-text(Replace spaces with)");
      expect(await drawnInside(".dialog :is(h2, .shortcuts)", ".dialog")).toEqual(["New worktree of web: 見える", "↵ create · esc cancel: 見える"]);
      const [field, dialog] = await Promise.all([".dialog .field", ".dialog"].map((selector) => page.$eval(selector, (node) => node.getBoundingClientRect().width)));
      expect(field).toBeGreaterThan((dialog ?? 0) * 0.8);
      await shot("pc-new-worktree-refused");
      for (let i = 0; i < 5; i++) await page.keyboard.press("Backspace");
      await page.keyboard.type("-menu");
      await page.keyboard.press("Enter");
      const [run] = await until(() => (box.runs.calls.length > 0 ? box.runs.calls : null));
      expect(run?.cwd).toBe("/home/me/.herdr/worktrees/web/new-menu");
      // Terminal で足したときと同じに、作った端末に打てるようになる。
      await attachOf(box, "t100");
      await until(async () => await focusedIn("[data-pane]"));
      expect(run?.labels["herdr.space"]).toMatch(/^sp[0-9a-f]{32}$/);
      const add = box.exec.calls.find(({ argv }) => argv[1] === "worktree" && argv[2] === "add");
      expect(add).toMatchObject({ argv: ["git", "worktree", "add", "-b", "new-menu", "/home/me/.herdr/worktrees/web/new-menu", "HEAD"], cwd: "/home/me/web", timeout: 600 });
      await until(async () => (await page.$(".dialog")) === null);
    });

    test("New worktree（iPhone）: 下から出し、16px の入力欄と、やめる・作るのボタン", async () => {
      await openWeb(DEVICES.iphone);
      await openMenu(".main .bar .new");
      await press("New worktree…");
      await page.waitForSelector(".dialog.sheet .field");
      expect(await page.$eval(".dialog .field", (field) => getComputedStyle(field).fontSize)).toBe("16px");
      await page.locator(".dialog .field").fill("new-menu");
      await shot("iphone-new-worktree");
      await page.locator(".dialog ::-p-text(Cancel)").click();
      await until(async () => (await page.$(".dialog")) === null);
      expect(box.exec.calls.some(({ argv }) => argv[1] === "worktree")).toBe(false);
    });

    test("入力欄のない小窓も、Esc で閉じて、Tab で後ろの端末に抜けない", async () => {
      // git の外。入力欄もボタンも出ないので、フォーカスの行き先がなくなっていた。
      box.exec.answer = (call) =>
        call.argv[0] === "git"
          ? { code: 128, stderr: "fatal: not a git repository" }
          : isHome(call)
            ? { code: 0, stdout: "/home/me" }
            : isStatus(call)
              ? NO_WINDOW
              : isCheck(call)
                ? installed()
                : { refuse: "spawn_failed" };
      await openWeb(DEVICES.desktop);
      await openMenu(".tabs .new");
      await press("New worktree…");
      await page.waitForSelector(".dialog ::-p-text(isn't inside a git repository)");
      await shot("pc-not-git");
      for (let i = 0; i < 4; i++) await page.keyboard.press("Tab");
      expect(await focusedIn(".dialog")).toBe(true);
      await page.keyboard.type("ls");
      expect(typedTo(box)).toBe("");
      await page.keyboard.press("Escape");
      await until(async () => (await page.$(".dialog")) === null);
    });

    test("Mac のアプリの窓: メニューや小窓を開いている間は Cmd+T が効かず、長押しの 2 回目も漏らさない", async () => {
      await openWeb(DEVICES.desktop, { appWindow: true });
      await openMenu(".tabs .new");
      await page.keyboard.down("Meta");
      await page.keyboard.press("t");
      await page.keyboard.up("Meta");
      expect(await page.$(".menu")).not.toBeNull();
      expect(box.runs.calls).toEqual([]);

      await press("New worktree…");
      await page.waitForSelector(".dialog .field");
      await page.keyboard.type("feat-x");
      // 画面が preventDefault したかを、あとから登録した capture の listener で見る。
      await page.evaluate(() => {
        const seen: string[] = [];
        Object.assign(window, { seenKeys: seen });
        addEventListener("keydown", (event) => event.code === "KeyT" && seen.push(`repeat=${event.repeat}:prevented=${event.defaultPrevented}`), { capture: true });
      });
      await page.keyboard.down("Meta");
      await page.keyboard.down("t");
      // 長押しの 2 回目（autoRepeat）。
      await page.keyboard.down("t");
      await page.keyboard.up("t");
      await page.keyboard.up("Meta");
      expect(await page.evaluate("window.seenKeys")).toEqual(["repeat=false:prevented=true", "repeat=true:prevented=true"]);
      expect(await page.$(".dialog")).not.toBeNull();
      expect(await page.$eval(".dialog .field", (field) => (field as HTMLInputElement).value)).toBe("feat-x");
      expect(box.runs.calls).toEqual([]);
    });

    test("New worktree（横向きの iPhone でキーボードが出たとき）: 見える高さに収め、中をスクロールしてボタンに届く", async () => {
      const long = `fatal: ${"very long git error ".repeat(40)}`;
      box.exec.answer = (call) => {
        if (call.argv[1] === "worktree" && call.argv[2] === "add") return { code: 128, stderr: long };
        return git(call) ?? (isHome(call) ? { code: 0, stdout: "/home/me" } : isStatus(call) ? NO_WINDOW : isCheck(call) ? installed() : { refuse: "spawn_failed" });
      };
      await openWeb(DEVICES.iphoneLandscape);
      await openMenu(".main .bar .new");
      await press("New worktree…");
      await page.waitForSelector(".dialog.sheet .field");
      // 横向きの iPhone の Safari でソフトキーボードを出すと、114 ピクセルしか残らない。
      await page.evaluate("showKeyboard(114, 0)");
      await page.locator(".dialog .field").fill("x");
      await page.locator(".dialog .actions ::-p-text(Create)").click();
      await page.waitForSelector(".dialog .error");
      await shot("iphone-landscape-keyboard-error");

      const seen = () =>
        page.evaluate(() => {
          const view = window.visualViewport;
          if (!view) throw new Error("visualViewport がない");
          const dialog = document.querySelector<HTMLElement>(".dialog");
          if (!dialog) throw new Error("小窓がない");
          const box = dialog.getBoundingClientRect();
          const go = document.querySelector(".dialog .actions .go")?.getBoundingClientRect();
          const inside = (rect: DOMRect | undefined) =>
            Boolean(rect && rect.height > 0 && rect.top >= view.offsetTop - 1 && rect.bottom <= view.offsetTop + view.height + 1);
          return { 小窓が収まる: inside(box), 中をスクロールできる: dialog.scrollHeight > dialog.clientHeight, 作るが見える: inside(go) };
        });
      // 直す前は、小窓の枠は収まるが、中身が枠からはみ出し、スクロールもできないのでボタンに届かない。
      expect(await seen()).toMatchObject({ 小窓が収まる: true, 作るが見える: false });
      await page.evaluate(() => {
        const dialog = document.querySelector(".dialog");
        if (dialog) dialog.scrollTop = dialog.scrollHeight;
      });
      expect(await seen()).toEqual({ 小窓が収まる: true, 中をスクロールできる: true, 作るが見える: true });
      await shot("iphone-landscape-keyboard-scrolled");
    });

    test("New worktree: 作っている途中で小窓を閉じても space は作るが、そのとき開いている画面は動かさない", async () => {
      box.exec.answer = (call) => {
        if (call.argv[1] === "worktree" && call.argv[2] === "add") return "hold";
        return git(call) ?? (isHome(call) ? { code: 0, stdout: "/home/me" } : isStatus(call) ? NO_WINDOW : isCheck(call) ? installed() : { refuse: "spawn_failed" });
      };
      await openWeb(DEVICES.desktop);
      await openMenu(".tabs .new");
      await press("New worktree…");
      await page.waitForSelector(".dialog .field");
      await page.keyboard.type("feat-x");
      await page.keyboard.press("Enter");
      await until(() => box.exec.calls.some(({ argv }) => argv[1] === "worktree" && argv[2] === "add"));

      // git を待たずに小窓を閉じ、別の用で「+」のメニューを開いた。
      await page.keyboard.press("Escape");
      await until(async () => (await page.$(".dialog")) === null);
      await openMenu(".tabs .new");
      box.exec.answer = (call) =>
        git(call) ?? (isHome(call) ? { code: 0, stdout: "/home/me" } : isStatus(call) ? NO_WINDOW : isCheck(call) ? installed() : { refuse: "spawn_failed" });
      box.exec.release();

      // space は作る。開いているメニューは閉じず、見ているタブもフォーカスも動かさない。
      const [run] = await until(() => (box.runs.calls.length > 0 ? box.runs.calls : null));
      expect(run?.cwd).toBe("/home/me/.herdr/worktrees/web/feat-x");
      expect(await page.$(".menu")).not.toBeNull();
      expect(await page.$eval('.tab[aria-current="true"]', (tab) => tab.textContent)).toBe("zsh");
      expect(await focusedIn(".menu")).toBe(true);
      await shot("pc-worktree-after-close");
    });

    test("New worktree（iPad）: iPhone と同じく、やめる・作るのボタンを出し、入力欄を 16px にする", async () => {
      await openWeb(DEVICES.ipad);
      await openMenu(".tabs .new");
      await press("New worktree…");
      await page.waitForSelector(".dialog .field");
      // ソフトキーボードに Esc がないので、押して閉じる・作るができること。13px だと Safari が拡大する。
      expect(await drawnInside(".dialog .actions button", ".dialog")).toEqual(["Cancel: 見える", "Create: 見える"]);
      expect(await page.$eval(".dialog .field", (field) => getComputedStyle(field).fontSize)).toBe("16px");
      await shot("ipad-new-worktree");
    });

    test("Open worktree（iPad でキーボードが出たとき）: 小窓を見える高さに収める", async () => {
      await openWeb(DEVICES.ipad);
      await openMenu(".tabs .new");
      await press("Open worktree…");
      await page.waitForSelector(".checkouts button");
      // 縦の iPad でソフトキーボードを出すと、400 ピクセルほど低くなる。
      await page.evaluate("showKeyboard(780, 0)");
      const fits = await page.evaluate(() => {
        const view = window.visualViewport;
        const dialog = document.querySelector(".dialog")?.getBoundingClientRect();
        if (!view || !dialog) throw new Error("小窓か visualViewport がない");
        return { 上が入る: dialog.top >= view.offsetTop - 1, 下が入る: dialog.bottom <= view.offsetTop + view.height + 1 };
      });
      expect(fits).toEqual({ 上が入る: true, 下が入る: true });
      await shot("ipad-open-worktree-keyboard");
    });

    test("Open worktree: 元のチェックアウトを先に並べ、開いている space はそこを開き、なければ space を作る", async () => {
      await openWeb(DEVICES.desktop);
      await openMenu(".tabs .new");
      await press("Open worktree…");
      await page.waitForSelector(".checkouts button");
      const rows = await page.$$eval(".checkouts button", (buttons) => buttons.map((button) => button.textContent));
      expect(rows).toEqual(["mainmain checkoutopen~/web", "fix2h~/.herdr/worktrees/web/fix"]);
      await shot("pc-open-worktree");
      await page.keyboard.type("fix");
      await page.keyboard.press("Enter");
      const [run] = await until(() => (box.runs.calls.length > 0 ? box.runs.calls : null));
      expect(run?.cwd).toBe("/home/me/.herdr/worktrees/web/fix");
    });
  });

  test("Mac の、アプリとして入れた Chrome の窓では、メニューに Cmd+T・Cmd+N を出し、押すとそのとおりに足す", async () => {
    box.exec.answer = (call) => (isStatus(call) ? NO_WINDOW : isCheck(call) ? installed("claude") : { refuse: "spawn_failed" });
    await openWeb(DEVICES.desktop, { appWindow: true });
    await page.locator(".tabs .new").click();
    await until(async () => (await items()).includes("Terminal ⌘T"));
    expect(await items()).toContain("New space ⌘N");
    await shot("pc-app-window-menu");
    await page.keyboard.press("Escape");
    await page.keyboard.down("Meta");
    await page.keyboard.press("t");
    await page.keyboard.up("Meta");
    const [run] = await until(() => (box.runs.calls.length > 0 ? box.runs.calls : null));
    expect(run?.labels["herdr.space"]).toBe("spweb");
  });

  test("ポインタの機器がない画面でも、数のキーの印を出す。指だけの画面ではないので、キーは使える", async () => {
    await openWeb(DEVICES.desktop, { noPointer: true });
    await page.locator(".tabs .new").click();
    await until(async () => (await items()).includes("Claude Code 1"));
    expect(await items()).toContain("Codex 2");
  });

  test("普通のタブでは、メニューにキーの印を出さない", async () => {
    await openWeb(DEVICES.desktop);
    await page.locator(".tabs .new").click();
    await until(async () => (await items()).includes("Claude Code 1"));
    expect(await items()).toContain("Terminal");
    expect(await items()).not.toContain("Terminal ⌘T");
  });
});
