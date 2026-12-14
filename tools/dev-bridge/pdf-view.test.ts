// Herdr アプリの pdf-view の場所を、headless の Chrome で開いて確かめる。PDF はこのテストが作る（sample-files.ts）。
// 偽の core は、machine.exec を、このマシンの一時のフォルダの中だけで本物の sh・dd・stat に動かさせる。
// 画面を撮るときは、VIEWER_SHOTS に置き場所のフォルダを渡す。
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import puppeteer, { type Browser, type BrowserContext, type Page, type Viewport } from "puppeteer-core";
import { build } from "vite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { Terminal } from "../../src/protocol/index.ts";
import { type Attach, FakeFiles, type FakeExec, FakeLayout, FakeSocket, terminal } from "../../src/web/test/fake-hub.ts";
import { type Bridge, builtPage, startBridge } from "./bridge.ts";
import { CHROME, DEVICES, FAKE_KEYBOARD, REPORT_VIOLATIONS } from "./chrome.ts";
import type { Connect } from "./machines.ts";
import { makePdf, makePng, type PdfPage } from "./sample-files.ts";

const ROOT = join(import.meta.dirname, "../..");
/** ほかのテストが使う dist とは分ける。 */
const BUILT = "dist/pdf-view-test";
const SHOTS = process.env.VIEWER_SHOTS;
/** JPEG 2000 の絵は、macOS の sips で作る。 */
const SIPS = "/usr/bin/sips";
const PDFJS_VERSION = (JSON.parse(readFileSync(join(ROOT, "node_modules/pdfjs-dist/package.json"), "utf8")) as { version: string }).version;

/** マシンのファイルを置く、一時のフォルダ。 */
const DISK = realpathSync(mkdtempSync(join(tmpdir(), "herdr-pdf-view-")));
const onDisk = (name: string) => join(DISK, name);

const block = (address: string, rest: object = {}) => ({ id: `p-${address}`, type: "block", content: { terminal: address }, ...rest });
const pdf = (id: string, name: string) => ({ id, type: "block", content: { mod: "pdf-view", props: { file: onDisk(name) } } });

const TERMINALS: readonly Terminal[] = [terminal("t1", { title: "claude" })];
/** 左に端末、右に PDF。アプリの pdfview で開いた形。 */
const layoutWith = (...names: string[]) => ({
  spaces: [
    {
      id: "demo",
      name: "demo",
      tabs: [
        {
          id: "work",
          name: "work",
          root: { type: "row", children: [block("t1", { size: { weight: 0.5 } }), ...names.map((name, index) => ({ ...pdf(`doc${index}`, name), size: { weight: 0.5 } }))] },
        },
      ],
    },
  ],
});

const PAGE_COLORS = (index: number): [number, number, number] => [((index * 37) % 100) / 100, 0.55, 0.75];
const numbered = (count: number, size: Partial<PdfPage> = {}): PdfPage[] =>
  Array.from({ length: count }, (_, index) => ({ ...size, lines: [`Page ${index + 1}`], band: PAGE_COLORS(index) }));
/** /Rotate で回して見せるページの角度。 */
const ROTATIONS = [90, 180, 270] as const;
/** 日本語だけの行がある PDF。3 行目は、漢字・ひらがな・カタカナだけ。 */
const JAPANESE: PdfPage[] = [{ lines: ["Japanese PDF", "日本語の PDF です。", "漢字とひらがなとカタカナ"], band: [0.2, 0.4, 0.8] }];

/** dd を止めておく。止めている間は、大きさと時刻（sh）だけに答える。 */
let holdingReads = false;
let held: (() => void)[] = [];

const execs: { readonly argv: readonly string[] }[] = [];
/** そのファイルの、大きさと時刻を見に行った回数（dd のかたまりは数えない）。 */
const statsOf = (name: string) =>
  execs.filter(({ argv }) => argv[0] === "sh" && !argv[2]?.includes("exec dd") && argv[4] === onDisk(name)).length;

/** 一時のフォルダの中のファイルを読む、決まった形のコマンド（sh -c <文> sh <パス> ...）だけを、本物の sh で動かす。 */
const exec: FakeExec = async (params) => {
  execs.push(params);
  const [program = "", ...args] = params.argv;
  const path = args[3] ?? "";
  const isOnDisk = path === DISK || path.startsWith(`${DISK}/`);
  if (program !== "sh" || !isOnDisk) return { error: { code: -32602, message: "動かさない", data: { kind: "invalid_params", hint: "" } } };
  if (args[1]?.includes("exec dd") && holdingReads) await new Promise<void>((resolve) => held.push(resolve));
  const ran = spawnSync(program, args);
  return { result: { code: ran.status, signal: null, stdout: ran.stdout.toString("base64"), stderr: ran.stderr.toString("base64"), truncated: false, timed_out: false, ms: 1 } };
};

const core = { silent: false, refuseHello: null, terminals: [...TERMINALS], files: new FakeFiles(), layout: new FakeLayout(), exec };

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
        socket.event("size", attach.terminal, { cols: attach.cols, rows: attach.rows });
        attach.accept();
        socket.data(attach.channel, `${attach.terminal}$ `);
      }
    },
    end() {},
  };
};

const until = <T>(read: () => T, timeout = 10_000) => vi.waitUntil(read, { timeout });

/** 画面のファイルのうち、出したものの URL と答えの番号。 */
const served: (readonly [string, number])[] = [];

describe.skipIf(!existsSync(CHROME))("PDF のビューアー", { timeout: 30_000 }, () => {
  let bridge: Bridge;
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let problems: string[];

  beforeAll(async () => {
    await build({ configFile: join(ROOT, "vite.config.ts"), root: join(ROOT, "src/web"), build: { outDir: join(ROOT, BUILT) }, logLevel: "warn" });
    bridge = await startBridge(0, { box }, async () => {
      const built = await builtPage(BUILT);
      return {
        serve(request, response) {
          response.on("finish", () => served.push([request.url ?? "", response.statusCode]));
          built.serve(request, response);
        },
        close: () => built.close(),
      };
    });
    browser = await puppeteer.launch({ executablePath: CHROME, headless: true });
    writeFileSync(onDisk("ja.pdf"), makePdf(JAPANESE));
    writeFileSync(onDisk("hundred.pdf"), makePdf(numbered(100)));
    writeFileSync(onDisk("broken.pdf"), "これは PDF ではありません。\n");
    writeFileSync(onDisk("locked.pdf"), makePdf([{ lines: ["Secret"] }], "pass"));
    for (const rotate of ROTATIONS) writeFileSync(onDisk(`rotate-${rotate}.pdf`), makePdf([{ lines: ["Rotated page"], rotate }]));
    if (existsSync(SIPS)) {
      writeFileSync(onDisk("red.png"), makePng(32, 32, () => [220, 30, 60]));
      spawnSync(SIPS, ["-s", "format", "jp2", onDisk("red.png"), "--out", onDisk("red.jp2")]);
      writeFileSync(onDisk("jpx.pdf"), makePdf([{ lines: ["JPEG 2000"], jpx: readFileSync(onDisk("red.jp2")) }]));
    }
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await bridge?.close();
    rmSync(DISK, { recursive: true, force: true });
  });

  beforeEach(() => {
    core.layout.write(layoutWith("ja.pdf"));
    holdingReads = false;
    held = [];
    served.length = 0;
    execs.length = 0;
    problems = [];
  });

  afterEach(async () => {
    release();
    await context.close();
    expect(problems).toEqual([]);
  });

  function release(): void {
    holdingReads = false;
    for (const resolve of held.splice(0)) resolve();
  }

  async function openSpace(viewport: Viewport): Promise<void> {
    context = await browser.createBrowserContext();
    page = await context.newPage();
    page.setDefaultTimeout(10_000);
    page.on("pageerror", (error) => problems.push(String(error)));
    // pdf.js の worker の中で止められたものは、画面の securitypolicyviolation には来ない。worker の console で見る。
    page.on("workercreated", (worker) =>
      worker.on("console", (message) => {
        if (message.type() === "error" || /Content Security Policy/i.test(message.text())) problems.push(`worker: ${message.text()}`);
      }),
    );
    await page.exposeFunction("reportViolation", (what: string) => problems.push(`CSP: ${what}`));
    await page.evaluateOnNewDocument(
      REPORT_VIOLATIONS,
    );
    await page.setViewport(viewport);
    if (viewport.hasTouch) await page.evaluateOnNewDocument(FAKE_KEYBOARD);
    await page.goto(bridge.url);
    await page.locator('[data-space="demo"]').click();
  }

  const drawnPage = (number: number) => `.viewer .page[data-page="${number}"] canvas`;
  const untilDrawn = (number = 1) => page.waitForSelector(drawnPage(number));
  const textOf = (selector: string) => page.$eval(selector, (node) => (node as unknown as { innerText: string }).innerText);
  const texts = (selector: string) => page.$$eval(selector, (nodes) => nodes.map((node) => (node as unknown as { innerText: string }).innerText));
  const drawnPages = () => page.$$eval(".viewer .page", (pages) => pages.filter((each) => each.querySelector("canvas")).map((each) => Number(each.getAttribute("data-page"))));
  const rectOf = (selector: string) =>
    page.$eval(selector, (node) => node.getBoundingClientRect().toJSON() as Record<"x" | "y" | "width" | "height", number>);
  const tap = async (selector: string) => {
    const { x, y, width, height } = await rectOf(selector);
    await page.touchscreen.tap(x + width / 2, y + height / 2);
  };
  const shoot = async (name: string) => {
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) as `${string}.png` });
  };
  /** canvas の `[top, bottom)`（ページの高さを 1 とした割合）の帯にある、黒っぽい画素の数。 */
  const inkIn = (number: number, top: number, bottom: number) =>
    page.$eval(
      drawnPage(number),
      (canvas, top, bottom) => {
        const element = canvas as HTMLCanvasElement;
        const from = Math.floor(element.height * top);
        const rows = Math.max(1, Math.floor(element.height * bottom) - from);
        const { data } = (element.getContext("2d") as CanvasRenderingContext2D).getImageData(0, from, element.width, rows);
        let ink = 0;
        for (let at = 0; at < data.length; at += 4) if ((data[at] ?? 255) < 100 && (data[at + 1] ?? 255) < 100 && (data[at + 2] ?? 255) < 100) ink++;
        return ink;
      },
      top,
      bottom,
    );

  describe("PC", () => {
    test("日本語の PDF を、同梱した CMap で描く。外のホストにも、WebAssembly にも頼らない", async () => {
      await openSpace(DEVICES.desktop);
      await untilDrawn();
      await shoot("pc-pdf-japanese");
      expect(await texts(".slot .head .name")).toEqual(["claude", "ja.pdf"]);
      expect(await textOf(".viewer .head small")).toMatch(new RegExp(`^${DISK}　1 page　1 KB$`));
      // 3 行目（日本語だけの行）の帯に、字が描かれている。行の頭は、上から 120 + 36 * 2 pt。
      // PDF にフォントを埋めていないので、どの字形で描くかはマシンが持つ日本語のフォントで決まり、
      // 黒い画素の数も変わる（macOS で 639、Linux で 282 から 635）。数そのものではなく、
      // 12 字ぶんが確かに塗られていること（1 字あたり 8 画素）と、字のない帯が白いことで見る。
      expect(await inkIn(1, (120 + 72 + 40) / 842, (120 + 72 + 100) / 842)).toBe(0);
      expect(await inkIn(1, (120 + 72 - 26) / 842, (120 + 72 + 6) / 842)).toBeGreaterThan(12 * 8);
      const pdfjs = served.filter(([url]) => url.startsWith("/pdfjs/"));
      expect(pdfjs).toContainEqual([`/pdfjs/${PDFJS_VERSION}/cmaps/UniJIS-UCS2-H.bcmap`, 200]);
      expect(served.filter(([, status]) => status !== 200)).toEqual([]);
      expect(served.some(([url]) => url.endsWith(".wasm"))).toBe(false);
    });

    test("ページの文字を、描いた字の上に透明に置き、ドラッグで選べる。日本語も選べる", async () => {
      await openSpace(DEVICES.desktop);
      await untilDrawn();
      const spans = '.viewer .page[data-page="1"] .textLayer span';
      await page.waitForSelector(spans);
      // pdf.js は 1 行を、字の並びの切れ目ごとに別の span に置く。同じ高さの span を 1 行にまとめて見る。
      type Box = Record<"x" | "y" | "width" | "height", number>;
      const placed = await page.$$eval(spans, (nodes) => nodes.map((node) => ({ text: node.textContent ?? "", box: node.getBoundingClientRect().toJSON() as Box })));
      const lines = [...Map.groupBy(placed, ({ box }) => Math.round(box.y)).values()].map((row) => ({
        text: row.map(({ text }) => text).join(""),
        left: row[0]?.box as Box,
        right: row.at(-1)?.box as Box,
      }));
      expect(lines.map(({ text }) => text)).toEqual(["Japanese PDF", "日本語の PDF です。", "漢字とひらがなとカタカナ"]);

      // 1 行目は、ページの左から 50pt、上から 120 - 24pt あたりに、24pt の字で置いてある。描いた字と同じ所に重なる。
      const pageBox = await rectOf('.viewer .page[data-page="1"]');
      const scale = pageBox.width / 595;
      const [first, second] = lines;
      if (!first || !second) throw new Error("行が足りない");
      expect(Math.abs(first.left.x - pageBox.x - 50 * scale)).toBeLessThan(3);
      expect(Math.abs(first.left.y + first.left.height - (pageBox.y + 120 * scale))).toBeLessThan(10 * scale);

      /** 行の頭から終わりまでドラッグして、選んだ文字を返す。 */
      const drag = async ({ left, right }: { left: Box; right: Box }) => {
        const y = left.y + left.height / 2;
        await page.mouse.move(left.x + 1, y);
        await page.mouse.down();
        await page.mouse.move(right.x + right.width - 1, y, { steps: 8 });
        await page.mouse.up();
        return page.evaluate(() => getSelection()?.toString());
      };
      expect(await drag(first)).toBe("Japanese PDF");
      expect(await drag(second)).toBe("日本語の PDF です。");
      await shoot("pc-pdf-select");
    });

    test.each(ROTATIONS)("/Rotate %i のページでも、文字の層を描いた字の上に重ねる", async (rotate) => {
      core.layout.write(layoutWith(`rotate-${rotate}.pdf`));
      await openSpace(DEVICES.desktop);
      await untilDrawn();
      const spans = '.viewer .page[data-page="1"] .textLayer span';
      await page.waitForSelector(spans);
      type Box = Record<"left" | "top" | "right" | "bottom", number>;
      // 描いた字（黒っぽい画素）を囲む箱を、画面の座標で。
      const ink = await page.$eval(drawnPage(1), (canvas) => {
        const element = canvas as HTMLCanvasElement;
        const { data } = (element.getContext("2d") as CanvasRenderingContext2D).getImageData(0, 0, element.width, element.height);
        const box = { left: Number.POSITIVE_INFINITY, top: Number.POSITIVE_INFINITY, right: 0, bottom: 0 };
        for (let at = 0; at < data.length; at += 4) {
          if ((data[at] ?? 255) >= 100 || (data[at + 1] ?? 255) >= 100 || (data[at + 2] ?? 255) >= 100) continue;
          const x = (at / 4) % element.width;
          const y = Math.floor(at / 4 / element.width);
          Object.assign(box, { left: Math.min(box.left, x), top: Math.min(box.top, y), right: Math.max(box.right, x + 1), bottom: Math.max(box.bottom, y + 1) });
        }
        const shown = element.getBoundingClientRect();
        const per = shown.width / element.width;
        return { left: shown.x + box.left * per, top: shown.y + box.top * per, right: shown.x + box.right * per, bottom: shown.y + box.bottom * per };
      });
      // 文字の span を囲む箱。
      const text = await page.$$eval(spans, (nodes) => {
        const boxes = nodes.filter((node) => node.textContent?.trim()).map((node) => node.getBoundingClientRect());
        return {
          left: Math.min(...boxes.map((box) => box.left)),
          top: Math.min(...boxes.map((box) => box.top)),
          right: Math.max(...boxes.map((box) => box.right)),
          bottom: Math.max(...boxes.map((box) => box.bottom)),
        };
      });
      const sheet = await rectOf(drawnPage(1));
      const inside = (box: Box) =>
        box.left >= sheet.x - 1 && box.top >= sheet.y - 1 && box.right <= sheet.x + sheet.width + 1 && box.bottom <= sheet.y + sheet.height + 1;
      const middle = (box: Box) => [(box.left + box.right) / 2, (box.top + box.bottom) / 2].map(Math.round);
      expect(inside(ink)).toBe(true);
      expect(inside(text)).toBe(true);
      // 字の形はフォントで少し違うので、真ん中どうしが 24pt の字の半分より近いことで見る。
      const [inkX = 0, inkY = 0] = middle(ink);
      const [textX = 0, textY = 0] = middle(text);
      const half = (12 * Math.max(sheet.width, sheet.height)) / 842;
      expect(Math.abs(textX - inkX)).toBeLessThan(half);
      expect(Math.abs(textY - inkY)).toBeLessThan(half);
    });

    test.skipIf(!existsSync(SIPS))("JPEG 2000 の絵を、WebAssembly を使わずに描く", async () => {
      core.layout.write(layoutWith("jpx.pdf"));
      await openSpace(DEVICES.desktop);
      await untilDrawn();
      // 絵は、上から 120 + 36 + 20 pt の所から 200pt 四方。その真ん中の色。
      const [red, green, blue] = await page.$eval(drawnPage(1), (canvas) => {
        const element = canvas as HTMLCanvasElement;
        const scale = element.width / 595;
        const context = element.getContext("2d") as CanvasRenderingContext2D;
        return [...context.getImageData(Math.round(150 * scale), Math.round(276 * scale), 1, 1).data];
      });
      expect([red, green, blue].map((value) => Math.round((value ?? 0) / 20) * 20)).toEqual([220, 40, 60]);
      expect(served).toContainEqual([`/pdfjs/${PDFJS_VERSION}/wasm/openjpeg_nowasm_fallback.js`, 200]);
      expect(served.some(([url]) => url.endsWith(".wasm"))).toBe(false);
      await shoot("pc-pdf-jpx");
    });

    test("100 ページの PDF は、見えているあたりのページだけを描く。End で最後のページに移り、上のページは捨てる", async () => {
      core.layout.write(layoutWith("hundred.pdf"));
      await openSpace(DEVICES.desktop);
      await untilDrawn();
      expect(await textOf(".viewer .head small")).toContain("100 pages");
      expect(await textOf(".viewer .hnum")).toBe("1 / 100");
      await until(async () => (await drawnPages()).length >= 2);
      expect((await drawnPages()).length).toBeLessThanOrEqual(4);
      await page.locator(".viewer .pdf").click();
      await page.keyboard.press("End");
      await untilDrawn(100);
      await page.waitForFunction(`document.querySelector(".viewer .hnum")?.textContent === "100 / 100"`);
      expect(await drawnPages()).not.toContain(1);
      expect(await page.$$eval(".viewer .page", (pages) => pages.length)).toBeLessThanOrEqual(5);
      await shoot("pc-pdf-hundred");
      await page.keyboard.press("ArrowLeft");
      await page.waitForFunction(`document.querySelector(".viewer .hnum")?.textContent === "99 / 100"`);
      await untilDrawn(99);
    });

    test("1 ページずつの形にしても、今のページを出す。上下の矢印でめくり、+ で拡大、0 で収める", async () => {
      core.layout.write(layoutWith("hundred.pdf"));
      await openSpace(DEVICES.desktop);
      await untilDrawn();
      await page.locator(".viewer .pdf").click();
      await page.keyboard.press("PageDown");
      await page.keyboard.press("PageDown");
      await page.waitForFunction(`document.querySelector(".viewer .hnum")?.textContent === "3 / 100"`);
      await page.locator('.viewer .hb[title="One page at a time"]').click();
      await untilDrawn(3);
      expect(await page.$$eval(".viewer .page", (pages) => pages.map((each) => each.getAttribute("data-page")))).toEqual(["3"]);
      // ページ全体が、置く場所に収まる。
      const [area, sheet] = [await rectOf(".viewer .pdf"), await rectOf(".viewer .page")];
      expect(sheet.height).toBeLessThanOrEqual(area.height - 40 + 1);
      await page.keyboard.press("ArrowDown");
      await untilDrawn(4);
      await page.keyboard.press("+");
      await page.waitForFunction(`[...document.querySelectorAll(".viewer .hnum")].some((each) => each.textContent === "125%")`);
      await until(async () => (await rectOf(".viewer .page")).height > sheet.height * 1.2);
      await shoot("pc-pdf-pages");
      await page.keyboard.press("0");
      await until(async () => Math.abs((await rectOf(".viewer .page")).height - sheet.height) < 1);
    });

    test("PDF でないファイルと、パスワード付きの PDF は、わけを出す", async () => {
      core.layout.write(layoutWith("broken.pdf", "locked.pdf"));
      await openSpace(DEVICES.desktop);
      await page.waitForFunction(`document.querySelectorAll(".viewer .state .err").length === 2`);
      expect(await texts(".viewer .state .err")).toEqual([
        "Couldn't open it. Can't read it as a PDF. It's damaged or not a PDF.",
        "Couldn't open it. Password-protected PDFs can't be opened.",
      ]);
      expect(await texts(".viewer .state code")).toEqual([onDisk("broken.pdf"), onDisk("locked.pdf")]);
      expect(await texts(".viewer .state .btn")).toEqual(["Read again", "Read again"]);
      await shoot("pc-pdf-broken");
    });

    test("読んでいる間は進み具合と「やめる」を出す。やめたら、もう一度読める", async () => {
      core.layout.write(layoutWith("hundred.pdf"));
      holdingReads = true;
      await openSpace(DEVICES.desktop);
      await page.waitForSelector(".viewer .state progress");
      await until(() => held.length > 0);
      expect(await textOf(".viewer .state span")).toMatch(/^Reading 0 B \/ \d+ KB…$/);
      await page.locator(".viewer .state .btn").click();
      await page.waitForFunction(`document.querySelector(".viewer .state .err")?.textContent === "Stopped reading."`);
      release();
      await page.locator(".viewer .state .btn").click();
      await untilDrawn();
    });

    test("ファイルが書き換わったら、読み直す間も前のページを出したままにして、読めたら描き直す", { timeout: 40_000 }, async () => {
      writeFileSync(onDisk("growing.pdf"), makePdf(numbered(3)));
      core.layout.write(layoutWith("growing.pdf"));
      await openSpace(DEVICES.desktop);
      await untilDrawn();
      expect(await textOf(".viewer .head small")).toContain("3 pages");
      holdingReads = true;
      writeFileSync(onDisk("growing.pdf"), makePdf(numbered(5, { width: 842, height: 595 })));
      // 5 秒ごとに見に行くので、気づくまで待つ。
      await page.waitForFunction(`document.querySelector(".viewer .head small")?.textContent.includes("Reloading")`, { timeout: 15_000 });
      expect(await drawnPages()).toContain(1);
      await shoot("pc-pdf-refreshing");
      release();
      await page.waitForFunction(`document.querySelector(".viewer .head small")?.textContent.includes("5 pages")`);
      // 横向きのページに描き直した。
      await until(async () => {
        const { width, height } = await rectOf(".viewer .page");
        return width > height;
      });
      await untilDrawn();
    });
  });

  describe("iPhone", () => {
    test("下の帯がビューアーの操作に替わり、→ でめくれる。2 本の指で拡大しても、canvas は iPhone が描ける大きさまで", async () => {
      core.layout.write(layoutWith("hundred.pdf"));
      await openSpace(DEVICES.iphone);
      await page.waitForSelector(".terminals .tab:nth-child(2)");
      await tap(".terminals .tab:nth-child(2)");
      await untilDrawn();
      expect(await texts(".keys button")).toEqual(["←", "→", "Scroll", "Pages", "Fit"]);
      expect(await textOf(".viewer-keys .num")).toBe("1 / 100");
      await tap('.keys [aria-label="Next page"]');
      await page.waitForFunction(`document.querySelector(".viewer-keys .num")?.textContent === "2 / 100"`);
      await untilDrawn(2);
      await shoot("iphone-pdf");
      // 見えているあたりの 3 ページほどだけを描く。
      expect((await drawnPages()).length).toBeLessThanOrEqual(4);

      const before = await rectOf('.viewer .page[data-page="2"]');
      // ページの頭の色の帯と「Page 2」の字の間（上から 94 pt ほど。幅に合わせて 0.59 倍）を、2 本の指で広げる。
      const { x, y } = await rectOf('.viewer .page[data-page="2"]');
      const at = { x: x + 90, y: y + 56 };
      const cdp = await page.createCDPSession();
      const fingers = (spread: number) => [
        { x: at.x - spread / 2, y: at.y, id: 1 },
        { x: at.x + spread / 2, y: at.y, id: 2 },
      ];
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: fingers(20) });
      for (const spread of [50, 90, 130]) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: fingers(spread) });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await until(async () => (await rectOf('.viewer .page[data-page="2"]')).width > before.width * 3);
      expect(await page.evaluate("visualViewport.scale")).toBe(1);
      await until(async () => {
        const sizes = await page.$$eval(".viewer .page canvas", (canvases) => canvases.map((each) => (each as HTMLCanvasElement).width));
        return sizes.length > 0 && sizes.every((each) => each > before.width * 3 * 2);
      });
      const pixels = await page.$$eval(".viewer .page canvas", (canvases) => canvases.map((each) => (each as HTMLCanvasElement).width * (each as HTMLCanvasElement).height));
      expect(Math.max(...pixels)).toBeLessThanOrEqual(4096 * 4096);
      await shoot("iphone-pdf-pinch");
      await tap('.keys button[title="Fit to width"]');
      await until(async () => Math.abs((await rectOf('.viewer .page[data-page="2"]')).width - before.width) < 1);
    });

    test("端末に替えて PDF が見えなくなったら、書き換わったかを見に行くのをやめる", async () => {
      await openSpace(DEVICES.iphone);
      await page.waitForSelector(".terminals .tab:nth-child(2)");
      await tap(".terminals .tab:nth-child(2)");
      await untilDrawn();
      // 同じタブの端末に戻す。PDF は見えなくなるが、読んだものは持っておく。
      await tap(".terminals .tab:nth-child(1)");
      await page.waitForFunction('document.querySelector("section.slot.viewer") === null');
      execs.length = 0;
      // 5 秒ごとに見に行っていれば、この間に 1 度は見に行く。
      await new Promise((resolve) => setTimeout(resolve, 6_000));
      expect(statsOf("ja.pdf")).toBe(0);
    });

    test("読む途中は、帯に、読み終えると操作が出ることを出す", async () => {
      holdingReads = true;
      await openSpace(DEVICES.iphone);
      await page.waitForSelector(".terminals .tab:nth-child(2)");
      await tap(".terminals .tab:nth-child(2)");
      await page.waitForSelector(".viewer .state progress");
      expect(await textOf(".viewer-keys")).toBe("Controls appear once it's loaded");
    });
  });

  test("iPad では、見出しにボタンを並べ、ビューアーを押すと、下の帯も PDF の操作に替わる", async () => {
    core.layout.write(layoutWith("hundred.pdf"));
    await openSpace(DEVICES.ipad);
    await untilDrawn();
    await tap(".viewer .pdf");
    await until(async () => (await texts(".keys button")).includes("Scroll"));
    await shoot("ipad-pdf");
    expect(await texts(".keys button")).toEqual(["←", "→", "Scroll", "Pages", "Fit"]);
  });
});
