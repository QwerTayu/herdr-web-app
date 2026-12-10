// changes のビューアーを、headless の Chrome で開いて確かめる。
// 偽の core は、machine.exec を、一時のフォルダの中のリポジトリでだけ、本物の git と stat 用の sh に動かさせる。
// 画面を撮るときは、CHANGES_SHOTS に置き場所のフォルダを渡す。
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import puppeteer, { type Browser, type BrowserContext, type Page, type Viewport } from "puppeteer-core";
import { build } from "vite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { capped, type Terminal } from "../../src/protocol/index.ts";
import { type Attach, type FakeExec, FakeFiles, FakeLayout, FakeSocket, terminal } from "../../src/web/test/fake-hub.ts";
import { type Bridge, builtPage, startBridge } from "./bridge.ts";
import { CHROME, DEVICES, FAKE_KEYBOARD } from "./chrome.ts";
import type { Connect } from "./machines.ts";
import { GIT_ENV, git } from "./sample-repo.ts";

const ROOT = join(import.meta.dirname, "../..");
/** ほかのテストが使う dist とは分ける。 */
const BUILT = "dist/changes-test";
const SHOTS = process.env.CHANGES_SHOTS;

const DISK = realpathSync(mkdtempSync(join(tmpdir(), "herdr-changes-")));
let REPO = "";

const block = (address: string, rest: object = {}) => ({ id: `p-${address}`, type: "block", content: { terminal: address }, ...rest });
const changesBlock = (id: string, rest: object = {}) => ({ id, type: "block", content: { mod: "changes" }, ...rest });
/** 左に端末、右に changes。ほかに、changes だけのタブと、端末だけのタブ。 */
const LAYOUT = {
  spaces: [
    {
      id: "demo",
      name: "demo",
      folder: "/srv/demo",
      tabs: [
        { id: "work", name: "work", root: { type: "row", children: [block("t1", { size: { weight: 0.4 } }), changesBlock("c", { size: { weight: 0.6 } })] } },
        { id: "changes", root: changesBlock("whole") },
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
/** 動かした git の、`-C <フォルダ>` のあとの最初の言葉（status・diff など）。 */
const gitCommands = () =>
  execs
    .map(({ argv }) => inside(argv))
    .filter((argv) => argv[0] === "git")
    .map((argv) => argv[argv.indexOf("-C") + 2] ?? "");

/** 一時のフォルダの中のリポジトリで、git と、ふつうのファイルかを見る決まった形の sh だけを本物で動かす。 */
const exec: FakeExec = async (params) => {
  // space の一覧が、worktree かどうかを見分けるために聞く git（src/web/space-repos.ts）。この確かめの数には入れない。
  if (params.argv[0] === "git" && params.argv[1] === "rev-parse") {
    return { error: { code: -32602, message: "動かさない", data: { kind: "invalid_params", hint: "" } } };
  }
  execs.push(params);
  const [program = "", ...args] = inside(params.argv);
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

function writeRepoFile(rel: string, content: string): void {
  const full = join(REPO, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
}

/** テスト用のリポジトリを最初のコミット状態に戻す。 */
function resetRepo(): void {
  git(REPO, "reset", "--hard", "-q", "HEAD");
  git(REPO, "clean", "-fdq");
}

describe.skipIf(!existsSync(CHROME))("changes", { timeout: 40_000 }, () => {
  let bridge: Bridge;
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let problems: string[];

  beforeAll(async () => {
    await build({ configFile: join(ROOT, "vite.config.ts"), root: join(ROOT, "src/web"), build: { outDir: join(ROOT, BUILT) }, logLevel: "warn" });
    bridge = await startBridge(0, { box }, () => builtPage(BUILT));
    browser = await puppeteer.launch({ executablePath: CHROME, headless: true });
    REPO = join(DISK, "repo");
    mkdirSync(REPO, { recursive: true });
    git(REPO, "init", "-q", "-b", "main");
    writeRepoFile("README.md", "# Demo\nline one\nline two\n");
    writeRepoFile("docs/old.md", "moved note\nsecond line\n");
    writeRepoFile("src/removed.ts", "export const old = 1;\n");
    writeRepoFile("src/app.ts", "export const version = 1;\n");
    git(REPO, "add", ".");
    git(REPO, "commit", "-q", "-m", "Initial commit");
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await bridge?.close();
    rmSync(DISK, { recursive: true, force: true });
  });

  beforeEach(() => {
    resetRepo();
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

  const textOf = (selector: string) => page.$eval(selector, (node) => (node as unknown as { innerText: string }).innerText);
  const texts = (selector: string) => page.$$eval(selector, (nodes) => nodes.map((node) => (node as unknown as { innerText: string }).innerText));
  const rectOf = (selector: string) =>
    page.$eval(selector, (node) => node.getBoundingClientRect().toJSON() as Record<"x" | "y" | "width" | "height", number>);
  const tap = async (selector: string) => {
    const { x, y, width, height } = await rectOf(selector);
    await page.touchscreen.tap(x + width / 2, y + height / 2);
  };
  const shoot = async (name: string) => {
    if (SHOTS) {
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: join(SHOTS, `${name}.png`) as `${string}.png` });
    }
  };

  /** 変更・追加・削除・名前の変更・未追跡の 5 種類をまとめて作る。 */
  function makeAllKinds(): void {
    writeRepoFile("README.md", "# Demo\nline one updated\nline two\nextra line\n");
    writeRepoFile("src/added.ts", "export const added = true;\nexport const count = 2;\n");
    git(REPO, "add", "src/added.ts");
    rmSync(join(REPO, "src/removed.ts"));
    git(REPO, "mv", "docs/old.md", "docs/renamed.md");
    writeRepoFile("notes/untracked.txt", "brand new note\n");
  }

  describe("PC", () => {
    test("変更がないときは No uncommitted changes を出し、diff も for-each-ref も動かさない", async () => {
      await openPage(DEVICES.desktop);
      await page.waitForSelector(".changes .state");
      expect(await textOf(".viewer .head .name")).toBe("Changes");
      expect(await textOf(".viewer .head small")).toBe(REPO);
      expect(await textOf(".viewer .head .changes-count")).toBe("0 files");
      expect(await texts(".viewer .head .changes-totals span")).toEqual(["+0", "−0"]);
      expect(await textOf(".changes .state")).toBe("No uncommitted changes");
      await shoot("pc-empty");

      const FIXED = [...WRAPPER, "git", "--no-optional-locks", "--literal-pathspecs", "-c", "core.fsmonitor=false", "-c", "log.showSignature=false", "-C"];
      for (const { argv } of execs.filter(({ argv }) => inside(argv)[0] === "git")) {
        expect(argv.slice(0, FIXED.length + 1)).toEqual([...FIXED, argv[FIXED.length]]);
      }
      expect(gitCommands()).toEqual(["rev-parse", "rev-parse", "status"]);
    });

    test("変更・追加・削除・名前の変更・未追跡をパス順に出し、選ぶと差分が見える。同じ行でもう一度押すと閉じる", async () => {
      makeAllKinds();
      await openPage(DEVICES.desktop);
      await page.waitForSelector('.changes-diff .git-diff .line[data-kind="added"]');

      expect(await textOf(".viewer .head .changes-count")).toBe("6 files");
      // README (+2/-1), docs/old.md (+0/-2), docs/renamed.md (+2/-0), src/added.ts (+2/-0), src/removed.ts (+0/-1)。未追跡は数えない。
      expect(await texts(".viewer .head .changes-totals span")).toEqual(["+6", "−4"]);
      expect([await texts(".changes-list .git-file .status"), await texts(".changes-list .git-file .file"), await texts(".changes-list .git-file .folder")]).toEqual([
        ["M", "D", "A", "A", "A", "D"],
        ["README.md", "old.md", "renamed.md", "untracked.txt", "added.ts", "removed.ts"],
        ["", "docs", "docs", "notes", "src", "src"],
      ]);
      // 最初は先頭（README.md）が自動で選ばれて差分が出ている。
      expect(await textOf(".changes-diff .git-bar .path")).toBe("README.md");
      expect(await texts(".changes-diff .git-diff .line")).toEqual([
        "@@ -1,3 +1,4 @@",
        " # Demo",
        "-line one",
        "+line one updated",
        " line two",
        "+extra line",
      ]);
      await shoot("pc-changes");

      // 名前の変更の元（削除）
      await page.locator(".changes-list .git-file:nth-child(2)").click();
      await page.waitForFunction('document.querySelector(".changes-diff .git-bar .path")?.textContent === "docs/old.md"');
      await page.waitForSelector('.changes-diff .git-diff .line[data-kind="deleted"]');
      expect(await texts(".changes-diff .git-diff .line")).toEqual(["@@ -1,2 +0,0 @@", "-moved note", "-second line"]);

      // 名前の変更の先（追加）
      await page.locator(".changes-list .git-file:nth-child(3)").click();
      await page.waitForFunction('document.querySelector(".changes-diff .git-bar .path")?.textContent === "docs/renamed.md"');
      await page.waitForSelector('.changes-diff .git-diff .line[data-kind="added"]');
      expect(await texts(".changes-diff .git-diff .line")).toEqual(["@@ -0,0 +1,2 @@", "+moved note", "+second line"]);

      // 未追跡ファイル
      await page.locator(".changes-list .git-file:nth-child(4)").click();
      await page.waitForFunction('document.querySelector(".changes-diff .git-bar .path")?.textContent === "notes/untracked.txt"');
      await page.waitForSelector('.changes-diff .git-diff .line[data-kind="added"]');
      expect(await texts(".changes-diff .git-diff .line")).toEqual(["@@ -0,0 +1 @@", "+brand new note"]);

      // 追加（ステージ済み）
      await page.locator(".changes-list .git-file:nth-child(5)").click();
      await page.waitForFunction('document.querySelector(".changes-diff .git-bar .path")?.textContent === "src/added.ts"');
      await page.waitForSelector('.changes-diff .git-diff .line[data-kind="added"]');
      expect(await texts(".changes-diff .git-diff .line")).toEqual(["@@ -0,0 +1,2 @@", "+export const added = true;", "+export const count = 2;"]);

      // 削除
      await page.locator(".changes-list .git-file:nth-child(6)").click();
      await page.waitForFunction('document.querySelector(".changes-diff .git-bar .path")?.textContent === "src/removed.ts"');
      await page.waitForSelector('.changes-diff .git-diff .line[data-kind="deleted"]');
      expect(await texts(".changes-diff .git-diff .line")).toEqual(["@@ -1 +0,0 @@", "-export const old = 1;"]);

      // 同じ行をもう一度押すと差分を閉じる。
      await page.locator(".changes-list .git-file:nth-child(6)").click();
      await page.waitForSelector(".changes-diff .git-note");
      expect(await textOf(".changes-diff .git-note")).toBe("Select a file to view its changes");

      // キーボードで移動・閉じられ、端末にキーが漏れない。
      await page.locator(".viewer .head .name").click();
      await page.keyboard.press("ArrowDown");
      await page.waitForFunction('document.querySelector(".changes-diff .git-bar .path")?.textContent === "README.md"');
      await page.keyboard.press("j");
      await page.waitForFunction('document.querySelector(".changes-diff .git-bar .path")?.textContent === "docs/old.md"');
      await page.keyboard.press("k");
      await page.waitForFunction('document.querySelector(".changes-diff .git-bar .path")?.textContent === "README.md"');
      await page.keyboard.press("Escape");
      await page.waitForSelector(".changes-diff .git-note");
      expect(line.typed(line.attaches.find(({ terminal }) => terminal === "t1")?.channel ?? -1)).toBe("");

      // どの git diff にも --no-ext-diff と --no-textconv が付いている。
      for (const { argv } of execs.filter(({ argv }) => inside(argv)[0] === "git" && argv.includes("diff"))) {
        expect(argv).toContain("--no-ext-diff");
        expect(argv).toContain("--no-textconv");
      }
    });

    test("読み直しで変化に付いていく（編集・追加・戻し）", async () => {
      writeRepoFile("README.md", "# Demo\nfirst edit\nline two\n");
      await openPage(DEVICES.desktop);
      await page.waitForSelector('.changes-diff .git-diff .line[data-kind="added"]');
      expect(await texts(".changes-diff .git-diff .line")).toContain("+first edit");

      // ファイルをさらに書き換え、未追跡ファイルを足す。5 秒ごとの読み直しで両方反映される。
      writeRepoFile("README.md", "# Demo\nsecond edit\nline two\n");
      writeRepoFile("src/extra.ts", "export const extra = 1;\n");
      await page.waitForFunction('document.querySelector(".viewer .head .changes-count")?.textContent === "2 files"', { timeout: 8_000 });
      await page.waitForFunction(
        'Array.from(document.querySelectorAll(".changes-diff .git-diff .line")).some((node) => node.textContent === "+second edit")',
        { timeout: 8_000 },
      );

      // 開いていた README.md を戻すと一覧から消え、残った src/extra.ts が自動で開く。
      git(REPO, "checkout", "--", "README.md");
      await page.locator('.viewer [aria-label="Reload"]').click();
      await page.waitForFunction('document.querySelector(".changes-diff .git-bar .path")?.textContent === "src/extra.ts"');
      expect(await textOf(".viewer .head .changes-count")).toBe("1 file");

      // 最後の変更も消すと No uncommitted changes。
      rmSync(join(REPO, "src/extra.ts"));
      await page.locator('.viewer [aria-label="Reload"]').click();
      await page.waitForSelector(".changes .state");
      expect(await textOf(".changes .state")).toBe("No uncommitted changes");
    });

    test("リポジトリでないフォルダなら、わけとフォルダを出し、もう一度読める", async () => {
      core.terminals = [terminal("t1", { title: "claude", cwd: DISK }), terminal("t2")];
      await openPage(DEVICES.desktop);
      await page.waitForSelector(".viewer .state .err");
      expect(await textOf(".viewer .state .err")).toBe("Couldn't open the git repository.");
      expect(await texts(".viewer .state code")).toEqual([expect.stringContaining("not a git repository"), DISK]);
      expect(gitCommands()).toEqual(["rev-parse"]);
      await shoot("pc-no-repo");
    });

    test("changes だけのタブは、タブ名が Changes になり全体に出す", async () => {
      makeAllKinds();
      await openPage(DEVICES.desktop);
      await page.locator(".top .tab:nth-child(2)").click();
      await page.waitForSelector(".changes-list .git-file");
      expect(await texts(".top .tabs .tab .name")).toEqual(["work", "Changes", "logs"]);
      expect(await page.$$eval(".slot", (slots) => slots.length)).toBe(1);
    });
  });

  describe("iPhone", () => {
    test("端末の段の Changes を押すと一覧と差分を出し、下の帯の操作で前後のファイルに移れる", async () => {
      makeAllKinds();
      await openPage(DEVICES.iphone);
      await page.waitForSelector(".terminals .tab:nth-child(2)");
      expect(await texts(".terminals .tab .name")).toEqual(["claude", "Changes"]);
      await tap(".terminals .tab:nth-child(2)");
      await page.waitForSelector('.changes-diff .git-diff .line[data-kind="added"]');

      // 狭い画面には見出しがないので、サマリー帯に件数と増減が出る。
      expect(await textOf(".changes-summary .changes-count")).toBe("6 files");
      expect(await texts(".changes-summary .changes-totals span")).toEqual(["+6", "−4"]);
      expect((await rectOf(".changes-list .git-file")).height).toBe(36);

      // 下の帯に操作が出る。
      expect(await page.$$eval(".changes-keys button", (buttons) => buttons.map((button) => button.getAttribute("aria-label")))).toEqual([
        "Previous file",
        "Next file",
        "Reload",
      ]);
      expect(await textOf(".changes-keys .num")).toBe("1 / 6");
      await shoot("iphone-changes");

      await tap('.changes-keys [aria-label="Next file"]');
      await page.waitForFunction('document.querySelector(".changes-diff .git-bar .path")?.textContent === "docs/old.md"');
      expect(await textOf(".changes-keys .num")).toBe("2 / 6");
      await tap('.changes-keys [aria-label="Previous file"]');
      await page.waitForFunction('document.querySelector(".changes-diff .git-bar .path")?.textContent === "README.md"');
      expect(await page.evaluate("visualViewport.scale")).toBe(1);
    });
  });

  test("iPad では見出しに件数と増減が出て、タップすると下の帯も changes の操作に替わる", async () => {
    makeAllKinds();
    await openPage(DEVICES.ipad);
    await page.waitForSelector('.changes-diff .git-diff .line[data-kind="added"]');
    expect(await textOf(".viewer .head .changes-count")).toBe("6 files");
    await tap(".changes-list .git-file:nth-child(2)");
    await page.waitForFunction('document.querySelector(".changes-diff .git-bar .path")?.textContent === "docs/old.md"');
    expect(await textOf(".changes-keys .num")).toBe("2 / 6");
    await shoot("ipad-changes");
    await until(() => true);
  });
});
