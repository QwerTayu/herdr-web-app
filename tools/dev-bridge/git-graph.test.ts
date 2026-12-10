// git-graph のビューアーを、headless の Chrome で開いて確かめる。
// 偽の core は、machine.exec を、一時のフォルダの中のリポジトリでだけ、本物の git に動かさせる。動かすのは git だけ。
// 画面を撮るときは、VIEWER_SHOTS に置き場所のフォルダを渡す。
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import puppeteer, { type Browser, type BrowserContext, type Page, type Viewport } from "puppeteer-core";
import { build } from "vite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { capped, type Terminal } from "../../src/protocol/index.ts";
import { type Attach, FakeFiles, type FakeExec, FakeLayout, FakeSocket, terminal } from "../../src/web/test/fake-hub.ts";
import { type Bridge, builtPage, startBridge } from "./bridge.ts";
import { CHROME, DEVICES, FAKE_KEYBOARD } from "./chrome.ts";
import type { Connect } from "./machines.ts";
import { commitIn, GIT_ENV, git, makeSampleRepo } from "./sample-repo.ts";

const ROOT = join(import.meta.dirname, "../..");
/** ほかのテストが使う dist とは分ける。 */
const BUILT = "dist/git-graph-test";
const SHOTS = process.env.VIEWER_SHOTS;

const DISK = realpathSync(mkdtempSync(join(tmpdir(), "herdr-git-graph-")));
let REPO = "";

const block = (address: string, rest: object = {}) => ({ id: `p-${address}`, type: "block", content: { terminal: address }, ...rest });
const graphBlock = (id: string, rest: object = {}) => ({ id, type: "block", content: { mod: "git-graph" }, ...rest });
/** 左に端末、右に git-graph。ほかに、git-graph だけのタブ（コマンドパレットで開いた形）と、端末だけのタブ。 */
const LAYOUT = {
  spaces: [
    {
      id: "demo",
      name: "demo",
      folder: "/srv/demo",
      tabs: [
        { id: "work", name: "work", root: { type: "row", children: [block("t1", { size: { weight: 0.4 } }), graphBlock("g", { size: { weight: 0.6 } })] } },
        { id: "graph", root: graphBlock("whole") },
        { id: "logs", name: "logs", root: block("t2") },
      ],
    },
  ],
};

const execs: { readonly argv: readonly string[]; readonly on?: string }[] = [];
/** 出力を上限で切る包み。中の argv を見るときは、これを外す。 */
const WRAPPER = capped([]);
const inside = (argv: readonly string[]): readonly string[] =>
  WRAPPER.every((word, at) => argv[at] === word) ? argv.slice(WRAPPER.length) : argv;
/** 動かした git の、`-C <フォルダ>` のあとの最初の言葉（log・status など）。 */
const gitCommands = () => execs.map(({ argv }) => argv[argv.indexOf("-C") + 2] ?? "");

/** 一時のフォルダの中のリポジトリで、git と、大きさを見る決まった形の sh だけを、本物で動かす。 */
const exec: FakeExec = async (params) => {
  // space の一覧が、worktree かどうかを見分けるために聞く git（src/web/space-repos.ts）。この確かめの数には入れない。
  if (params.argv[0] === "git" && params.argv[1] === "rev-parse") {
    return { error: { code: -32602, message: "動かさない", data: { kind: "invalid_params", hint: "" } } };
  }
  execs.push(params);
  const [program = "", ...args] = inside(params.argv);
  // git はフォルダが `-C` の次、sh は `sh -c <文> sh <パス>` の 4 つ目。
  const target = program === "git" ? (args[args.indexOf("-C") + 1] ?? "") : program === "sh" ? (args[3] ?? "") : "";
  if (!(target === DISK || target.startsWith(`${DISK}/`))) {
    return { error: { code: -32602, message: "動かさない", data: { kind: "invalid_params", hint: "" } } };
  }
  // 包みも本物の sh で動かして、切り方と終了コードの受け渡しごと確かめる。
  const [outer = "", ...outerArgs] = params.argv;
  const ran = spawnSync(outer, outerArgs, { env: GIT_ENV, maxBuffer: 16 * 1024 * 1024 });
  const result = { code: ran.status, signal: null, stdout: ran.stdout.toString("base64"), stderr: ran.stderr.toString("base64"), truncated: false, timed_out: false, ms: 1 };
  return { result };
};

const core = { silent: false, refuseHello: null, terminals: [] as Terminal[], files: new FakeFiles(), layout: new FakeLayout(), exec };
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
        socket.event("size", attach.terminal, { cols: attach.cols, rows: attach.rows });
        attach.accept();
        socket.data(attach.channel, `${attach.terminal}$ `);
      }
    },
    end() {},
  };
};

const until = <T>(read: () => T, timeout = 10_000) => vi.waitUntil(read, { timeout });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!existsSync(CHROME))("git-graph", { timeout: 40_000 }, () => {
  let bridge: Bridge;
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let problems: string[];

  beforeAll(async () => {
    await build({ configFile: join(ROOT, "vite.config.ts"), root: join(ROOT, "src/web"), build: { outDir: join(ROOT, BUILT) }, logLevel: "warn" });
    bridge = await startBridge(0, { box }, () => builtPage(BUILT));
    browser = await puppeteer.launch({ executablePath: CHROME, headless: true });
    REPO = makeSampleRepo(DISK);
    mkdirSync(join(REPO, "src"));
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await bridge?.close();
    rmSync(DISK, { recursive: true, force: true });
  });

  beforeEach(() => {
    core.terminals = [terminal("t1", { title: "claude", cwd: join(REPO, "src") }), terminal("t2", { title: "server" })];
    core.layout.write(LAYOUT);
    execs.length = 0;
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
    await page.exposeFunction("reportViolation", (what: string) => problems.push(`CSP: ${what}`));
    await page.evaluateOnNewDocument(
      'addEventListener("securitypolicyviolation", (event) => reportViolation(`${event.violatedDirective} ${event.blockedURI}`))',
    );
    await page.setViewport(viewport);
    if (viewport.hasTouch) await page.evaluateOnNewDocument(FAKE_KEYBOARD);
    await page.goto(bridge.url);
    await page.locator('[data-space="demo"]').click();
  }

  const untilRows = () => page.waitForSelector(".git-row");
  const textOf = (selector: string) => page.$eval(selector, (node) => (node as unknown as { innerText: string }).innerText);
  const texts = (selector: string) => page.$$eval(selector, (nodes) => nodes.map((node) => (node as unknown as { innerText: string }).innerText));
  const subjects = () => texts(".git-row .subject");
  const rectOf = (selector: string) =>
    page.$eval(selector, (node) => node.getBoundingClientRect().toJSON() as Record<"x" | "y" | "width" | "height", number>);
  const tap = async (selector: string) => {
    const { x, y, width, height } = await rectOf(selector);
    await page.touchscreen.tap(x + width / 2, y + height / 2);
  };
  /**
   * 指で 1 回なぞって、上へ送る。`Input.synthesizeScrollGesture` は、Linux の headless の Chrome
   * では指の入力を作れず、1 画素も動かないので、ほかのテストと同じく touch の出来事を送る。
   */
  const swipeUp = async (selector: string, distance: number) => {
    const { x, y, width, height } = await rectOf(selector);
    const from = y + height * 0.85;
    await page.touchscreen.touchStart(Math.round(x + width / 2), Math.round(from));
    for (let moved = 20; moved <= distance; moved += 20) await page.touchscreen.touchMove(Math.round(x + width / 2), Math.round(from - moved));
    await page.touchscreen.touchEnd();
  };
  const logs = () => gitCommands().filter((command) => command === "log").length;
  const shoot = async (name: string) => {
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) as `${string}.png` });
  };

  describe("PC", () => {
    test("分割の中に、新しい順の 400 件を、枝の線と ref の印を付けて出す。描くのは見えている行の前後だけ", async () => {
      await openPage(DEVICES.desktop);
      await untilRows();
      await shoot("pc-split");
      expect(await textOf(".viewer .head .name")).toBe("Git Graph");
      expect(await textOf(".viewer .head small")).toBe(REPO);
      expect((await subjects()).slice(0, 4)).toEqual(["まだ送っていない変更", "誤字を直す", "README を直す", "git-graph の線を描く"]);
      // 線と丸。
      expect(await page.$$eval(".git-row:first-child .lines :is(path, circle)", (marks) => marks.length)).toBeGreaterThan(1);
      // 今のブランチは塗りつぶし、リモートより進んでいるので、リモートは別の印。
      expect(await texts(".git-row:first-child .chip")).toEqual(["main"]);
      expect(await page.$eval('.chip[data-head="true"]', (chip) => chip.textContent)).toBe("main");
      expect(await page.$$eval(".git-row", (rows) => rows.some((row) => row.textContent?.includes("origin/main")))).toBe(true);
      // 400 件を読んでも、描くのは一部。いちばん下までスクロールできる高さはある。
      const rows = await page.$$eval(".git-row", (each) => each.length);
      expect(rows).toBeLessThan(80);
      expect(await page.$eval(".git-rows", (list) => list.getBoundingClientRect().height)).toBe(400 * 24);
      // 動かしたのは git だけで、決まった前置きと、フォルダの 1 要素。
      const FIXED = [...WRAPPER, "git", "--no-optional-locks", "--literal-pathspecs", "-c", "core.fsmonitor=false", "-c", "log.showSignature=false", "-C"];
      for (const { argv } of execs) expect(argv.slice(0, FIXED.length + 1)).toEqual([...FIXED, argv[FIXED.length]]);
      expect(gitCommands().slice(0, 5)).toEqual(["rev-parse", "for-each-ref", "rev-parse", "status", "log"]);
      expect(execs[0]?.argv[FIXED.length]).toBe(join(REPO, "src"));
    });

    test("5 秒ごとに見るのは ref・HEAD・変わったファイルだけ。変わらなければ log を読まず、コミットが増えたら読み直す", async () => {
      await openPage(DEVICES.desktop);
      await untilRows();
      await until(() => logs() === 1);
      await pause(5_600);
      expect(logs()).toBe(1);
      expect(gitCommands().slice(5)).toEqual(["for-each-ref", "rev-parse", "status"]);
      commitIn(REPO, "notes/main.md", "5 秒のあとのコミット", 3);
      await page.waitForFunction(`document.querySelector(".git-row .subject")?.textContent === "5 秒のあとのコミット"`, { timeout: 8_000 });
      expect(logs()).toBe(2);
    });

    test("変更があると、log を読み直さずに、いちばん上にまだコミットしていない変更の行を出す。押すと変わったファイル、ファイルを押すと差分", async () => {
      await openPage(DEVICES.desktop);
      await untilRows();
      writeFileSync(join(REPO, "README.md"), "書き換えた\n");
      writeFileSync(join(REPO, "src/new.ts"), "export const fresh = 1;\n");
      try {
        await page.locator('.viewer [aria-label="Reload"]').click();
        await page.waitForFunction(`document.querySelector(".git-row .subject")?.textContent === "Uncommitted changes (2)"`);
        expect(logs()).toBe(1);
        await page.locator('.git-row[data-kind="work"]').click();
        await page.waitForSelector(".git-file");
        expect(await textOf(".git-info .git-message")).toBe("Uncommitted changes");
        expect([await texts(".git-file .status"), await texts(".git-file .file"), await texts(".git-file .folder")]).toEqual([
          ["M", "U"],
          ["README.md", "new.ts"],
          ["", "src"],
        ]);
        expect([await texts(".git-file .added"), await texts(".git-file .deleted")]).toEqual([["+1"], ["−1"]]);
        await page.locator('.git-file[data-status="?"]').click();
        await page.waitForSelector('.git-diff .line[data-kind="added"]');
        expect(await texts(".git-diff .line")).toEqual(["@@ -0,0 +1 @@", "+export const fresh = 1;"]);
        await shoot("pc-diff");
        await page.locator('[aria-label="Back to the file list"]').click();
        await page.waitForSelector(".git-files");
        await page.locator(".git-close").click();
        await until(async () => (await page.$(".git-detail")) === null);
      } finally {
        git(REPO, "checkout", "--", "README.md");
        rmSync(join(REPO, "src/new.ts"));
      }
    });

    test("コミットを押すと、メッセージと変わったファイル。マージは 1 つ目の親との差", async () => {
      await openPage(DEVICES.desktop);
      await untilRows();
      const merge = await page.$$eval(".git-row", (rows) => rows.findIndex((row) => row.getAttribute("data-kind") === "merge"));
      await page.locator(`.git-row:nth-child(${merge + 1})`).click();
      await page.waitForSelector(".git-file");
      expect(await textOf(".git-info .git-message")).toMatch(/ を入れる$/);
      expect(await textOf(".git-info .meta")).toMatch(/^(Aoi|Ren|Mio) <\w+@example\.com> · 2026-\d\d-\d\d \d\d:\d\d$/);
      expect((await texts(".git-file .file")).length).toBeGreaterThan(0);
      expect(await page.$eval('.git-row[aria-selected="true"]', (row) => row.getAttribute("data-kind"))).toBe("merge");
      await shoot("pc-commit");
    });

    test("ブランチで絞ると、その ref の履歴だけを読む。リモートのブランチも選べる", async () => {
      await openPage(DEVICES.desktop);
      await untilRows();
      const options = await page.$$eval(".viewer .git-branch option", (each) => each.map((option) => option.textContent));
      expect(options.slice(0, 3)).toEqual(["All branches", "fix/typo", "main"]);
      expect(options).toContain("origin/feature/graph");
      await page.select(".viewer .git-branch", "refs/heads/fix/typo");
      await page.waitForFunction(`document.querySelector(".git-row .subject")?.textContent === "誤字を直す"`);
      expect((await subjects()).slice(0, 3)).toEqual(["誤字を直す", "git-graph の線を描く", "git-graph を足す"]);
      const log = execs.findLast(({ argv }) => argv.includes("log"));
      const at = (log?.argv.indexOf("-C") ?? -1) + 2;
      expect(log?.argv.slice(at, at + 2)).toEqual(["log", "refs/heads/fix/typo"]);
    });

    test("検索に合う行を明るくし、Enter で次の合う行を選ぶ。打つ先がビューアーなら、↓ と Esc も効き、端末には入らない", async () => {
      await openPage(DEVICES.desktop);
      await untilRows();
      await page.locator(".viewer .git-search").click();
      await page.keyboard.type("git-graph");
      await until(async () => (await page.$$('.git-row[data-hit="true"]')).length === 2);
      expect(await textOf(".viewer .git-hits .hnum")).toBe("2 found");
      await page.keyboard.press("Enter");
      await page.waitForFunction(`document.querySelector('.git-row[aria-selected="true"] .subject')?.textContent === "git-graph の線を描く"`);
      await page.keyboard.press("Enter");
      await page.waitForFunction(`document.querySelector('.git-row[aria-selected="true"] .subject')?.textContent === "git-graph を足す"`);
      await shoot("pc-search");
      await page.keyboard.press("Escape");
      expect(await page.$eval(".viewer .git-search", (input) => (input as HTMLInputElement).value)).toBe("");
      // 見出しを押すと、キーは履歴に届く。Esc で閉じ、↓ で 1 行目、j で 2 行目。
      await page.locator(".viewer .head .name").click();
      await page.keyboard.press("Escape");
      await until(async () => (await page.$(".git-detail")) === null);
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("j");
      const second = (await subjects())[1];
      await page.waitForFunction(`document.querySelector('.git-row[aria-selected="true"] .subject')?.textContent === ${JSON.stringify(second)}`);
      await page.keyboard.press("Escape");
      await until(async () => (await page.$(".git-detail")) === null);
      expect(line.typed(line.attaches.find(({ terminal }) => terminal === "t1")?.channel ?? -1)).toBe("");
    });

    test("リポジトリの外のフォルダなら、わけとフォルダを出し、もう一度読める", async () => {
      core.terminals = [terminal("t1", { title: "claude", cwd: DISK }), terminal("t2")];
      await openPage(DEVICES.desktop);
      await page.waitForSelector(".viewer .state .err");
      expect(await textOf(".viewer .state .err")).toBe("Couldn't open the git repository.");
      expect(await texts(".viewer .state code")).toEqual([expect.stringContaining("not a git repository"), DISK]);
      expect(gitCommands()).toEqual(["rev-parse"]);
      await shoot("pc-no-repo");
    });

    test("git-graph だけのタブは、全体に出す", async () => {
      await openPage(DEVICES.desktop);
      await page.locator(".top .tab:nth-child(2)").click();
      await untilRows();
      expect(await texts(".top .tabs .tab .name")).toEqual(["work", "Git Graph", "logs"]);
      expect(await page.$$eval(".slot", (slots) => slots.length)).toBe(1);
      // 広いので、作った人と日時も出す。
      expect(await page.$eval(".git-row .author", (author) => getComputedStyle(author).display)).not.toBe("none");
      await shoot("pc-whole");
    });
  });

  describe("iPhone", () => {
    test("端末の段の git-graph を押すと履歴だけを見せ、下の帯がブランチ・検索・上と下に替わる。行を押すと中身", async () => {
      await openPage(DEVICES.iphone);
      await page.waitForSelector(".terminals .tab:nth-child(2)");
      expect(await texts(".terminals .tab .name")).toEqual(["claude", "Git Graph"]);
      await tap(".terminals .tab:nth-child(2)");
      await untilRows();
      expect(await page.$$eval(".git-keys :is(select, input, button)", (tools) => tools.map((tool) => tool.getAttribute("aria-label")))).toEqual([
        "Branch",
        "Search",
        "Row up",
        "Row down",
      ]);
      // 帯の入力欄は 16px なので、フォーカスしてもページは拡大しない。
      expect(await page.$eval(".git-keys input", (input) => getComputedStyle(input).fontSize)).toBe("16px");
      // 狭いので、作った人と日時は隠す。行は指で押せる高さ。
      expect(await page.$eval(".git-row .author", (author) => getComputedStyle(author).display)).toBe("none");
      expect((await rectOf(".git-row")).height).toBe(34);
      await shoot("iphone-list");
      await tap('.keys [aria-label="Row down"]');
      await page.waitForSelector(".git-file");
      await tap(".git-file");
      await page.waitForSelector(".git-diff .line");
      await shoot("iphone-diff");
      expect(await page.evaluate("visualViewport.scale")).toBe(1);
    });

    test("見出しの検索欄がない iPhone でも、斜線のキーで下の帯の検索欄にフォーカスする", async () => {
      await openPage(DEVICES.iphone);
      await page.waitForSelector(".terminals .tab:nth-child(2)");
      await tap(".terminals .tab:nth-child(2)");
      await untilRows();
      // 狭い画面には、見出しそのものがない。
      expect(await page.$(".viewer .head .git-search")).toBeNull();

      await page.keyboard.press("/");
      await page.waitForFunction('document.activeElement?.classList.contains("git-search")');
      expect(await page.evaluate('Boolean(document.activeElement?.closest(".git-keys"))')).toBe(true);
      await page.keyboard.type("git-graph");
      await until(async () => (await page.$$('.git-row[data-hit="true"]')).length === 2);
    });

    test("400 行を指でなぞっても、描く行は見えている分だけで、長く止まらない（CPU を 4 倍遅くして測る）", async () => {
      await openPage(DEVICES.iphone);
      await tap(".terminals .tab:nth-child(2)");
      await untilRows();
      const cdp = await page.createCDPSession();
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
      await page.evaluate(`(() => {
        const list = document.querySelector(".git-list");
        const seen = { gaps: [], tasks: [], rows: 0, done: false };
        window.seen = seen;
        new PerformanceObserver((found) => { for (const task of found.getEntries()) seen.tasks.push(task.duration); }).observe({ type: "longtask" });
        let last = performance.now();
        const frame = (now) => {
          seen.gaps.push(now - last);
          last = now;
          seen.rows = Math.max(seen.rows, list.querySelectorAll(".git-row").length);
          if (!seen.done) requestAnimationFrame(frame);
        };
        requestAnimationFrame(frame);
      })()`);
      const { height } = await rectOf(".git-list");
      const bottom = () => page.$eval(".git-list", (list) => list.scrollTop + list.clientHeight >= list.scrollHeight - 2);
      for (let swipe = 0; swipe < 60 && !(await bottom()); swipe++) await swipeUp(".git-list", Math.round(height * 0.7));
      expect(await bottom()).toBe(true);
      const seen = (await page.evaluate(`(() => { window.seen.done = true; return window.seen; })()`)) as { gaps: number[]; tasks: number[]; rows: number };
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
      const sorted = seen.gaps.toSorted((a, b) => a - b);
      const report = {
        frames: sorted.length,
        p50: Math.round(sorted[Math.floor(sorted.length * 0.5)] ?? 0),
        p95: Math.round(sorted[Math.floor(sorted.length * 0.95)] ?? 0),
        worst: Math.round(sorted.at(-1) ?? 0),
        longTasks: seen.tasks.map(Math.round),
        rows: seen.rows,
      };
      console.log(`iPhone で 400 行をなぞった（CPU 4 倍遅く）: ${JSON.stringify(report)}`);
      expect(seen.rows).toBeLessThan(60);
      expect(report.p95).toBeLessThan(50);
      expect(Math.max(0, ...seen.tasks)).toBeLessThan(150);
      // いちばん下は、新しいほうから 400 件目。
      const oldest = git(REPO, "log", "--exclude=refs/stash", "--all", "--date-order", "--max-count=400", "--format=%s").trim().split("\n").at(-1);
      expect(await textOf(".git-row:last-child .subject")).toBe(oldest);
      await shoot("iphone-bottom");
    });
  });

  test("iPad では、見出しに道具を並べ、git-graph を押すと、下の帯も git-graph の操作に替わる", async () => {
    await openPage(DEVICES.ipad);
    await untilRows();
    expect(await page.$$eval(".viewer .head .git-tools > *", (tools) => tools.map((tool) => tool.getAttribute("aria-label")))).toEqual([
      "Branch",
      "Search",
      "Reload",
    ]);
    await tap(".git-row:nth-child(3)");
    await page.waitForSelector(".git-file");
    expect(await page.$$eval(".git-keys :is(select, input, button)", (tools) => tools.length)).toBe(4);
    await shoot("ipad-viewer");

    // 場所が狭いと、見出しの検索欄は隠れている。斜線のキーは、下の帯の検索欄にフォーカスする。
    expect(await page.$eval(".viewer .head .git-search", (input) => getComputedStyle(input).display)).toBe("none");
    await page.keyboard.press("/");
    await page.waitForFunction('document.activeElement?.classList.contains("git-search")');
    expect(await page.evaluate('Boolean(document.activeElement?.closest(".git-keys"))')).toBe(true);
  });
});
