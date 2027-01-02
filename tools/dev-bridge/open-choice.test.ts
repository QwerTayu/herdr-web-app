// 端末に出たパスを押して開き方を選ぶ小窓と、ブラウザ内だけの重ねビューアー窓を、headless の Chrome で確かめる。
// 画面を撮るときは、STAGE_F_SHOTS に置き場所のフォルダを渡す。
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import puppeteer, { type Browser, type BrowserContext, type Page, type Viewport } from "puppeteer-core";
import { build } from "vite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { Terminal } from "../../src/protocol/index.ts";
import { type Attach, type FakeExec, FakeFiles, FakeLayout, FakeSocket, terminal } from "../../src/web/test/fake-hub.ts";
import { type Bridge, builtPage, startBridge } from "./bridge.ts";
import { CHROME, DEVICES, FAKE_KEYBOARD } from "./chrome.ts";
import type { Connect } from "./machines.ts";
import { makePdf, makePng } from "./sample-files.ts";

const ROOT = join(import.meta.dirname, "../..");
/** ほかのテストが使う dist とは分ける。 */
const BUILT = "dist/open-choice-test";
const SHOTS = process.env.STAGE_F_SHOTS;

const DISK = realpathSync(mkdtempSync(join(tmpdir(), "herdr-open-choice-")));
const HOME_DIR = join(DISK, "home");
const WORK_DIR = join(HOME_DIR, "work");
const onHome = (name: string) => join(HOME_DIR, name);
const onWork = (name: string) => join(WORK_DIR, name);

const TERMINALS: readonly Terminal[] = [terminal("t1", { title: "zsh", cwd: WORK_DIR })];
const LAYOUT = {
  spaces: [
    {
      id: "demo",
      name: "demo",
      folder: WORK_DIR,
      tabs: [{ id: "work", name: "work", root: { id: "p-t1", type: "block", content: { terminal: "t1" } } }],
    },
  ],
};

let osName = "Darwin";
let failOpenPath: string | null = null;
let statGate: Promise<void> | null = null;
/** 塊の読み（PIECE）を止めておき、Download の途中の様子を確かめる。 */
let pieceGate: Promise<void> | null = null;
const execs: { readonly argv: readonly string[]; readonly on?: string }[] = [];
let terminalOutput = "";

const okResult = (stdout: string) => ({
  result: { code: 0, signal: null, stdout: Buffer.from(stdout).toString("base64"), stderr: "", truncated: false, timed_out: false, ms: 1 },
});

const exec: FakeExec = async (params) => {
  execs.push(params);
  const [program = "", ...args] = params.argv;
  if (program === "uname" && args[0] === "-s") return okResult(`${osName}\n`);
  if (program === "sh" && args[1] === 'printf %s "$HOME"') return okResult(HOME_DIR);
  if (program === "open") {
    const target = args.at(-1) ?? "";
    if (failOpenPath && target === failOpenPath) {
      return {
        result: {
          code: 1,
          signal: null,
          stdout: "",
          stderr: Buffer.from(`The file ${target} does not exist.\n`).toString("base64"),
          truncated: false,
          timed_out: false,
          ms: 1,
        },
      };
    }
    return okResult("");
  }
  // ファイル読み（STAT / PIECE / LIST）は一時フォルダ内だけ本物の sh で動かす
  const targetPath = args[3] ?? "";
  const isOnDisk = targetPath === DISK || targetPath.startsWith(`${DISK}/`);
  if (program !== "sh" || !isOnDisk) {
    return { error: { code: -32602, message: "denied", data: { kind: "invalid_params", hint: "" } } };
  }
  if (statGate && args[1]?.includes('[ -d "$1" ]')) await statGate;
  if (pieceGate && args[1]?.includes("dd if=")) await pieceGate;
  const ran = spawnSync(program, args);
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

const core = { silent: false, refuseHello: null, terminals: [...TERMINALS], files: new FakeFiles(), layout: new FakeLayout(), exec };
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
        socket.data(attach.channel, terminalOutput);
      }
    },
    end() {},
  };
};

/** テストの中でブラウザに名乗らせる OS。手元でも CI でも、実際の OS によらず同じ結果にする。 */
type Os = "mac" | "windows" | "linux" | "ios";
const IDENTITIES: Readonly<Record<Os, { userAgent: string; platform: string; navigatorPlatform: string; modifier: "Meta" | "Control" }>> = {
  mac: {
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
    platform: "macOS",
    navigatorPlatform: "MacIntel",
    modifier: "Meta",
  },
  windows: {
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
    platform: "Windows",
    navigatorPlatform: "Win32",
    modifier: "Control",
  },
  linux: {
    userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
    platform: "Linux",
    navigatorPlatform: "Linux x86_64",
    modifier: "Control",
  },
  ios: {
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
    platform: "iOS",
    navigatorPlatform: "iPhone",
    modifier: "Meta",
  },
};

const until = <T>(read: () => T) => vi.waitUntil(read, { timeout: 10_000 });

describe.skipIf(!existsSync(CHROME))("端末のパスから開き方を選ぶ小窓", { timeout: 60_000 }, () => {
  let bridge: Bridge;
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let problems: string[];
  let os: Os;

  beforeAll(async () => {
    await build({ configFile: join(ROOT, "vite.config.ts"), root: join(ROOT, "src/web"), build: { outDir: join(ROOT, BUILT) }, logLevel: "warn" });
    bridge = await startBridge(0, { box }, () => builtPage(BUILT));
    browser = await puppeteer.launch({ executablePath: CHROME, headless: true });

    mkdirSync(join(WORK_DIR, "docs"), { recursive: true });
    writeFileSync(
      onWork("shot.png"),
      makePng(240, 140, (x, y) => [Math.round((x * 255) / 240), Math.round((y * 255) / 140), 190, 255]),
    );
    writeFileSync(onWork("docs/notes.md"), "# Open Choice Test\n\nOpened in browser overlay.\n");
    writeFileSync(onWork("docs/slides.md"), "---\nmarp: true\n---\n\n# Overlay Slide One\n\n---\n\n# Overlay Slide Two\n");
    writeFileSync(onHome("paper.pdf"), makePdf([{ lines: ["Overlay PDF Page 1"] }]));
    writeFileSync(onWork("main.rs"), 'fn main() { println!("hi"); }\n');
    writeFileSync(onWork("docs/page.html"), "<style>h1 { color: rgb(11, 61, 145); }</style><h1>Overlay HTML</h1><script>parent.document.title = 'pwned';</script>");
    writeFileSync(onWork("broken.txt"), "broken\n");
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
    core.layout.write(LAYOUT);
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await bridge?.close();
    rmSync(DISK, { recursive: true, force: true });
    rmSync(join(ROOT, BUILT), { recursive: true, force: true });
  });

  beforeEach(() => {
    osName = "Darwin";
    failOpenPath = null;
    statGate = null;
    pieceGate = null;
    execs.length = 0;
    sockets.length = 0;
    problems = [];
    terminalOutput = [
      `$ ls\r\n`,
      `${onWork("shot.png")}\r\n`,
      `./docs/notes.md:12\r\n`,
      `~/paper.pdf\r\n`,
      `./main.rs\r\n`,
      `./broken.txt\r\n`,
      `https://example.com/ignored.png\r\n`,
      `tail-of-a-wrapped/path-fragment\r\n`,
      `./docs\r\n`,
      `./docs/slides.md\r\n`,
      `./docs/page.html\r\n`,
      `$ `,
    ].join("");
  });

  afterEach(async () => {
    await context?.close();
    expect(problems).toEqual([]);
  });

  async function openPage(viewport: Viewport, name: Os = "mac"): Promise<void> {
    os = name;
    context = await browser.createBrowserContext();
    page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const who = IDENTITIES[name];
    await page.setUserAgent({
      userAgent: who.userAgent,
      platform: who.navigatorPlatform,
      userAgentMetadata: {
        platform: who.platform,
        platformVersion: "15.0.0",
        architecture: "x86",
        model: "",
        mobile: name === "ios",
        brands: [{ brand: "Chromium", version: "130" }],
        fullVersionList: [{ brand: "Chromium", version: "130.0.0.0" }],
      },
    });
    page.on("pageerror", (error) => problems.push(String(error)));
    await page.setViewport(viewport);
    if (viewport.hasTouch) await page.evaluateOnNewDocument(FAKE_KEYBOARD);
    await page.goto(bridge.url);
    // 名乗らせた OS が、ページから読める値に本当に出ているかを確かめる
    expect(await page.evaluate(() => (navigator as Navigator & { userAgentData?: { platform: string } }).userAgentData?.platform)).toBe(who.platform);
    expect(await page.evaluate(() => navigator.platform)).toBe(who.navigatorPlatform);
    await page.locator('[data-space="demo"]').click();
    await page.waitForFunction('document.querySelector(".xterm-screen")?.textContent.includes("./docs")');
  }

  /** 端末の指定行（0-based 表示行）の指定文字位置の中心座標（px）。 */
  async function cellPoint(rowIndex: number, colIndex: number): Promise<{ x: number; y: number }> {
    return await page.evaluate(
      ({ row, col }) => {
        const rows = document.querySelectorAll(".xterm-rows > div");
        const rowEl = rows[row];
        const screen = document.querySelector(".xterm-screen");
        if (!rowEl || !screen) throw new Error(`row ${row} not found`);
        const r = rowEl.getBoundingClientRect();
        const s = screen.getBoundingClientRect();
        // 80 列または現在の表示列幅から 1 セル幅を算出
        const cols = Math.max(1, Math.round(s.width / (r.height * 0.52)));
        const charWidth = s.width / cols;
        // テキストノードから Range で正確な座標を取れればそちらを使う
        const text = rowEl.textContent ?? "";
        const walker = document.createTreeWalker(rowEl, NodeFilter.SHOW_TEXT);
        let seen = 0;
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const len = node.textContent?.length ?? 0;
          if (seen + len > col) {
            const range = document.createRange();
            range.setStart(node, col - seen);
            range.setEnd(node, Math.min(len, col - seen + 1));
            const cr = range.getBoundingClientRect();
            if (cr.width > 0 && cr.height > 0) return { x: cr.left + cr.width / 2, y: cr.top + cr.height / 2 };
          }
          seen += len;
        }
        return { x: r.left + (Math.min(col, text.length) + 0.5) * charWidth, y: r.top + r.height / 2 };
      },
      { row: rowIndex, col: colIndex },
    );
  }

  async function modClick(row: number, col: number): Promise<void> {
    const { x, y } = await cellPoint(row, col);
    const modifier = IDENTITIES[os].modifier;
    await page.mouse.move(x, y);
    await page.keyboard.down(modifier);
    await page.mouse.click(x, y);
    await page.keyboard.up(modifier);
  }

  async function shoot(name: string): Promise<void> {
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) });
  }

  test("PC: 修飾なしクリックは端末に届き、修飾クリックで小窓・重ねビューアー・open/open -R・エラー表示が動く", async () => {
    await openPage(DEVICES.desktop);

    // 1. 修飾キーなしのふつうのクリックでは小窓が出ず、そのまま端末にフォーカスして打鍵が届く
    const pImg = await cellPoint(1, 5);
    await page.mouse.click(pImg.x, pImg.y);
    await new Promise((r) => setTimeout(r, 150));
    expect(await page.$(".dialog.open-choice")).toBeNull();
    await page.keyboard.type("ls");
    await until(() => sockets.some((s) => s.attaches.some((a) => s.typed(a.channel).includes("ls"))));

    // 2. 画像パスを修飾クリック → 4 選択肢の小窓 → Enter で重ねビューアー → Esc で閉じて端末へフォーカス復帰
    await modClick(1, 5);
    await page.waitForSelector(".dialog.open-choice .choice-option:nth-child(4)");
    const imageChoices = await page.$$eval(".dialog.open-choice .choice-label", (els) => els.map((e) => e.textContent));
    expect(imageChoices).toEqual(["View here", "Download", "Open", "Reveal in Finder"]);
    // Open と Reveal は、どこで開くかがわかるようにマシンの名前を添える
    const imageHints = await page.$$eval(".dialog.open-choice .choice-hint", (els) => els.map((e) => e.textContent));
    expect(imageHints).toEqual(["Image View", "Save to this device", "on box", "on box"]);
    expect(await page.$eval(".dialog.open-choice h2", (el) => el.textContent)).toBe("shot.png");
    await shoot("pc-choice-image");

    await page.keyboard.press("Enter");
    await page.waitForSelector(".viewer-dialog .picture img");
    await page.waitForFunction(() => {
      const img = document.querySelector(".viewer-dialog .picture img") as HTMLImageElement | null;
      return Boolean(img && img.complete && img.naturalWidth === 240);
    });
    await shoot("pc-viewer-image");

    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.querySelector(".viewer-dialog") === null);
    expect(await page.evaluate(() => Boolean(document.activeElement?.closest(".xterm")))).toBe(true);

    // 3. 相対パス（Markdown、行番号付き）→ 1 キーで Markdown 重ねビューアー
    await modClick(2, 4);
    await page.waitForSelector(".dialog.open-choice");
    expect(await page.$eval(".dialog.open-choice .choice-path", (el) => el.textContent)).toBe(onWork("docs/notes.md"));
    await page.keyboard.press("1");
    await page.waitForFunction(() =>
      Boolean(document.querySelector(".viewer-dialog .markdown-host")?.shadowRoot?.textContent?.includes("Open Choice Test")),
    );
    await shoot("pc-viewer-markdown");
    await page.locator(".viewer-dialog .viewer-close").click();
    await page.waitForFunction(() => document.querySelector(".viewer-dialog") === null);
    expect(await page.evaluate(() => Boolean(document.activeElement?.closest(".xterm")))).toBe(true);

    // 4. ~/ で始まる PDF パス → 1 キーで PDF 重ねビューアー
    await modClick(3, 3);
    await page.waitForSelector(".dialog.open-choice");
    expect(await page.$eval(".dialog.open-choice .choice-path", (el) => el.textContent)).toBe(onHome("paper.pdf"));
    await page.keyboard.press("1");
    await page.waitForSelector(".viewer-dialog .pdf .page canvas");
    await shoot("pc-viewer-pdf");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.querySelector(".viewer-dialog") === null);

    // 5. その他のファイル（main.rs）→ Download と Open と Reveal の 3 つ → 3 キーで Reveal in Finder（open -R）
    await modClick(4, 3);
    await page.waitForSelector(".dialog.open-choice .choice-option:nth-child(3)");
    const otherChoices = await page.$$eval(".dialog.open-choice .choice-label", (els) => els.map((e) => e.textContent));
    expect(otherChoices).toEqual(["Download", "Open", "Reveal in Finder"]);
    await page.keyboard.press("3");
    await page.waitForFunction(() => document.querySelector(".dialog.open-choice") === null);
    expect(execs.some(({ argv }) => argv[0] === "open" && argv[1] === "-R" && argv[2] === onWork("main.rs"))).toBe(true);

    // 6. open が失敗したら小窓にエラーが出て閉じない（2 キーが Open）
    failOpenPath = onWork("broken.txt");
    await modClick(5, 3);
    await page.waitForSelector(".dialog.open-choice .choice-option:nth-child(2)");
    await page.keyboard.press("2");
    await page.waitForSelector(".dialog.open-choice .error");
    expect(await page.$eval(".dialog.open-choice .error", (el) => el.textContent)).toContain("does not exist");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.querySelector(".dialog.open-choice") === null);

    // 7. URL は修飾クリックしても小窓が出ない
    await modClick(6, 10);
    await new Promise((r) => setTimeout(r, 150));
    expect(await page.$(".dialog.open-choice")).toBeNull();

    // 8. フォルダ（./docs）は Download を出さず、Open と Reveal の 2 つだけ並べる
    await modClick(8, 3);
    await page.waitForSelector(".dialog.open-choice .choice-option:nth-child(2)");
    const folderChoices = await page.$$eval(".dialog.open-choice .choice-label", (els) => els.map((e) => e.textContent));
    expect(folderChoices).toEqual(["Open", "Reveal in Finder"]);
    expect(await page.$eval(".dialog.open-choice .choice-path", (el) => el.textContent)).toBe(onWork("docs"));
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.querySelector(".dialog.open-choice") === null);

    // 9. Herdr アプリの文書は一切書き換えていない（doc.set なし）
    expect(execs.filter(({ argv }) => argv[0] === "uname").length).toBe(1);
    expect(sockets.every((s) => !s.calls.includes("doc.set"))).toBe(true);
  });

  test("PC: 重ねビューアーで開いた Marp スライドは、矢印キーでめくれる", async () => {
    await openPage(DEVICES.desktop);
    const shown = () =>
      page.waitForFunction(
        (text: string) => (document.querySelector(".viewer-dialog iframe.marp-iframe")?.getAttribute("srcdoc") ?? "").includes(text),
        {},
        "Overlay Slide Two",
      );

    await modClick(9, 4);
    await page.waitForSelector(".dialog.open-choice");
    expect(await page.$eval(".dialog.open-choice .choice-path", (el) => el.textContent)).toBe(onWork("docs/slides.md"));
    await page.keyboard.press("1");
    await page.waitForSelector(".viewer-dialog .marp-view iframe.marp-iframe");
    expect(await page.$eval(".viewer-dialog iframe.marp-iframe", (el) => el.getAttribute("srcdoc") ?? "")).toContain("Overlay Slide One");

    // ViewerView と同じく、矢印キーが Markdown ビューアーに届く。
    await page.keyboard.press("ArrowRight");
    await shown();
    await page.keyboard.press("ArrowLeft");
    await page.waitForFunction(() =>
      (document.querySelector(".viewer-dialog iframe.marp-iframe")?.getAttribute("srcdoc") ?? "").includes("Overlay Slide One"),
    );
    await page.keyboard.press("End");
    await shown();

    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.querySelector(".viewer-dialog") === null);
  });

  test("PC: 重ねビューアーで開いた HTML は sandbox の iframe に描き、Source に替えられる", async () => {
    await openPage(DEVICES.desktop);
    const title = await page.title();
    await modClick(10, 4);
    await page.waitForSelector(".dialog.open-choice");
    expect(await page.$eval(".dialog.open-choice .choice-path", (el) => el.textContent)).toBe(onWork("docs/page.html"));
    expect(await page.$eval(".dialog.open-choice .choice-label", (el) => el.textContent)).toBe("View here");
    await page.keyboard.press("1");
    await page.waitForSelector(".viewer-dialog iframe.html-frame");
    const frame = await page.$eval(".viewer-dialog iframe.html-frame", (el) => ({ sandbox: el.getAttribute("sandbox"), srcdoc: el.getAttribute("srcdoc") ?? "" }));
    expect(frame.sandbox).toBe("");
    expect(frame.srcdoc).toContain("Overlay HTML");
    expect(frame.srcdoc).not.toContain("<script");

    await page.locator('.viewer-dialog .head [aria-label="Show as"] button:nth-of-type(2)').click();
    await page.waitForSelector(".viewer-dialog .file-preview .file-code");
    expect(await page.$eval(".viewer-dialog .file-code", (el) => el.textContent)).toContain("<h1>Overlay HTML</h1>");
    expect(await page.title()).toBe(title);

    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.querySelector(".viewer-dialog") === null);
  });

  test("PC: マシンにないパス（改行で切れた切れ端など）では窓が出ず、machine.exec は存在確認の 1 回だけ", async () => {
    await openPage(DEVICES.desktop);
    execs.length = 0;

    await modClick(7, 5);
    await until(() => execs.length >= 1);
    await new Promise((r) => setTimeout(r, 150));
    expect(await page.$(".dialog.open-choice")).toBeNull();
    expect(execs.length).toBe(1);
    expect(execs[0]?.argv[0]).toBe("sh");
    expect(execs[0]?.argv[4]).toBe(onWork("tail-of-a-wrapped/path-fragment"));
    // 端末にフォーカスが残ったまま打鍵も届く
    await page.keyboard.type("pwd");
    await until(() => sockets.some((s) => s.attaches.some((a) => s.typed(a.channel).includes("pwd"))));
  });

  test("PC: プログラムが右端で切って次の行に続けたパスは、どちらの行を押してもつないで開く", async () => {
    // Claude Code（Ink）のように、右端まで書いて改行し、字下げのあとに続ける。端末の幅によらず右端に合わせる。
    const whole = onWork("docs/notes.md");
    const head = whole.slice(0, -6);
    const tail = whole.slice(-6);
    terminalOutput = `$ cat\r\n\x1b[999C\x1b[${head.length - 1}D${head}\r\n  ${tail} を見て\r\n./docs\r\n$ `;
    await openPage(DEVICES.desktop);
    const rowOf = (text: string) =>
      page.evaluate((text) => [...document.querySelectorAll(".xterm-rows > div")].findIndex((el) => el.textContent?.includes(text)), text);
    const headRow = await rowOf(head.slice(-8));
    const tailRow = await rowOf(`${tail} を見て`);
    expect([headRow, tailRow]).toEqual([1, 2]);
    const headText = await page.evaluate((row) => document.querySelectorAll(".xterm-rows > div")[row]?.textContent ?? "", headRow);

    for (const [row, col] of [
      [headRow, headText.trimEnd().length - 3],
      [tailRow, 4],
    ] as const) {
      execs.length = 0;
      await modClick(row, col);
      await page.waitForSelector(".dialog.open-choice .choice-path");
      expect(await page.$eval(".dialog.open-choice .choice-path", (el) => el.textContent)).toBe(whole);
      // つないだパスがあったので、確かめは 1 回で済む。
      expect(execs.filter((e) => e.argv[0] === "sh" && e.argv[4]?.startsWith(WORK_DIR)).map((e) => e.argv[4])).toEqual([whole]);
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => document.querySelector(".dialog.open-choice") === null);
    }
  });

  test("PC: 存在を確かめている間に二重に押しても、確かめは 1 回だけで窓も 1 つしか出ない", async () => {
    await openPage(DEVICES.desktop);
    execs.length = 0;

    let release!: () => void;
    statGate = new Promise<void>((resolve) => {
      release = resolve;
    });

    await modClick(1, 5);
    await until(() => execs.length === 1);
    await modClick(1, 5);
    await new Promise((r) => setTimeout(r, 100));
    expect(execs.length).toBe(1);
    expect(await page.$(".dialog.open-choice")).toBeNull();

    release();
    await page.waitForSelector(".dialog.open-choice .choice-option:nth-child(3)");
    expect(await page.$$(".dialog.open-choice")).toHaveLength(1);
    expect(execs.filter(({ argv }) => argv[0] === "sh").length).toBe(1);
    await page.keyboard.press("Escape");
  });

  test("PC（Linux マシン）: open / open -R を出さず、ファイルは View here と Download、フォルダは案内を出す", async () => {
    osName = "Linux";
    await openPage(DEVICES.desktop);

    await modClick(1, 5);
    await page.waitForSelector(".dialog.open-choice .choice-option");
    await until(async () => execs.some(({ argv }) => argv[0] === "uname"));
    const imgLabels = await page.$$eval(".dialog.open-choice .choice-label", (els) => els.map((e) => e.textContent));
    expect(imgLabels).toEqual(["View here", "Download"]);
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.querySelector(".dialog.open-choice") === null);

    // ブラウザで開けないファイルでも、手元に保存する Download は残る
    await modClick(4, 3);
    await page.waitForSelector(".dialog.open-choice .choice-option");
    expect(await page.$$eval(".dialog.open-choice .choice-label", (els) => els.map((e) => e.textContent))).toEqual(["Download"]);
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.querySelector(".dialog.open-choice") === null);

    // フォルダは Download も出せないので、わけを出す
    await modClick(8, 3);
    await page.waitForSelector(".dialog.open-choice .muted");
    expect(await page.$$(".dialog.open-choice .choice-option")).toEqual([]);
    expect(await page.$eval(".dialog.open-choice .muted", (el) => el.textContent)).toContain("non-macOS");
    await page.keyboard.press("Escape");
  });

  test.each(["windows", "linux"] as const)("PC（%s のブラウザ）: Ctrl+クリックで小窓が出るが、Open と Reveal は出さない", async (name) => {
    await openPage(DEVICES.desktop, name);

    await modClick(1, 5);
    await page.waitForSelector(".dialog.open-choice .choice-option:nth-child(2)");
    expect(await page.$$eval(".dialog.open-choice .choice-label", (els) => els.map((e) => e.textContent))).toEqual(["View here", "Download"]);
    expect(await page.$$(".dialog.open-choice .choice-option")).toHaveLength(2);
    await page.keyboard.press("Escape");
  });

  test("PC: Download を選ぶと、マシンのファイルがこの機器に本物と同じ中身で保存される", async () => {
    await openPage(DEVICES.desktop);
    const saved = join(DISK, "saved");
    mkdirSync(saved, { recursive: true });
    const cdp = await browser.target().createCDPSession();
    await cdp.send("Browser.setDownloadBehavior", {
      behavior: "allow",
      downloadPath: saved,
      eventsEnabled: true,
      ...(context.id ? { browserContextId: context.id } : {}),
    });

    // 画像は View here・Download・Open・Reveal の順なので、2 キーが Download
    await modClick(1, 5);
    await page.waitForSelector(".dialog.open-choice .choice-option:nth-child(4)");
    await page.keyboard.press("2");

    const want = readFileSync(onWork("shot.png"));
    const file = join(saved, "shot.png");
    await until(() => existsSync(file) && readFileSync(file).length === want.length);
    expect(readFileSync(file).equals(want)).toBe(true);
    // 保存したら小窓は畳む
    await page.waitForFunction(() => document.querySelector(".dialog.open-choice") === null);
    await cdp.detach();
  });

  test("PC: Download の間は進み具合と Cancel を出し、Cancel で選択肢に戻る", async () => {
    await openPage(DEVICES.desktop);
    let release!: () => void;
    pieceGate = new Promise<void>((resolve) => {
      release = resolve;
    });

    await modClick(1, 5);
    await page.waitForSelector(".dialog.open-choice .choice-option:nth-child(4)");
    await page.keyboard.press("2");

    await page.waitForSelector(".dialog.open-choice .choice-saving progress");
    expect(await page.$eval(".dialog.open-choice .choice-saving .choice-hint", (el) => el.textContent)).toContain("Downloading");
    // 読んでいる間は選択肢を出さない
    expect(await page.$$(".dialog.open-choice .choice-option")).toEqual([]);
    await shoot("pc-choice-downloading");

    await page.locator(".dialog.open-choice .choice-saving .actions button").click();
    await page.waitForSelector(".dialog.open-choice .choice-option:nth-child(4)");
    expect(await page.$(".dialog.open-choice .choice-saving")).toBeNull();
    release();
  });

  test("iPad: Mac と名乗るが指だけの画面なので、Open と Reveal を出さない", async () => {
    await openPage(DEVICES.ipad);

    const { x, y } = await cellPoint(1, 5);
    await page.evaluate(
      ({ x, y }) => {
        const target = document.querySelector(".xterm") as HTMLElement;
        const touch = new Touch({ identifier: 1, target, clientX: x, clientY: y, pageX: x, pageY: y });
        const of = (name: string, touches: Touch[]) =>
          new TouchEvent(name, { touches, targetTouches: touches, changedTouches: [touch], bubbles: true, cancelable: true });
        target.dispatchEvent(of("touchstart", [touch]));
        target.dispatchEvent(of("touchend", []));
      },
      { x, y },
    );
    await page.waitForSelector(".dialog.open-choice .choice-option:nth-child(2)");
    expect(await page.$$eval(".dialog.open-choice .choice-label", (els) => els.map((e) => e.textContent))).toEqual(["View here", "Download"]);
    expect(await page.$$(".dialog.open-choice .choice-option")).toHaveLength(2);
    await shoot("ipad-choice-sheet");
  });

  test("iPhone: パスをタップすると下からシートが出て、重ねビューアーを開いて閉じられる", async () => {
    await openPage(DEVICES.iphone, "ios");

    // 開き方の窓は、パスのタップで出す（長押しは、ほかの文字と同じく選ぶ。touch-select.test.ts）。
    const { x, y } = await cellPoint(1, 5);
    await page.evaluate(
      ({ x, y }) => {
        const target = document.querySelector(".xterm") as HTMLElement;
        const touch = new Touch({ identifier: 1, target, clientX: x, clientY: y, pageX: x, pageY: y });
        const of = (name: string, touches: Touch[]) =>
          new TouchEvent(name, { touches, targetTouches: touches, changedTouches: [touch], bubbles: true, cancelable: true });
        target.dispatchEvent(of("touchstart", [touch]));
        target.dispatchEvent(of("touchend", []));
      },
      { x, y },
    );
    await page.waitForSelector(".dialog.open-choice.sheet .choice-option:nth-child(2)");
    // iPhone は Mac のブラウザではないので、マシンの画面で開く Open と Reveal は出さない
    expect(await page.$$eval(".dialog.open-choice .choice-label", (els) => els.map((e) => e.textContent))).toEqual(["View here", "Download"]);
    await shoot("iphone-choice-sheet");

    await page.locator(".dialog.open-choice.sheet .choice-option:first-child").click();
    await page.waitForFunction(() => {
      const img = document.querySelector(".viewer-dialog.sheet-viewer .picture img") as HTMLImageElement | null;
      return Boolean(img && img.complete && img.naturalWidth === 240);
    });
    await shoot("iphone-viewer-image");

    await page.locator(".viewer-dialog.sheet-viewer .viewer-close").click();
    await page.waitForFunction(() => document.querySelector(".viewer-dialog") === null);

    // マシンにないパスの切れ端をタップしてもシートは出ず、存在確認の 1 回だけ呼ばれる
    const missingRow = await page.evaluate(() => {
      const rows = [...document.querySelectorAll(".xterm-rows > div")];
      return rows.findIndex((el) => el.textContent?.includes("tail-of-a-wrapped"));
    });
    expect(missingRow).toBeGreaterThan(-1);
    execs.length = 0;
    const missingPoint = await cellPoint(missingRow, 4);
    await page.evaluate(
      ({ x, y }) => {
        const target = document.querySelector(".xterm") as HTMLElement;
        const touch = new Touch({ identifier: 2, target, clientX: x, clientY: y, pageX: x, pageY: y });
        const of = (name: string, touches: Touch[]) =>
          new TouchEvent(name, { touches, targetTouches: touches, changedTouches: [touch], bubbles: true, cancelable: true });
        target.dispatchEvent(of("touchstart", [touch]));
        target.dispatchEvent(of("touchend", []));
      },
      missingPoint,
    );
    await until(() => execs.length >= 1);
    await new Promise((r) => setTimeout(r, 150));
    expect(await page.$(".dialog.open-choice")).toBeNull();
    expect(execs.length).toBe(1);

    // 開けなかった知らせは、見出しの下に出る
    await page.waitForSelector(".made .notice");
    const { notice, stage } = await page.evaluate(() => {
      const top = (selector: string) => document.querySelector(selector)!.getBoundingClientRect().top;
      return { notice: top(".made .notice"), stage: top(".stage") };
    });
    expect(stage).toBeGreaterThan(0);
    expect(notice).toBeGreaterThanOrEqual(stage);
    await shoot("iphone-missing-notice");
  });

  test("iPhone: 確かめている間に一覧へ戻ったら、あとから窓も知らせも出さない", async () => {
    let release!: () => void;
    statGate = new Promise((resolve) => (release = resolve));
    await openPage(DEVICES.iphone, "ios");
    const { x, y } = await cellPoint(1, 5);
    await page.touchscreen.tap(x, y);
    await until(() => execs.length >= 1);
    await page.waitForSelector(".made .notice");
    await page.locator(".bar .back").click();
    await page.waitForSelector('.workspace[data-view="list"]');
    await page.waitForFunction(() => document.querySelector(".made .notice") === null);
    release();
    await new Promise((r) => setTimeout(r, 300));
    expect(await page.$(".dialog.open-choice")).toBeNull();
    expect(await page.$(".made .notice")).toBeNull();
  });

  test("iPhone: 長い名前でも、開けなかった知らせは 1 行に収まる", async () => {
    terminalOutput = `$ ls\r\n${"QUJD".repeat(20)}/${"eHl6".repeat(220)}\r\n./docs\r\n$ `;
    await openPage(DEVICES.iphone, "ios");
    const { x, y } = await cellPoint(4, 4);
    await page.touchscreen.tap(x, y);
    await page.waitForSelector(".made .notice");
    expect(await page.$eval(".made .notice", (el) => el.getBoundingClientRect().height)).toBeLessThan(50);
  });
});
