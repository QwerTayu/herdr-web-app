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
import { CHROME, DEVICES, FAKE_KEYBOARD, REPORT_VIOLATIONS } from "./chrome.ts";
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

/**
 * 書いた人の CSS と、落とすもの（スクリプト・on 属性・移動・外の読み込み・リンク）を入れた HTML。
 * スクリプトが動けば、画面のタイトルを書き換える。リンクは、SVG の xlink:href と、iframe の中で
 * shadow root になる template の中にも置く。
 */
const REPORT_HTML = [
  "<!doctype html><html><head>",
  '<meta http-equiv="refresh" content="0;url=https://example.com/">',
  '<link rel="stylesheet" href="style.css">',
  "<style>h1 { color: rgb(11, 61, 145); }</style>",
  "<script>parent.document.title = 'pwned';</script>",
  "</head><body>",
  "<h1>Build report</h1>",
  '<p id="lead">All 42 checks passed.</p>',
  '<img src="chart.png" onerror="parent.document.title = \'pwned\'">',
  '<a href="https://example.com/next">Next</a>',
  '<svg width="60" height="20"><a xlink:href="https://example.com/svg"><text y="15">Chart</text></a></svg>',
  '<div><template shadowrootmode="open"><a href="https://example.com/shadow">Shadow</a></template></div>',
  "</body></html>",
].join("\n");

/** 名前に空白・改行・日本語・`-` 始まりのあるファイル。 */
const ODD_NAMES = ["-dash.txt", "改行\nの名前.txt", "空白 の 名前.txt"];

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
  writeFileSync(onWork("report.html"), REPORT_HTML);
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
    await page.exposeFunction("reportViolation", (what: string) => {
      // HTML のビューアーが、渡す前に DOMParser で読んで on* 属性を落とすときに、Chrome 158 が出すもの（159 は出さない）。
      // 読むだけでハンドラーは動かず、on* 属性も落とす。画面の文書で出たこの種類だけは出てよい。iframe の中で出たものは落とす。
      if (what.startsWith("script-src-attr inline (in page,")) return;
      problems.push(`CSP: ${what}`);
    });
    await page.evaluateOnNewDocument(
      REPORT_VIOLATIONS,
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
  /**
   * 上の段のボタンでシートを開き、下から出てくる動きが終わるのを待つ。動いている間に中のボタンの場所を測って押すと、
   * 指を離すのが遅れたとき（負荷のある実行）には、ボタンが上に動いたあとで、下の別のものに当たる。
   */
  const openSheet = async () => {
    await tap(".bar .sheet-button");
    await page.waitForSelector(".panel-sheet");
    await page.$eval(".panel-sheet", (sheet) => Promise.all(sheet.getAnimations().map((animation) => animation.finished)));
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
        [".hidden.txt", "-dash.txt", "dangling", "main.rs", "paper.pdf", "README.md", "report.html", "shot.png", ...ODD_NAMES.slice(1)].toSorted(),
      );
      // 記号で始まる名前の並びは ICU の版で変わるので、はっきり決まるところだけを見る。
      expect(files.filter((name) => /^[a-zA-Z]/.test(name))).toEqual(["dangling", "main.rs", "paper.pdf", "README.md", "report.html", "shot.png"]);
      expect(files.slice(-2)).toEqual(["改行\nの名前.txt", "空白 の 名前.txt"]);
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

    test("ファイルを押すと、同じ場所に読み取りだけのプレビューが出る。アプリの文書は書き換えない", async () => {
      await openPage(DEVICES.desktop);
      await page.waitForSelector(".file-row");

      // テキストは中身が出て、色も付く。見出しはファイルの名前とパスに替わる。
      await pressRow("main.rs");
      await page.waitForSelector(".file-preview .file-code");
      await page.waitForFunction('document.querySelectorAll(".file-code span").length > 0');
      expect(await rawTextOf(".file-preview .file-code")).toBe('fn main() { println!("hi"); }\n');
      expect(await textOf(".viewer .head .name")).toBe("main.rs");
      expect(await textOf(".viewer .head small")).toBe("main.rs");
      await shoot("pc-preview-text");

      // ← で木に戻る。
      await page.locator('.viewer [aria-label="Back to the tree"]').click();
      await page.waitForSelector(".file-row");
      expect(await textOf(".viewer .head .name")).toBe("Files");

      // 名前に空白・改行・日本語・- があっても、そのままのパスで読める。
      for (const name of ODD_NAMES) {
        await pressRow(name);
        await page.waitForSelector(".file-preview .file-code");
        expect(await rawTextOf(".file-preview .file-code")).toBe(`${name}\n`);
        await page.locator('.viewer [aria-label="Back to the tree"]').click();
        await page.waitForSelector(".file-row");
      }

      // 開き方の小窓は出さず、アプリの並びの文書も書き換えていない。
      expect(await page.$(".dialog.open-choice")).toBeNull();
      expect(sockets.every((socket) => !socket.calls.includes("doc.set"))).toBe(true);
    });

    test("画像・PDF・Markdown は、その種類のビューアーで開き、← で木に戻る", async () => {
      await openPage(DEVICES.desktop);
      await page.waitForSelector(".file-row");

      // 画像は、image-view と同じ中身。前後の画像に移る操作も効く。
      await pressRow("shot.png");
      await page.waitForFunction(() => {
        const img = document.querySelector(".viewer .picture img") as HTMLImageElement | null;
        return Boolean(img && img.complete && img.naturalWidth === 240);
      });
      expect(await textOf(".viewer .head .name")).toBe("shot.png");
      expect(await texts(".viewer .head .tools button")).toContain("Fit");
      await shoot("pc-open-image");
      await page.locator('.viewer .head [aria-label="Back to the tree"]').click();
      await page.waitForSelector(".file-row");
      expect(await textOf(".viewer .head .name")).toBe("Files");

      // PDF は、pdf-view と同じ中身。
      await pressRow("paper.pdf");
      await page.waitForSelector('.viewer .page[data-page="1"] canvas');
      expect(await textOf(".viewer .head .name")).toBe("paper.pdf");
      await shoot("pc-open-pdf");
      await page.keyboard.press("Escape");
      await page.waitForSelector(".file-row");

      // Markdown は、md-preview と同じ中身（Shadow DOM の中に本文）。
      await pressRow("README.md");
      await page.waitForFunction('Boolean(document.querySelector(".viewer .markdown-host")?.shadowRoot?.querySelector("article.md h1"))');
      expect(await textOf(".viewer .head .name")).toBe("README.md");
      await shoot("pc-open-markdown");
      await page.keyboard.press("Escape");
      await page.waitForSelector(".file-row");

      // 開き方の小窓は出さず、アプリの並びの文書も書き換えていない。
      expect(await page.$(".dialog.open-choice")).toBeNull();
      expect(sockets.every((socket) => !socket.calls.includes("doc.set"))).toBe(true);
    });

    test("HTML は sandbox の iframe に描き、書いた人の CSS は効かせ、スクリプト・移動・外の読み込み・リンクは落とす。Source で文字に替える", async () => {
      await openPage(DEVICES.desktop);
      await page.waitForSelector(".file-row");
      const title = await page.title();

      await pressRow("report.html");
      await page.waitForSelector(".viewer iframe.html-frame");
      expect(await textOf(".viewer .head .name")).toBe("report.html");
      expect(await texts('.viewer .head [aria-label="Show as"] button')).toEqual(["Preview", "Source"]);
      expect(await page.$eval('.viewer .head [aria-label="Show as"] [aria-pressed="true"]', (node) => node.textContent)).toBe("Preview");
      // 埋めた画像（data:）も描かない。srcdoc の iframe は画面の CSP も受け継ぎ、画面の CSP は data: の画像を止める。
      expect(await textOf(".html-preview .git-note")).toBe("Scripts, images and linked files (CSS, fonts) aren't loaded. Links can't be followed.");

      // iframe は sandbox（allow-scripts も allow-same-origin もなし）で、画面から中の文書には届かない。
      const frame = await page.$eval(".viewer iframe.html-frame", (node) => {
        const iframe = node as HTMLIFrameElement;
        return { sandbox: iframe.getAttribute("sandbox"), srcdoc: iframe.srcdoc, reachable: iframe.contentDocument !== null };
      });
      expect(frame.sandbox).toBe("");
      expect(frame.reachable).toBe(false);
      // 中に CSP を置き、スクリプト・移動・外の CSS・on 属性・リンクの行き先は、渡す前に落とす。
      const csp = /http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(frame.srcdoc)?.[1];
      expect(csp).toContain("default-src 'none'");
      // 画面の CSP が止めるものを、中の CSP で許すように見せない。
      expect(csp).not.toContain("data:");
      expect(frame.srcdoc).not.toMatch(/<script|refresh|<link|onerror|href=/i);
      expect(frame.srcdoc).toContain('title="https://example.com/next"');
      expect(frame.srcdoc).toContain('title="https://example.com/svg"');
      // template は中身ごと落とす。DOMParser は shadow root を作らず、中身は querySelectorAll に見えないまま残る。
      expect(frame.srcdoc).not.toMatch(/<template|example\.com\/shadow/);

      // 書いた人の CSS は効き、本文が描ける。
      const inside = page.frames().find((each) => each.parentFrame() === page.mainFrame() && each !== page.mainFrame());
      if (!inside) throw new Error("iframe の中の文書がない");
      await inside.waitForSelector("h1");
      expect(await inside.$eval("h1", (node) => getComputedStyle(node).color)).toBe("rgb(11, 61, 145)");
      expect(await inside.$eval("#lead", (node) => node.textContent)).toBe("All 42 checks passed.");
      await shoot("pc-open-html");

      // Source にすると、色付きの文字で中身を出す。
      await page.locator('.viewer .head [aria-label="Show as"] button:nth-of-type(2)').click();
      await page.waitForSelector(".viewer .file-preview .file-code");
      await page.waitForFunction('document.querySelectorAll(".viewer .file-code span").length > 0');
      expect(await rawTextOf(".viewer .file-preview .file-code")).toBe(`${REPORT_HTML}\n`);
      expect(await page.$(".viewer iframe.html-frame")).toBeNull();
      await shoot("pc-open-html-source");

      // 画面のタイトルは書き換わっておらず、iframe もどこへも移っていない。
      expect(await page.title()).toBe(title);
      await page.keyboard.press("Escape");
      await page.waitForSelector(".file-row");
      expect(sockets.every((socket) => !socket.calls.includes("doc.set"))).toBe(true);
    });

    test("キーボードで木をたどり、Enter で見る", async () => {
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
      // Enter で開き（usage.md なので md-preview）、Esc で木に戻る。
      await page.keyboard.press("Enter");
      await page.waitForFunction('Boolean(document.querySelector(".viewer .markdown-host")?.shadowRoot)');
      expect(await textOf(".viewer .head .name")).toBe("usage.md");
      await page.keyboard.press("Escape");
      await page.waitForSelector(".file-row");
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

      // ファイルの行まで下げて Open を押すと、同じ場所にプレビューが出る。
      const target = (await names()).indexOf("shot.png");
      for (let i = 1; i <= target; i++) await tap('.file-tree-keys [aria-label="Next row"]');
      await page.waitForFunction('document.querySelector(\'.file-row[aria-selected="true"] .file-name\')?.textContent === "shot.png"');
      await tap(".file-tree-keys .open");
      await page.waitForFunction(() => {
        const img = document.querySelector(".viewer .picture img") as HTMLImageElement | null;
        return Boolean(img && img.complete && img.naturalWidth === 240);
      });
      // 見出しのないせまい画面では、中身の上の帯から木に戻る。下の帯は、画像の操作になる。
      expect(await textOf(".file-open-bar .file-open-name")).toBe("shot.png");
      expect(await texts(".viewer-keys button")).toContain("Fit");
      await shoot("iphone-open-image");
      await tap('.file-open-bar [aria-label="Back to the tree"]');
      await page.waitForSelector(".file-row");

      // 文字のファイルを指で押すと、同じ場所に中身が出る。
      await tap(`.file-row:nth-child(${(await names()).indexOf("main.rs") + 1})`);
      await page.waitForSelector(".file-preview .file-code");
      expect(await textOf(".file-tree-path")).toBe("main.rs");
      await shoot("iphone-preview-text");
      expect(await page.evaluate("visualViewport.scale")).toBe(1);
    });

    test("HTML は描いた見た目で開き、下の帯の Source と Preview で替える", async () => {
      await openPage(DEVICES.iphone);
      await page.waitForSelector(".terminals .tab:nth-child(2)");
      await tap(".terminals .tab:nth-child(2)");
      await page.waitForSelector(".file-row");
      await tap(`.file-row:nth-child(${(await names()).indexOf("report.html") + 1})`);
      await page.waitForSelector(".viewer iframe.html-frame");
      expect(await textOf(".file-open-bar .file-open-name")).toBe("report.html");
      expect(await texts('.viewer-keys [aria-label="Show as"] button')).toEqual(["Preview", "Source"]);
      await shoot("iphone-open-html");

      await tap('.viewer-keys [aria-label="Show as"] button:nth-of-type(2)');
      await page.waitForSelector(".viewer .file-preview .file-code");
      expect(await page.$eval('.viewer-keys [aria-label="Show as"] [aria-pressed="true"]', (node) => node.textContent)).toBe("Source");
      await tap('.viewer-keys [aria-label="Show as"] button:nth-of-type(1)');
      await page.waitForSelector(".viewer iframe.html-frame");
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

  describe("右のパネル（タブの段の右端の Files・Changes・Graph）", () => {
    /** 名前でタブを押す。 */
    const pressTab = (name: string) =>
      page.$$eval(".tabs .tab", (tabs, name) => (tabs.find((tab) => tab.querySelector(".name")?.textContent === name) as HTMLElement | undefined)?.click(), name);
    const pressed = () => page.$$eval(".panel-button", (buttons) => buttons.map((button) => button.getAttribute("aria-pressed")));
    const panelName = () => page.$eval(".side-panel", (node) => node.getAttribute("aria-label")).catch(() => null);
    const slotWidth = async () => (await rectOf(".slots .slot")).width;

    test("押すと端末の右に開き、ほかのボタンで替わり、同じボタンで閉じる。端末はその分だけ狭くなる", async () => {
      await openPage(DEVICES.desktop);
      await pressTab("logs");
      await until(async () => (await page.$$(".slots .slot")).length === 1);
      expect(await texts(".panel-button .name")).toEqual(["Files", "Changes", "Graph"]);
      expect(await pressed()).toEqual(["false", "false", "false"]);
      expect(await page.$(".side-panel")).toBeNull();
      const whole = await slotWidth();

      await page.locator(".panel-button:nth-child(1)").click();
      await page.waitForSelector(".side-panel .file-row");
      expect(await pressed()).toEqual(["true", "false", "false"]);
      expect(await panelName()).toBe("Files");
      // 木の根は space のフォルダ。
      expect(await textOf(".side-panel .head small")).toBe(WORK);
      const narrowed = await slotWidth();
      expect(narrowed).toBeLessThan(whole - 200);
      // 端末は左に残り、パネルと重ならない。
      expect((await rectOf(".slots .slot")).x + narrowed).toBeLessThanOrEqual((await rectOf(".side-panel")).x + 1);
      await shoot("pc-side-panel-files");

      await page.locator(".panel-button:nth-child(2)").click();
      await until(async () => (await panelName()) === "Changes");
      expect(await pressed()).toEqual(["false", "true", "false"]);

      await page.locator(".panel-button:nth-child(2)").click();
      await until(async () => (await page.$(".side-panel")) === null);
      expect(await pressed()).toEqual(["false", "false", "false"]);
      await until(async () => Math.abs((await slotWidth()) - whole) < 1);
    });

    test("開いたものは space ごとに覚え、替えると戻る。見出しの × でも閉じる", async () => {
      await openPage(DEVICES.desktop);
      await page.waitForSelector(".panel-button");
      await page.locator(".panel-button:nth-child(1)").click();
      await until(async () => (await panelName()) === "Files");

      await page.locator('[data-space="repo"]').click();
      await until(async () => (await page.$(".side-panel")) === null);
      expect(await pressed()).toEqual(["false", "false", "false"]);
      await page.locator(".panel-button:nth-child(3)").click();
      await until(async () => (await panelName()) === "Graph");

      await page.locator('[data-space="demo"]').click();
      await until(async () => (await panelName()) === "Files");
      await page.locator('[data-space="repo"]').click();
      await until(async () => (await panelName()) === "Graph");

      await page.locator(".side-panel .pane-close").click();
      await until(async () => (await page.$(".side-panel")) === null);
      await page.locator('[data-space="demo"]').click();
      await until(async () => (await panelName()) === "Files");
    });

    test("境界線をドラッグして幅を変え、開き直しても同じ幅で開く", async () => {
      await openPage(DEVICES.desktop);
      await page.waitForSelector(".panel-button");
      await page.locator(".panel-button:nth-child(1)").click();
      await page.waitForSelector(".side-panel .file-row");
      const before = await rectOf(".side-panel");
      const line = await rectOf(".side-panel > .divider");
      const y = line.y + line.height / 2;
      await page.mouse.move(line.x + line.width / 2, y);
      await page.mouse.down();
      await page.mouse.move(line.x + line.width / 2 - 100, y, { steps: 5 });
      await page.mouse.up();
      await until(async () => Math.abs((await rectOf(".side-panel")).width - (before.width + 100)) < 2);

      await page.reload();
      await page.waitForSelector(".side-panel .file-row");
      expect(Math.abs((await rectOf(".side-panel")).width - (before.width + 100))).toBeLessThan(2);
    });

    test("iPad では、指で押して開け閉めできる", async () => {
      await openPage(DEVICES.ipad);
      await page.waitForSelector(".panel-button");
      await tap(".panel-button:nth-child(2)");
      await until(async () => (await panelName()) === "Changes");
      // 縦の iPad では、覚えた幅より縮めて、端末の側に 240px を残す。
      await until(async () => (await rectOf(".slots")).width >= 240);
      expect((await rectOf(".side-panel")).width).toBeGreaterThanOrEqual(200);
      await shoot("ipad-side-panel-changes");
      await tap(".panel-button:nth-child(2)");
      await until(async () => (await page.$(".side-panel")) === null);
    });

    test("iPhone では、上の段のボタンで全面のシートを開き、中身を替え、Done で端末に戻る", async () => {
      await openPage(DEVICES.iphone);
      await page.waitForSelector(".bar .sheet-button");
      expect(await page.$(".panel-buttons")).toBeNull();
      expect(await page.$(".panel-sheet")).toBeNull();

      // 何も開いていなければ Files で開く。下の帯も、files の操作になる。
      await tap(".bar .sheet-button");
      await page.waitForSelector(".panel-sheet .file-row");
      expect(await texts(".sheet-kinds .panel-button")).toEqual(["Files", "Changes", "Graph"]);
      expect(await pressed()).toEqual(["true", "false", "false"]);
      await page.waitForSelector(".file-tree-keys");
      // シートは端末の場所を覆う。
      const stage = await rectOf(".stage");
      // 下から出てくる動きが終わるのを待つ。
      await until(async () => {
        const sheet = await rectOf(".panel-sheet");
        return [sheet.x, sheet.y, sheet.width, sheet.height].join() === [stage.x, stage.y, stage.width, stage.height].join();
      });
      await shoot("iphone-sheet-files");

      // 同じものを押しても閉じない。
      await tap(".sheet-kinds .panel-button:nth-child(1)");
      // 中身を替えても、シートは下から出直さず、Done は指の下から動かない。出直す動きがあれば、その初めで止まるようにしておく。
      const cdp = await page.createCDPSession();
      await cdp.send("Animation.enable");
      await cdp.send("Animation.setPlaybackRate", { playbackRate: 0 });
      await tap(".sheet-kinds .panel-button:nth-child(3)");
      await until(async () => JSON.stringify(await pressed()) === JSON.stringify(["false", "false", "true"]));
      const sheet = await rectOf(".panel-sheet");
      expect([sheet.x, sheet.y, sheet.width, sheet.height]).toEqual([stage.x, stage.y, stage.width, stage.height]);
      await cdp.send("Animation.setPlaybackRate", { playbackRate: 1 });

      await tap(".sheet-done");
      await until(async () => (await page.$(".panel-sheet")) === null);
      expect(await page.$(".file-tree-keys")).toBeNull();

      // 開き直すと、前に開いていたもの。
      await tap(".bar .sheet-button");
      await until(async () => JSON.stringify(await pressed()) === JSON.stringify(["false", "false", "true"]));
      await page.waitForSelector(".panel-sheet .git-graph, .panel-sheet .viewer");
    });

    test.each([1, 2, 3])("iPhone で端末に打っている間にシートを開くと、フォーカスはシートに移り、打った文字は隠れた端末に届かない（%i 番めの中身）", async (kind) => {
      await openPage(DEVICES.iphone);
      await page.waitForSelector(".bar .sheet-button");
      await page.waitForSelector(".xterm-screen");
      /** core に届いた、打った文字のすべて。 */
      const typed = () => sockets.flatMap((socket) => socket.attaches.map((attach) => socket.typed(attach.channel))).join("");
      const shows = (kind: number) => until(async () => (await pressed()).indexOf("true") === kind - 1);
      // シートは、前に開いていた中身で開く。
      await openSheet();
      await tap(`.sheet-kinds .panel-button:nth-child(${kind})`);
      await shows(kind);
      await tap(".sheet-done");
      await until(async () => (await page.$(".panel-sheet")) === null);
      await tap(".xterm-screen");
      await page.keyboard.type("a");
      await until(() => typed() === "a");

      await openSheet();
      await shows(kind);
      expect(await page.evaluate('document.activeElement.closest(".panel-sheet") !== null')).toBe(true);
      await page.keyboard.type("zz");
      // 届いた順に並ぶので、閉じてから打った b だけが a に続けば、シートで打った文字は届いていない。
      await tap(".sheet-done");
      await until(async () => (await page.$(".panel-sheet")) === null);
      await tap(".xterm-screen");
      await page.keyboard.type("b");
      await until(() => typed().endsWith("b"));
      expect(typed()).toBe("ab");
    });

    test("iPhone で、ほかの space に移るとシートは閉じ、戻っても閉じたまま始める", async () => {
      await openPage(DEVICES.iphone);
      await page.waitForSelector(".bar .sheet-button");
      await tap(".bar .sheet-button");
      await page.waitForSelector(".panel-sheet");
      await tap(".bar .back");
      await page.locator('[data-space="repo"]').click();
      await page.waitForSelector(".bar .sheet-button");
      expect(await page.$(".panel-sheet")).toBeNull();
      await tap(".bar .back");
      await page.locator('[data-space="demo"]').click();
      await page.waitForSelector(".bar .sheet-button");
      expect(await page.$(".panel-sheet")).toBeNull();
    });

    test("iPhone では、タブの段にボタンを出さない", async () => {
      await openPage(DEVICES.iphone);
      await page.waitForSelector(".tabs .tab");
      expect(await page.$(".panel-buttons")).toBeNull();
      expect(await page.$(".side-panel")).toBeNull();
    });
  });
});
