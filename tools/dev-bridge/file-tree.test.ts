// files のビューアー（space のフォルダの木）を、headless の Chrome で開いて確かめる。
// 偽の core は、machine.exec を、一時のフォルダの中でだけ、本物の sh と open で動かす。
// 画面を撮るときは、STAGE_H_SHOTS に置き場所のフォルダを渡す。
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import puppeteer, { type Browser, type BrowserContext, type Page, type Viewport } from "puppeteer-core";
import { build } from "vite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { capped, MAX_FOLDER_ENTRIES, type Terminal } from "../../src/protocol/index.ts";
import { type Attach, type FakeExec, FakeFiles, FakeLayout, FakeSocket, terminal } from "../../src/web/test/fake-hub.ts";
import { type Bridge, builtPage, startBridge } from "./bridge.ts";
import { CHROME, DEVICES, FAKE_KEYBOARD } from "./chrome.ts";
import type { Connect } from "./machines.ts";
import { makePdf, makePng } from "./sample-files.ts";
import { GIT_ENV, git } from "./sample-repo.ts";

const ROOT = join(import.meta.dirname, "../..");
/** ほかのテストが使う dist とは分ける。 */
const BUILT = "dist/file-tree-test";
const SHOTS = process.env.STAGE_H_SHOTS;

const DISK = realpathSync(mkdtempSync(join(tmpdir(), "herdr-files-")));
const WORK = join(DISK, "work");
const onWork = (...names: string[]) => join(WORK, ...names);
/** git の印を見るための、別のリポジトリ。木の根は、そのリポジトリの中の `src`。 */
const REPO = join(DISK, "repo");
const TREE = join(REPO, "src");

/** 左に端末、右に files。ほかに、files だけのタブと、端末だけのタブ。 */
const filesBlock = (id: string, rest: object = {}) => ({ id, type: "block", content: { mod: "files" }, ...rest });
const block = (address: string, rest: object = {}) => ({ id: `p-${address}`, type: "block", content: { terminal: address }, ...rest });
const LAYOUT = {
  spaces: [
    {
      id: "demo",
      name: "demo",
      folder: WORK,
      tabs: [
        { id: "work", name: "work", root: { type: "row", children: [block("t1", { size: { weight: 0.4 } }), filesBlock("f", { size: { weight: 0.6 } })] } },
        { id: "tree", root: filesBlock("whole") },
        { id: "logs", name: "logs", root: block("t2") },
      ],
    },
    {
      id: "repo",
      name: "repo",
      folder: REPO,
      // 端末が `src` にいるので、木の根はリポジトリのいちばん上ではなく、その中の `src`。
      tabs: [
        {
          id: "files",
          name: "files",
          root: { type: "row", children: [block("t3", { size: { weight: 0.3 } }), filesBlock("r", { size: { weight: 0.7 } })] },
        },
      ],
    },
  ],
};

const execs: { readonly argv: readonly string[]; readonly on?: string }[] = [];
/** 出力を上限で切る包み。中の argv を見るときは、これを外す。 */
const WRAPPER = capped([]);
const inside = (argv: readonly string[]): readonly string[] => (WRAPPER.every((word, at) => argv[at] === word) ? argv.slice(WRAPPER.length) : argv);
/** `open` と `open -R` に渡されたパス。 */
const opened = () => execs.map(({ argv }) => inside(argv)).filter((argv) => argv[0] === "open");

const okResult = (stdout: string) => ({
  result: { code: 0, signal: null, stdout: Buffer.from(stdout).toString("base64"), stderr: "", truncated: false, timed_out: false, ms: 1 },
});

/** 一時のフォルダの中だけ、決まった形の sh と open を本物で動かす。 */
const exec: FakeExec = async (params) => {
  execs.push(params);
  const [program = "", ...args] = inside(params.argv);
  if (program === "uname" && args[0] === "-s") return okResult("Darwin\n");
  if (program === "open") {
    const target = args.at(-1) ?? "";
    if (target === DISK || target.startsWith(`${DISK}/`)) return okResult("");
    return { error: { code: -32602, message: "動かさない", data: { kind: "invalid_params", hint: "" } } };
  }
  // sh の決まった形（一覧・大きさ・かたまり）はパスを 4 つめの引数で、git は `-C` の次で受け取る。
  const target = program === "git" ? (args[args.indexOf("-C") + 1] ?? "") : program === "sh" ? (args[3] ?? "") : "";
  if (!(program === "sh" || program === "git") || !(target === DISK || target.startsWith(`${DISK}/`))) {
    return { error: { code: -32602, message: "動かさない", data: { kind: "invalid_params", hint: "" } } };
  }
  // 包みも本物の sh で動かして、切り方と終了コードの受け渡しごと確かめる。
  const [outer = "", ...outerArgs] = params.argv;
  const ran = spawnSync(outer, outerArgs, { env: GIT_ENV, maxBuffer: 16 * 1024 * 1024 });
  return {
    result: {
      code: ran.status,
      signal: null,
      stdout: ran.stdout.toString("base64"),
      stderr: ran.stderr.toString("base64"),
      truncated: false,
      timed_out: false,
      ms: 1,
    },
  };
};

const core = { silent: false, refuseHello: null, terminals: [] as Terminal[], files: new FakeFiles(), layout: new FakeLayout(), exec };
const sockets: FakeSocket[] = [];

const box: Connect = (receive, closed) => {
  const socket = new FakeSocket("ws://core/ws/box", core);
  sockets.push(socket);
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
        socket.event("size", attach.terminal, { cols: attach.cols, rows: attach.rows });
        attach.accept();
        socket.data(attach.channel, `${attach.terminal}$ `);
      }
    },
    end() {},
  };
};

const until = <T>(read: () => T, timeout = 10_000) => vi.waitUntil(read, { timeout });

/** 名前に空白・改行・日本語・`-` 始まりのあるファイル。 */
const ODD_NAMES = ["-dash.txt", "改行\nの名前.txt", "空白 の 名前.md"];

function makeDisk(): void {
  mkdirSync(onWork(".git", "objects"), { recursive: true });
  mkdirSync(onWork("src", "ui"), { recursive: true });
  mkdirSync(onWork("docs"), { recursive: true });
  mkdirSync(onWork("many"), { recursive: true });
  mkdirSync(onWork("locked"), { recursive: true });
  writeFileSync(onWork(".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(onWork(".hidden.txt"), "hidden\n");
  writeFileSync(onWork("README.md"), "# Files\n\nThe tree opens this in the browser.\n");
  writeFileSync(onWork("main.rs"), 'fn main() { println!("hi"); }\n');
  writeFileSync(onWork("paper.pdf"), makePdf([{ lines: ["Tree PDF Page 1"] }]));
  writeFileSync(
    onWork("shot.png"),
    makePng(240, 140, (x, y) => [Math.round((x * 255) / 240), Math.round((y * 255) / 140), 190, 255]),
  );
  for (const name of ODD_NAMES) writeFileSync(onWork(name), `${name}\n`);
  writeFileSync(onWork("src", "app.ts"), "export const version = 1;\n");
  writeFileSync(onWork("src", "ui", "App.tsx"), "export const App = () => null;\n");
  writeFileSync(onWork("docs", "usage.md"), "# Usage\n");
  writeFileSync(onWork("locked", "secret.txt"), "secret\n");
  for (let i = 0; i < MAX_FOLDER_ENTRIES + 20; i++) writeFileSync(onWork("many", `f${String(i).padStart(4, "0")}.txt`), "x");
  symlinkSync(onWork("src"), onWork("to-src"));
  symlinkSync(onWork("nothing"), onWork("dangling"));
  chmodSync(onWork("locked"), 0o000);
}

/** 変えた・足した・消した・名前を変えた・git に入れていない、の 5 つがある、別のリポジトリ。 */
function makeRepo(): void {
  const at = (...names: string[]) => join(TREE, ...names);
  mkdirSync(at("deep"), { recursive: true });
  git(DISK, "init", "-q", "-b", "main", REPO);
  writeFileSync(join(REPO, "ROOT.md"), "outside the tree\n");
  writeFileSync(at("kept.ts"), "export const one = 1;\n");
  writeFileSync(at("gone.ts"), "export const two = 2;\n");
  writeFileSync(at("renamed.ts"), "export const three = 3;\n");
  writeFileSync(at("deep", "inner.ts"), "export const four = 4;\n");
  git(REPO, "add", ".");
  git(REPO, "commit", "-q", "-m", "first");
  writeFileSync(at("kept.ts"), "export const one = 11;\n");
  rmSync(at("gone.ts"));
  git(REPO, "mv", "src/renamed.ts", "src/moved.ts");
  writeFileSync(at("added.ts"), "export const five = 5;\n");
  git(REPO, "add", "src/added.ts");
  writeFileSync(at("fresh.ts"), "export const six = 6;\n");
  writeFileSync(join(REPO, "ROOT.md"), "outside the tree, changed\n");
}

describe.skipIf(!existsSync(CHROME))("files", { timeout: 60_000 }, () => {
  let bridge: Bridge;
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let problems: string[];

  beforeAll(async () => {
    await build({ configFile: join(ROOT, "vite.config.ts"), root: join(ROOT, "src/web"), build: { outDir: join(ROOT, BUILT) }, logLevel: "warn" });
    bridge = await startBridge(0, { box }, () => builtPage(BUILT));
    browser = await puppeteer.launch({ executablePath: CHROME, headless: true });
    makeDisk();
    makeRepo();
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
    await bridge?.close();
    chmodSync(onWork("locked"), 0o700);
    rmSync(DISK, { recursive: true, force: true });
    rmSync(join(ROOT, BUILT), { recursive: true, force: true });
  });

  beforeEach(() => {
    core.terminals = [
      terminal("t1", { title: "claude", cwd: WORK }),
      terminal("t2", { title: "server" }),
      terminal("t3", { title: "zsh", cwd: TREE }),
    ];
    core.layout.write(LAYOUT);
    execs.length = 0;
    sockets.length = 0;
    problems = [];
  });

  afterEach(async () => {
    await context?.close();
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
  /** 改行を含む名前も、そのまま読む（`innerText` は改行を空白にする）。 */
  const rawTextOf = (selector: string) => page.$eval(selector, (node) => node.textContent ?? "");
  const texts = (selector: string) => page.$$eval(selector, (nodes) => nodes.map((node) => (node as unknown as { innerText: string }).innerText));
  /** 木の行の、名前と深さと、フォルダなら開いているか（ファイルは "file"）。 */
  const rows = (): Promise<{ name: string; depth: number; state: string }[]> =>
    page.$$eval(".file-row", (nodes) =>
      nodes.map((node) => ({
        name: node.querySelector(".file-name")?.textContent ?? "",
        depth: Number(node.getAttribute("aria-level")) - 1,
        state: node.getAttribute("aria-expanded") ?? "file",
      })),
    );
  const names = async () => (await rows()).map(({ name }) => name);
  const rectOf = (selector: string) =>
    page.$eval(selector, (node) => node.getBoundingClientRect().toJSON() as Record<"x" | "y" | "width" | "height", number>);
  const tap = async (selector: string) => {
    const { x, y, width, height } = await rectOf(selector);
    await page.touchscreen.tap(x + width / 2, y + height / 2);
  };
  /** 名前で行を押す。 */
  const pressRow = async (name: string) => {
    const at = (await names()).indexOf(name);
    expect(at).toBeGreaterThanOrEqual(0);
    await page.locator(`.file-row:nth-child(${at + 1})`).click();
  };
  const shoot = async (name: string) => {
    if (SHOTS) {
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: join(SHOTS, `${name}.png`) as `${string}.png` });
    }
  };

  describe("PC", () => {
    test("根の木は、フォルダが先で名前の順。隠しファイルも出し、.git は出さない。変わった名前もそのまま", async () => {
      await openPage(DEVICES.desktop);
      await page.waitForSelector(".file-row");
      expect(await textOf(".viewer .head .name")).toBe("Files");
      expect(await textOf(".viewer .head small")).toBe(WORK);

      const shown = await rows();
      // どれも根の深さで、フォルダ（開け閉めできるもの）が先。
      expect(shown.map(({ depth }) => depth)).toEqual(shown.map(() => 0));
      const folders = shown.filter(({ state }) => state !== "file");
      expect(folders).toEqual(shown.slice(0, folders.length));
      // フォルダは名前の順。`to-src` はフォルダを指すリンクなので、フォルダとして出る。
      expect(folders.map(({ name }) => name)).toEqual(["docs", "locked", "many", "src", "to-src"]);
      // ファイルも名前の順。先がないリンク（dangling）はファイル、`.git` は出さない。
      const files = shown.slice(folders.length).map(({ name }) => name);
      expect(files.toSorted()).toEqual(
        [".hidden.txt", "-dash.txt", "dangling", "main.rs", "paper.pdf", "README.md", "shot.png", ...ODD_NAMES.slice(1)].toSorted(),
      );
      // 記号で始まる名前の並びは ICU の版で変わるので、はっきり決まるところだけを見る。
      expect(files.filter((name) => /^[a-zA-Z]/.test(name))).toEqual(["dangling", "main.rs", "paper.pdf", "README.md", "shot.png"]);
      expect(files.slice(-2)).toEqual(["改行\nの名前.txt", "空白 の 名前.md"]);
      expect(shown.map(({ name }) => name)).not.toContain(".git");
      await shoot("pc-tree");
    });

    test("フォルダを押すと中が 1 つ深く出て、もう一度押すと閉じる。読めないフォルダはわけを出す", async () => {
      await openPage(DEVICES.desktop);
      await page.waitForSelector(".file-row");

      await pressRow("src");
      await until(async () => (await names()).includes("app.ts"));
      await pressRow("ui");
      await until(async () => (await names()).includes("App.tsx"));
      expect((await rows()).filter(({ depth }) => depth > 0)).toEqual([
        { name: "ui", depth: 1, state: "true" },
        { name: "App.tsx", depth: 2, state: "file" },
        { name: "app.ts", depth: 1, state: "file" },
      ]);
      await shoot("pc-tree-open");

      // 親を閉じると、中も子の中も畳む。
      await pressRow("src");
      await until(async () => !(await names()).includes("app.ts"));
      expect(await names()).not.toContain("App.tsx");

      // 読めないフォルダは、その行にわけが付き、ほかの行は残る。
      await pressRow("locked");
      await page.waitForSelector(".file-row .note.err");
      expect(await textOf(".file-row .note.err")).toBe("no permission");
      expect((await names()).length).toBeGreaterThan(10);
      await shoot("pc-tree-denied");
    });

    test("多すぎるフォルダは、件数の上限を知らせる", async () => {
      await openPage(DEVICES.desktop);
      await page.waitForSelector(".file-row");
      await pressRow("many");
      await page.waitForSelector(".file-tree .git-note");
      expect(await textOf(".file-tree .git-note")).toBe(`Showing the first ${MAX_FOLDER_ENTRIES} entries per folder and 5,000 in all`);
      expect((await names()).filter((name) => name.startsWith("f0") || name.startsWith("f1")).length).toBeGreaterThan(100);
    });

    test("画像・Markdown・PDF は View、ほかは Open と Reveal。アプリの文書は書き換えない", async () => {
      await openPage(DEVICES.desktop);
      await page.waitForSelector(".file-row");

      // 画像 → View here で重ねビューアーに描かれ、Esc で閉じる。
      await pressRow("shot.png");
      await page.waitForSelector(".dialog.open-choice .choice-option:nth-child(3)");
      expect(await texts(".dialog.open-choice .choice-label")).toEqual(["View here", "Open with the default app", "Reveal in Finder"]);
      expect(await textOf(".dialog.open-choice h2")).toBe("shot.png");
      expect(await textOf(".dialog.open-choice .choice-path")).toBe(onWork("shot.png"));
      await shoot("pc-choice-image");
      await page.locator(".dialog.open-choice .choice-option:nth-child(1)").click();
      await page.waitForFunction(() => {
        const img = document.querySelector(".viewer-dialog .picture img") as HTMLImageElement | null;
        return Boolean(img && img.complete && img.naturalWidth === 240);
      });
      await shoot("pc-viewer-image");
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => document.querySelector(".viewer-dialog") === null);

      // Markdown → View here で本文が描かれる。
      await pressRow("README.md");
      await page.waitForSelector(".dialog.open-choice");
      expect((await texts(".dialog.open-choice .choice-label"))[0]).toBe("View here");
      expect(await textOf(".dialog.open-choice .choice-hint")).toBe("Markdown Preview");
      await page.locator(".dialog.open-choice .choice-option:nth-child(1)").click();
      await page.waitForFunction('Boolean(document.querySelector(".viewer-dialog .markdown-host")?.shadowRoot?.querySelector("article.md h1"))');
      await shoot("pc-viewer-markdown");
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => document.querySelector(".viewer-dialog") === null);

      // PDF → View here で 1 ページめが描かれる。
      await pressRow("paper.pdf");
      await page.waitForSelector(".dialog.open-choice");
      expect(await textOf(".dialog.open-choice .choice-hint")).toBe("PDF View");
      await page.locator(".dialog.open-choice .choice-option:nth-child(1)").click();
      await page.waitForSelector('.viewer-dialog .page[data-page="1"] canvas');
      await shoot("pc-viewer-pdf");
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => document.querySelector(".viewer-dialog") === null);

      // ほかの種類は View なし。Open を押すと、マシンの open が動く。
      await pressRow("main.rs");
      await page.waitForSelector(".dialog.open-choice .choice-option");
      expect(await texts(".dialog.open-choice .choice-label")).toEqual(["Open with the default app", "Reveal in Finder"]);
      await shoot("pc-choice-other");
      await page.locator(".dialog.open-choice .choice-option:nth-child(1)").click();
      await page.waitForFunction(() => document.querySelector(".dialog.open-choice") === null);
      expect(opened()).toEqual([["open", onWork("main.rs")]]);

      // Reveal も、同じパスで -R 付き。
      await pressRow("main.rs");
      await page.waitForSelector(".dialog.open-choice .choice-option:nth-child(2)");
      await page.locator(".dialog.open-choice .choice-option:nth-child(2)").click();
      await page.waitForFunction(() => document.querySelector(".dialog.open-choice") === null);
      expect(opened().at(-1)).toEqual(["open", "-R", onWork("main.rs")]);

      // 名前に空白・改行・日本語・- があっても、そのままのパスで開く。
      for (const name of ODD_NAMES) {
        await pressRow(name);
        await page.waitForSelector(".dialog.open-choice h2");
        expect(await rawTextOf(".dialog.open-choice .choice-path")).toBe(onWork(name));
        await page.keyboard.press("Escape");
        await page.waitForFunction(() => document.querySelector(".dialog.open-choice") === null);
      }

      // どこでも、アプリの並びの文書は書き換えていない。
      expect(sockets.every((socket) => !socket.calls.includes("doc.set"))).toBe(true);
    });

    test("キーボードで木をたどり、Enter で開く", async () => {
      await openPage(DEVICES.desktop);
      await page.waitForSelector(".file-row");
      await page.locator(".viewer .head .name").click();

      await page.keyboard.press("ArrowDown");
      await page.waitForSelector('.file-row[aria-selected="true"]');
      expect(await textOf('.file-row[aria-selected="true"] .file-name')).toBe("docs");
      // → で開き、もう一度 → で最初の子へ。
      await page.keyboard.press("ArrowRight");
      await until(async () => (await names()).includes("usage.md"));
      await page.keyboard.press("ArrowRight");
      await page.waitForFunction('document.querySelector(\'.file-row[aria-selected="true"] .file-name\')?.textContent === "usage.md"');
      // Enter で小窓が出る。
      await page.keyboard.press("Enter");
      await page.waitForSelector(".dialog.open-choice h2");
      expect(await textOf(".dialog.open-choice h2")).toBe("usage.md");
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => document.querySelector(".dialog.open-choice") === null);
      // ← で親へ戻り、もう一度 ← で畳む。
      await page.keyboard.press("ArrowLeft");
      await page.waitForFunction('document.querySelector(\'.file-row[aria-selected="true"] .file-name\')?.textContent === "docs"');
      await page.keyboard.press("ArrowLeft");
      await until(async () => !(await names()).includes("usage.md"));
      // 端末にはキーが漏れていない。
      expect(sockets.every((socket) => socket.attaches.every((attach) => socket.typed(attach.channel) === ""))).toBe(true);
    });

    test("git の変更の印が、アプリと同じ 1 文字でファイルの行に付く。フォルダには付かない", async () => {
      await openPage(DEVICES.desktop);
      await page.locator('[data-space="repo"]').click();
      await page.waitForSelector(".file-row .file-mark");
      // 木の根は repo/src なので、リポジトリのいちばん上にある ROOT.md は出ない。
      expect(await names()).toEqual(["deep", "added.ts", "fresh.ts", "kept.ts", "moved.ts"]);
      expect(
        await page.$$eval(".file-row", (nodes) =>
          nodes.map((node) => [node.querySelector(".file-name")?.textContent ?? "", node.querySelector(".file-mark")?.textContent ?? ""]),
        ),
      ).toEqual([
        ["deep", ""],
        ["added.ts", "A"],
        ["fresh.ts", "A"],
        ["kept.ts", "M"],
        ["moved.ts", "A"],
      ]);
      // 消したファイルは木に出ないが、印の色は changes と同じ 3 色にそろえる。
      expect(await page.$$eval(".file-row .file-mark", (nodes) => nodes.map((node) => getComputedStyle(node).color))).toEqual([
        "rgb(35, 209, 139)",
        "rgb(35, 209, 139)",
        "rgb(229, 229, 16)",
        "rgb(35, 209, 139)",
      ]);
      await shoot("pc-tree-marks");

      // 読み直すと、作業ツリーの変化に付いていく。
      writeFileSync(join(TREE, "kept.ts"), "export const one = 1;\n");
      await page.locator('.viewer [aria-label="Reload"]').click();
      await page.waitForFunction('document.querySelectorAll(".file-row .file-mark").length === 3');
      expect(await page.$$eval(".file-row .file-mark", (nodes) => nodes.map((node) => node.textContent))).toEqual(["A", "A", "A"]);
      writeFileSync(join(TREE, "kept.ts"), "export const one = 11;\n");
    });

    test("リポジトリでないフォルダでは、印なしで木を出す", async () => {
      await openPage(DEVICES.desktop);
      await page.waitForSelector(".file-row");
      expect(await page.$$eval(".file-row .file-mark", (nodes) => nodes.length)).toBe(0);
      expect((await names()).length).toBeGreaterThan(10);
    });

    test("files だけのタブは、タブ名が Files になり全体に出す", async () => {
      await openPage(DEVICES.desktop);
      await page.locator(".top .tab:nth-child(2)").click();
      await page.waitForSelector(".file-row");
      expect(await texts(".top .tabs .tab .name")).toEqual(["work", "Files", "logs"]);
      expect(await page.$$eval(".slot", (slots) => slots.length)).toBe(1);
    });
  });

  describe("iPhone", () => {
    test("端末の段の Files を押すと木が出て、下の帯の操作で行を選び、Open で小窓が出る", async () => {
      await openPage(DEVICES.iphone);
      await page.waitForSelector(".terminals .tab:nth-child(2)");
      expect(await texts(".terminals .tab .name")).toEqual(["claude", "Files"]);
      await tap(".terminals .tab:nth-child(2)");
      await page.waitForSelector(".file-row");

      // 見出しがないので、どのフォルダかは木の上に出す。
      expect(await textOf(".file-tree-path")).toBe(WORK);
      expect((await rectOf(".file-row")).height).toBe(36);
      expect(await page.$$eval(".file-tree-keys button", (buttons) => buttons.map((button) => button.getAttribute("aria-label") ?? button.textContent))).toEqual([
        "Previous row",
        "Next row",
        "Open",
        "Reload",
      ]);
      await shoot("iphone-tree");

      await tap('.file-tree-keys [aria-label="Next row"]');
      await page.waitForFunction('document.querySelector(\'.file-row[aria-selected="true"] .file-name\')?.textContent === "docs"');
      // 下の帯で、フォルダを開いて閉じられる。
      await page.waitForFunction('document.querySelector(".file-tree-keys .open")?.textContent === "Open"');
      await tap(".file-tree-keys .open");
      await page.waitForFunction('document.querySelector(".file-tree-keys .open")?.textContent === "Close"');
      await tap(".file-tree-keys .open");
      await page.waitForFunction('document.querySelector(".file-tree-keys .open")?.textContent === "Open"');

      // ファイルの行まで下げて Open を押すと、下から出るシートで小窓が出る。
      const target = (await names()).indexOf("shot.png");
      for (let i = 1; i <= target; i++) await tap('.file-tree-keys [aria-label="Next row"]');
      await page.waitForFunction('document.querySelector(\'.file-row[aria-selected="true"] .file-name\')?.textContent === "shot.png"');
      await tap(".file-tree-keys .open");
      await page.waitForSelector(".dialog.open-choice.sheet");
      await shoot("iphone-choice");
      await page.locator(".dialog.open-choice .choice-option:nth-child(1)").click();
      await page.waitForFunction(() => {
        const img = document.querySelector(".viewer-dialog .picture img") as HTMLImageElement | null;
        return Boolean(img && img.complete && img.naturalWidth === 240);
      });
      await shoot("iphone-viewer-image");
      expect(await page.evaluate("visualViewport.scale")).toBe(1);
    });
  });

  test("iPad では見出しが出て、押すと下の帯も files の操作に替わる", async () => {
    await openPage(DEVICES.ipad);
    await page.waitForSelector(".file-row");
    expect(await textOf(".viewer .head .name")).toBe("Files");
    // 端末と files の 2 つだけが並ぶ。
    expect(await page.$$eval(".slot", (slots) => slots.length)).toBe(2);
    expect(await page.$$eval(".file-tree", (trees) => trees.length)).toBe(1);
    await tap(".file-row:nth-child(1)");
    await page.waitForFunction('document.querySelector(\'.file-row[aria-selected="true"] .file-name\')?.textContent === "docs"');
    await page.waitForSelector(".file-tree-keys");
    await shoot("ipad-tree");
    await until(() => true);
  });
});
