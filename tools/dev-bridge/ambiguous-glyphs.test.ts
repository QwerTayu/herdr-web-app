// East Asian Width が ambiguous の記号（①・℡ など）が、1 セルの中に収まって描かれることを
// headless の Chrome で確かめる。セルの数は変えないので、後ろの文字の位置は格子どおりのままになる。
// 画面を撮るときは、AMBIGUOUS_SHOTS に置き場所のフォルダを渡す。
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import puppeteer, { type Browser, type BrowserContext, type Page } from "puppeteer-core";
import { build } from "vite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import type { Terminal } from "../../src/protocol/index.ts";
import { type Attach, FakeFiles, FakeLayout, FakeSocket, terminal } from "../../src/web/test/fake-hub.ts";
import { type Bridge, builtPage, startBridge } from "./bridge.ts";
import { CHROME } from "./chrome.ts";
import type { Connect } from "./machines.ts";

const ROOT = join(import.meta.dirname, "../..");
/** ほかのテストが使う dist とは分ける。 */
const BUILT = "dist/ambiguous-glyphs-test";
const SHOTS = process.env.AMBIGUOUS_SHOTS;

/** 点を細かく測りたいので、ふつうの窓を 2 倍の細かさで出す。 */
const VIEWPORT = { width: 1280, height: 800, deviceScaleFactor: 2 };

const WORK_DIR = "/tmp/herdr-ambiguous";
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

/** 1 セルの記号を混ぜた行と、同じ桁を ASCII にした行。後ろの文字が同じ場所に来る。 */
const MIXED = "A①B②C③D";
const PLAIN = "AxBxCxD";
/** 字形の左右の端を測る行。それぞれ 1 文字だけ置き、ほかのセルは空にする。 */
const ONLY_AMBIGUOUS = "①";
const ONLY_TELEPHONE = "℡";
/** 2 セルの全角と絵文字は、縮めない。 */
const ONLY_WIDE = "表";
const ONLY_EMOJI = "😀";
const ONLY_ASCII = "W";

const LINES = [MIXED, PLAIN, ONLY_AMBIGUOUS, ONLY_TELEPHONE, ONLY_WIDE, ONLY_EMOJI, ONLY_ASCII];
const OUTPUT = `${LINES.join("\r\n")}\r\n$ `;

const core = { silent: false, refuseHello: null, terminals: [...TERMINALS], files: new FakeFiles(), layout: new FakeLayout() };

/** 画面がつないだ端末の大きさ。セルの幅を出すのに使う。 */
let attached: { readonly cols: number; readonly rows: number } | null = null;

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
        attached = { cols: attach.cols, rows: attach.rows };
        socket.event("size", attach.terminal, { cols: attach.cols, rows: attach.rows });
        attach.accept();
        socket.data(attach.channel, OUTPUT);
      }
    },
    end() {},
  };
};

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!existsSync(CHROME))("1 セルの記号が、セルの中に収まって描かれる", { timeout: 60_000 }, () => {
  let bridge: Bridge;
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let problems: string[];

  beforeAll(async () => {
    await build({ configFile: join(ROOT, "vite.config.ts"), root: join(ROOT, "src/web"), build: { outDir: join(ROOT, BUILT) }, logLevel: "warn" });
    bridge = await startBridge(0, { box }, () => builtPage(BUILT));
    browser = await puppeteer.launch({ executablePath: CHROME, headless: true });
    core.layout.write(LAYOUT);
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  }, 180_000);

  afterAll(async () => {
    await browser?.close();
    await bridge?.close();
  });

  beforeEach(async () => {
    problems = [];
    attached = null;
    context = await browser.createBrowserContext();
    page = await context.newPage();
    page.setDefaultTimeout(10_000);
    page.on("pageerror", (error) => problems.push(String(error)));
    await page.setViewport(VIEWPORT);
    await page.goto(bridge.url);
    await page.locator('[data-space="demo"]').click();
    await page.waitForFunction(`document.querySelector(".xterm-screen")?.textContent.includes(${JSON.stringify(ONLY_ASCII)})`);
    // 行の高さと幅が決まってから測る。
    await pause(250);
  });

  afterEach(async () => {
    await context?.close();
    expect(problems).toEqual([]);
  });

  /** 1 セルの幅（CSS px）。xterm は行の要素を「セルの幅 × 桁数」にする。 */
  async function cellWidth(): Promise<number> {
    const width = await page.evaluate('Number.parseFloat(document.querySelector(".xterm-rows > div").style.width)');
    if (typeof width !== "number" || !attached) throw new Error("端末の大きさが分からない");
    return width / attached.cols;
  }

  /** `text` で始まる行の囲み（CSS px）。 */
  async function rowBox(text: string): Promise<DOMRect> {
    const found = await page.evaluate((text) => {
      for (const row of document.querySelectorAll(".xterm-rows > div")) {
        if ((row.textContent ?? "").startsWith(text)) return row.getBoundingClientRect().toJSON() as DOMRect;
      }
      return null;
    }, text);
    if (!found) throw new Error(`${text} の行が画面にない`);
    return found;
  }

  /**
   * `text` で始まる行を撮り、地の色と違う点が、行の左から何 px めから何 px めまでにあるかを返す（CSS px）。
   * 字形そのものの左右の端で、送り幅ではない。
   */
  async function inkOf(text: string): Promise<{ readonly from: number; readonly to: number }> {
    const row = await rowBox(text);
    const clip = { x: Math.floor(row.x), y: Math.floor(row.y), width: Math.ceil(row.width), height: Math.ceil(row.height) };
    const shot = await page.screenshot({ clip, encoding: "base64" });
    const found = await page.evaluate(async (base64) => {
      // 画面の CSP は data: を取りに行かせないので、自分でバイト列に戻す。
      const bytes = Uint8Array.from(atob(base64), (letter) => letter.charCodeAt(0));
      const image = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
      const canvas = new OffscreenCanvas(image.width, image.height);
      const paper = canvas.getContext("2d");
      if (!paper) throw new Error("2d がない");
      paper.drawImage(image, 0, 0);
      const { data } = paper.getImageData(0, 0, image.width, image.height);
      const back = [data[0] ?? 0, data[1] ?? 0, data[2] ?? 0];
      let from = -1;
      let to = -1;
      for (let x = 0; x < image.width; x++) {
        for (let y = 0; y < image.height; y++) {
          const at = (y * image.width + x) * 4;
          const far = Math.abs((data[at] ?? 0) - (back[0] ?? 0)) + Math.abs((data[at + 1] ?? 0) - (back[1] ?? 0)) + Math.abs((data[at + 2] ?? 0) - (back[2] ?? 0));
          // うっすらした縁取りは数えない。
          if (far <= 24) continue;
          if (from < 0) from = x;
          to = x;
          break;
        }
      }
      return { from, to, width: image.width };
    }, shot);
    if (found.from < 0) throw new Error(`${text} の行に文字が描かれていない`);
    const scale = found.width / clip.width;
    return { from: found.from / scale, to: (found.to + 1) / scale };
  }

  /** `text` で始まる行の、`from` 文字めから `length` 文字ぶんの囲み（行の左からの px）。 */
  async function charBox(text: string, from: number, length: number): Promise<{ readonly left: number; readonly width: number }> {
    const row = await rowBox(text);
    const found = await page.evaluate(
      ({ text, from, length }) => {
        for (const row of document.querySelectorAll(".xterm-rows > div")) {
          if (!(row.textContent ?? "").startsWith(text)) continue;
          const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
          const range = document.createRange();
          let seen = 0;
          let started = false;
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const size = node.textContent?.length ?? 0;
            if (!started && seen + size > from) {
              range.setStart(node, from - seen);
              started = true;
            }
            if (started && seen + size >= from + length) {
              range.setEnd(node, from + length - seen);
              return range.getBoundingClientRect().toJSON() as DOMRect;
            }
            seen += size;
          }
        }
        return null;
      },
      { text, from, length },
    );
    if (!found) throw new Error(`${text} の ${from} 文字めがない`);
    return { left: found.x - row.x, width: found.width };
  }

  async function shoot(name: string): Promise<void> {
    if (!SHOTS) return;
    const row = await rowBox(MIXED);
    await page.screenshot({
      path: join(SHOTS, `${name}.png`),
      clip: { x: Math.floor(row.x), y: Math.floor(row.y), width: 260, height: Math.ceil(row.height) * LINES.length },
    });
  }

  test("ambiguous な記号の字形が、自分のセルの右端を越えない", async () => {
    await shoot("chrome-rows");
    const cell = await cellWidth();

    // ① と ℡ は、Menlo に字形がなく、全角（1em = 13px）の字形に落ちる。1 セルは約 7.8px しかない。
    for (const symbol of [ONLY_AMBIGUOUS, ONLY_TELEPHONE]) {
      const ink = await inkOf(symbol);
      expect(ink.from, `${symbol} の字形の左端`).toBeGreaterThanOrEqual(-0.5);
      expect(ink.to, `${symbol} の字形の右端 (セルの幅 ${cell.toFixed(2)}px)`).toBeLessThanOrEqual(cell + 0.5);
    }
  });

  test("記号を混ぜても、後ろの文字の位置と送り幅は、ASCII だけの行と同じ", async () => {
    const cell = await cellWidth();
    // MIXED の 7 文字と PLAIN の 7 文字は、どちらも 7 セル。
    for (const index of [0, 2, 4, 6]) {
      const mixed = await charBox(MIXED, index, 1);
      const plain = await charBox(PLAIN, index, 1);
      expect(mixed.left, `${MIXED} の ${index} 文字めの左`).toBeCloseTo(plain.left, 0);
      expect(mixed.left).toBeCloseTo(index * cell, 0);
    }
    // 記号そのものの送り幅も 1 セル。
    for (const index of [1, 3, 5]) {
      const symbol = await charBox(MIXED, index, 1);
      expect(symbol.width, `${MIXED} の ${index} 文字めの送り幅`).toBeCloseTo(cell, 0);
    }
  });

  test("2 セルの全角・絵文字・ASCII の字形は、縮めない", async () => {
    const cell = await cellWidth();
    // 全角と絵文字は 2 セルぶんの字形のまま。1.5 セルより広ければ、縮められていない。
    for (const wide of [ONLY_WIDE, ONLY_EMOJI]) {
      const ink = await inkOf(wide);
      expect(ink.to - ink.from, `${wide} の字形の幅`).toBeGreaterThan(cell * 1.5);
    }
    // ASCII は 1 セルに収まっていて、細くもならない。
    const ascii = await inkOf(ONLY_ASCII);
    expect(ascii.to).toBeLessThanOrEqual(cell + 0.5);
    expect(ascii.to - ascii.from).toBeGreaterThan(cell * 0.6);
  });
});
