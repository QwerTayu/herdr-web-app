// 指で使う画面の、端末の上での指の扱いを headless の Chrome で確かめる。
// 長押しで文字を選ぶ・つまみで広げる・Copy で写す、パスのタップで開き方の窓、なぞって遡る、
// 端末を触ってもソフトキーボードを出さない（帯のボタンだけが出す）。
// 画面を撮るときは、TOUCH_SELECT_SHOTS に置き場所のフォルダを渡す。
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import puppeteer, { type Browser, type BrowserContext, type Page, type Viewport } from "puppeteer-core";
import { build } from "vite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { Terminal } from "../../src/protocol/index.ts";
import { type Attach, type FakeExec, FakeFiles, FakeLayout, FakeSocket, terminal } from "../../src/web/test/fake-hub.ts";
import { type Bridge, builtPage, startBridge } from "./bridge.ts";
import { CHROME, DEVICES, FAKE_KEYBOARD } from "./chrome.ts";
import type { Connect } from "./machines.ts";

const ROOT = join(import.meta.dirname, "../..");
/** ほかのテストが使う dist とは分ける。 */
const BUILT = "dist/touch-select-test";
const SHOTS = process.env.TOUCH_SELECT_SHOTS;

const WORK_DIR = "/tmp/herdr-touch-select";
const TERMINALS: readonly Terminal[] = [
  terminal("t1", { title: "zsh", cwd: WORK_DIR }),
  terminal("t2", { title: "zsh2", cwd: WORK_DIR }),
];
const LAYOUT = {
  spaces: [
    {
      id: "demo",
      name: "demo",
      folder: WORK_DIR,
      tabs: [
        { id: "work", name: "work", root: { id: "p-t1", type: "block", content: { terminal: "t1" } } },
        { id: "other", name: "other", root: { id: "p-t2", type: "block", content: { terminal: "t2" } } },
      ],
    },
  ],
};

/** 遡れるだけの行と、選ぶ文、パスの行、日本語の文の中にパスがある行。 */
const FIRST_LINE = "line 1 top of history";
const WORDS_LINE = "select me here";
const PATH_LINE = "./main.rs";
const CJK_PATH_LINE = "- 表に書いてあった、守る人が知っておくべき点が、SECURITY.md";
/** `CJK_PATH_LINE` で、パスの前にある桁数。この行の ASCII 以外は、どれも 2 セルの全角。 */
const CJK_PATH_COLS = [...CJK_PATH_LINE.slice(0, CJK_PATH_LINE.indexOf("SECURITY.md"))].reduce(
  (cols, ch) => cols + ((ch.codePointAt(0) ?? 0) < 0x80 ? 1 : 2),
  0,
);
const OUTPUT = [
  `${FIRST_LINE}\r\n`,
  ...Array.from({ length: 60 }, (_unused, index) => `line ${index + 2} filler\r\n`),
  `${WORDS_LINE}\r\n`,
  `${PATH_LINE}\r\n`,
  `${CJK_PATH_LINE}\r\n`,
  "$ ",
].join("");

const okResult = (stdout: string) => ({
  result: { code: 0, signal: null, stdout: Buffer.from(stdout).toString("base64"), stderr: "", truncated: false, timed_out: false, ms: 1 },
});

const exec: FakeExec = async ({ argv }) => {
  const [program = "", ...args] = argv;
  if (program === "uname" && args[0] === "-s") return okResult("Darwin\n");
  if (program === "sh" && args[1] === 'printf %s "$HOME"') return okResult("/tmp/herdr-touch-home");
  // 開き方の窓は、出す前にパスがあるかを尋ねる。ふつうのファイルとして、大きさ・inode・更新時刻を返す。
  if (program === "sh" && args[1]?.includes('[ -d "$1" ]')) return okResult("29 7 1700000000\n");
  if (program === "open") return okResult("");
  return { error: { code: -32602, message: "denied", data: { kind: "invalid_params", hint: "" } } };
};

const core = { silent: false, refuseHello: null, terminals: [...TERMINALS], files: new FakeFiles(), layout: new FakeLayout(), exec };
const sockets: FakeSocket[] = [];
/** false の間、core は頼まれた大きさにしたと知らせない（遅い回線の、知らせが届くまでの間）。 */
let answersResize = true;

const box: Connect = (receive, closed) => {
  const socket = new FakeSocket("ws://core/ws/box", core);
  sockets.push(socket);
  socket.addEventListener("message", (event) => receive(new Uint8Array((event as MessageEvent).data)));
  socket.addEventListener("close", () => closed(1011));
  socket.open();
  const answered = new Set<Attach>();
  return {
    write(bytes) {
      const before = socket.frames.length;
      socket.send(bytes);
      for (const attach of socket.attaches) {
        if (answered.has(attach)) continue;
        answered.add(attach);
        socket.event("size", attach.terminal, { cols: attach.cols, rows: attach.rows });
        attach.accept();
        socket.data(attach.channel, OUTPUT);
      }
      // 本物の core と同じに、頼まれた大きさにしたと知らせる。
      for (const frame of socket.frames.slice(before)) {
        const attach = socket.attaches.find(({ channel }) => channel === frame.channel);
        if (frame.kind === "resize" && attach && answersResize) socket.event("size", attach.terminal, { cols: frame.cols, rows: frame.rows });
      }
    },
    end() {},
  };
};

const until = <T>(read: () => T) => vi.waitUntil(read, { timeout: 10_000 });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!existsSync(CHROME))("指で端末の文字を選ぶ", { timeout: 60_000 }, () => {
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
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
    await bridge?.close();
  });

  beforeEach(() => {
    sockets.length = 0;
    problems = [];
    answersResize = true;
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
    await page.evaluateOnNewDocument(`
      window.__copied = [];
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: async (text) => void window.__copied.push(text) },
      });
    `);
    await page.setViewport(viewport);
    if (viewport.hasTouch) await page.evaluateOnNewDocument(FAKE_KEYBOARD);
    await page.goto(bridge.url);
    await page.locator('[data-space="demo"]').click();
    await page.waitForFunction(`document.querySelector(".xterm-screen")?.textContent.includes(${JSON.stringify(PATH_LINE)})`);
    // 行の高さが決まってから座標を測る。
    await pause(150);
  }

  /** 端末に出ている `text` の、`index` 文字めの中心座標（px）。見えている行から探す。 */
  async function textPoint(text: string, index: number): Promise<{ x: number; y: number }> {
    const found = await page.evaluate(
      ({ text, index }) => {
        for (const row of document.querySelectorAll(".xterm-rows > div")) {
          const at = (row.textContent ?? "").indexOf(text);
          if (at < 0) continue;
          const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
          let seen = 0;
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const length = node.textContent?.length ?? 0;
            if (seen + length > at + index) {
              const range = document.createRange();
              range.setStart(node, at + index - seen);
              range.setEnd(node, at + index - seen + 1);
              const box = range.getBoundingClientRect();
              if (box.width > 0 && box.height > 0) return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
            }
            seen += length;
          }
        }
        return null;
      },
      { text, index },
    );
    if (!found) throw new Error(`${text} が画面にない`);
    return found;
  }

  /** 端末に出ている `text` の、`from` 文字めから `length` 文字ぶんの囲み（px）。見えている行から探す。 */
  async function textBox(text: string, from: number, length: number): Promise<DOMRect> {
    const found = await page.evaluate(
      ({ text, from, length }) => {
        for (const row of document.querySelectorAll(".xterm-rows > div")) {
          const at = (row.textContent ?? "").indexOf(text);
          if (at < 0) continue;
          const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
          const range = document.createRange();
          let seen = 0;
          let started = false;
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const size = node.textContent?.length ?? 0;
            if (!started && seen + size > at + from) {
              range.setStart(node, at + from - seen);
              started = true;
            }
            if (started && seen + size >= at + from + length) {
              range.setEnd(node, at + from + length - seen);
              const box = range.getBoundingClientRect();
              if (box.width > 0 && box.height > 0) return box.toJSON() as DOMRect;
              break;
            }
            seen += size;
          }
        }
        return null;
      },
      { text, from, length },
    );
    if (!found) throw new Error(`${text} が画面にない`);
    return found;
  }

  const copied = () => page.evaluate("window.__copied") as Promise<string[]>;
  const selectionRows = () => page.evaluate('document.querySelectorAll(".xterm-selection div").length') as Promise<number>;
  const underlines = () => page.evaluate('document.querySelectorAll(".term-touch .term-links i").length') as Promise<number>;
  const underlineBoxes = () =>
    page.evaluate('[...document.querySelectorAll(".term-touch .term-links i")].map((bar) => bar.getBoundingClientRect().toJSON())') as Promise<DOMRect[]>;
  const keyboardShown = () => page.evaluate(`document.querySelector('.keys [aria-label="Keyboard"]')?.getAttribute("aria-pressed")`);
  const typedTo = (channel: number) => sockets.flatMap((socket) => (socket.attaches.some((a) => a.channel === channel) ? [socket.typed(channel)] : []));
  const channelOf = () => sockets.flatMap((socket) => socket.attaches.map((attach) => attach.channel))[0] ?? 0;

  async function shoot(name: string): Promise<void> {
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) });
  }

  /** 長押し。離さずに、つかんだままの指を返す。 */
  async function longPress(x: number, y: number) {
    const finger = await page.touchscreen.touchStart(x, y);
    await pause(700);
    return finger;
  }

  /** 浮かぶ Copy を指で押す。 */
  async function tapCopy(): Promise<void> {
    const box = await page.$eval(".term-touch .term-copy", (node) => node.getBoundingClientRect().toJSON());
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  }

  /** 帯のボタンを押す。 */
  async function pressKey(label: string): Promise<void> {
    const box = await page.$eval(`.keys [aria-label="${label}"]`, (node) => node.getBoundingClientRect().toJSON());
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  }

  test("iPhone: 長押しで単語が選ばれ、つまみで広がり、Copy で写せる", async () => {
    await openPage(DEVICES.iphone);

    // 1. "select" の上を長押しすると、その単語だけが選ばれ、両端につまみと Copy が出る
    const word = await textPoint(WORDS_LINE, 2);
    const finger = await longPress(word.x, word.y);
    await until(async () => (await selectionRows()) > 0);
    await page.waitForSelector('.term-touch .term-grip[data-edge="from"]:not([hidden])');
    await page.waitForSelector('.term-touch .term-grip[data-edge="to"]:not([hidden])');
    await page.waitForSelector(".term-touch .term-copy:not([hidden])");
    await finger.end();
    await shoot("iphone-word-selected");

    await tapCopy();
    await until(async () => (await copied()).length === 1);
    expect(await copied()).toEqual(["select"]);
    // 写したら選択は消え、つまみも Copy も隠れる
    await until(async () => (await selectionRows()) === 0);
    expect(await page.$(".term-touch .term-copy:not([hidden])")).toBeNull();

    // 2. もう 1 度選び、「to」のつまみを行の終わりまで引くと、選択が広がる
    const again = await longPress(word.x, word.y);
    await until(async () => (await selectionRows()) > 0);
    await again.end();
    const grip = await page.$eval('.term-grip[data-edge="to"]', (node) => node.getBoundingClientRect().toJSON());
    const end = await textPoint(WORDS_LINE, WORDS_LINE.length - 1);
    const pull = await page.touchscreen.touchStart(grip.x + grip.width / 2, grip.y + grip.height / 2);
    for (const step of [0.35, 0.7, 1]) {
      await pull.move(grip.x + grip.width / 2 + (end.x - (grip.x + grip.width / 2)) * step, end.y);
      await pause(60);
    }
    await pull.end();
    await shoot("iphone-selection-extended");

    await tapCopy();
    await until(async () => (await copied()).length === 2);
    expect((await copied())[1]).toBe(WORDS_LINE);
  });

  test("iPhone: 2 本めの指で止めたあと、残った指を動かしても画面が飛ばない", async () => {
    await openPage(DEVICES.iphone);
    // いちばん下にいると、下向きの動きは何も起こさない。少し遡って、どちらにも動ける所にする。
    const screen = await page.$eval(".xterm-screen", (node) => node.getBoundingClientRect().toJSON());
    const middle = { x: screen.x + screen.width / 2, y: screen.y + screen.height / 2 };
    const swipe = await page.touchscreen.touchStart(middle.x, middle.y);
    for (let step = 1; step <= 4; step++) {
      await swipe.move(middle.x, middle.y + step * 20);
      await pause(40);
    }
    await swipe.end();
    await pause(150);
    const before = await page.evaluate('document.querySelector(".xterm-screen").textContent');

    // 画面の上に 1 本、下に 2 本めを置くと、どちらの指も「何もしない指」になる。
    const top = { x: middle.x, y: screen.y + screen.height * 0.15 };
    const bottom = { x: middle.x, y: screen.y + screen.height * 0.85 };
    const first = await page.touchscreen.touchStart(top.x, top.y);
    const second = await page.touchscreen.touchStart(bottom.x, bottom.y);
    await pause(60);
    await first.end();
    // 残った指を少し動かしても、前の指の場所から数えて画面が飛んではいけない。
    for (const step of [4, 8, 12]) {
      await second.move(bottom.x, bottom.y + step);
      await pause(60);
    }
    await second.end();
    expect(await page.evaluate('document.querySelector(".xterm-screen").textContent')).toBe(before);
  });

  test("iPhone: パスのタップで開き方の窓が出て、パス以外のタップでは何も出ない。どちらもキーボードは出ない", async () => {
    await openPage(DEVICES.iphone);
    expect(await keyboardShown()).toBe("false");

    // 1. パス以外をタップしても、小窓は出ず、ソフトキーボードも出ない
    const words = await textPoint(WORDS_LINE, 2);
    await page.touchscreen.tap(words.x, words.y);
    await pause(200);
    expect(await page.$(".dialog.open-choice")).toBeNull();
    expect(await keyboardShown()).toBe("false");
    expect(await page.$eval(".xterm-helper-textarea", (node) => (node as HTMLTextAreaElement).inputMode)).toBe("none");

    // 2. パスをタップすると、下からシートが出る。キーボードは出ない
    const path = await textPoint(PATH_LINE, 3);
    await page.touchscreen.tap(path.x, path.y);
    await page.waitForSelector(".dialog.open-choice.sheet .choice-option");
    expect(await keyboardShown()).toBe("false");
    await shoot("iphone-path-tap-sheet");
    await page.locator(".dialog.open-choice.sheet .actions button").click();
    await page.waitForFunction(() => document.querySelector(".dialog.open-choice") === null);
    expect(await keyboardShown()).toBe("false");

    // 3. パスの上の長押しは、ほかの文字と同じく選ぶ（小窓は出ない）
    const finger = await longPress(path.x, path.y);
    await until(async () => (await selectionRows()) > 0);
    await finger.end();
    expect(await page.$(".dialog.open-choice")).toBeNull();
    await tapCopy();
    await until(async () => (await copied()).length === 1);
    expect(await copied()).toEqual([PATH_LINE]);

    // 4. パスには下線が出ている
    expect(await underlines()).toBeGreaterThan(0);
  });

  test("iPhone: ソフトキーボードは帯のボタンだけが出し、出したあとは打った文字が端末に届く", async () => {
    await openPage(DEVICES.iphone);
    const channel = channelOf();

    await pressKey("Keyboard");
    await until(async () => (await keyboardShown()) === "true");
    expect(await page.$eval(".xterm-helper-textarea", (node) => (node as HTMLTextAreaElement).inputMode)).toBe("");
    await page.keyboard.type("ls");
    await until(() => typedTo(channel).some((text) => text.includes("ls")));

    // もう 1 度押すと、しまう
    await pressKey("Keyboard");
    await until(async () => (await keyboardShown()) === "false");
  });

  test("iPhone: キーボードを出したまま、入力欄に行って端末に戻っても、出たまま", async () => {
    await openPage(DEVICES.iphone);
    await pressKey("Keyboard");
    await until(async () => (await keyboardShown()) === "true");

    // 鉛筆（2 ページめ）で入力欄を開き、端末を触って戻る。キーボードは出たまま。
    await page.$eval('.keys [aria-label="Input"]', (node) => (node as HTMLButtonElement).click());
    await page.waitForSelector(".write textarea:focus");
    // 入力欄の分だけ低くなった大きさを core に伝え、合ったと知らされる。ほかの画面の大きさという知らせは残らない。
    await until(() => sockets.some((socket) => socket.frames.some((frame) => frame.kind === "resize")));
    await until(async () => (await page.$(".notices .notice")) === null);
    // 入力欄は端末の下側に重なるので、いちばん上の行を触る。
    const row = await page.$eval(".xterm-rows > div", (node) => node.getBoundingClientRect().toJSON());
    await page.touchscreen.tap(row.x + row.width / 4, row.y + row.height / 2);
    await until(async () => (await keyboardShown()) === "true");
    expect(await page.$eval(".xterm-helper-textarea", (node) => (node as HTMLTextAreaElement).inputMode)).toBe("");
    expect(await page.evaluate("document.activeElement?.className")).toBe("xterm-helper-textarea");

    // 別のタブの端末に替えても、出たまま。
    const tab = await page.$$eval(".tabs .tab", (nodes) => nodes.at(-1)?.getBoundingClientRect().toJSON());
    if (!tab) throw new Error("2 つめのタブがない");
    await page.touchscreen.tap(tab.x + tab.width / 2, tab.y + tab.height / 2);
    // 替えた先の端末に打てて、キーボードを出す許し（inputMode）も残る。
    await until(async () => (await page.evaluate("document.activeElement?.className")) === "xterm-helper-textarea");
    expect(await page.evaluate("document.activeElement?.inputMode")).toBe("");
  });

  test("iPhone: 出るのを待っている知らせの下の行を触っても、端末に戻る", async () => {
    await openPage(DEVICES.iphone);
    await pressKey("Keyboard");
    await until(async () => (await keyboardShown()) === "true");
    // 知らせ（.late）が、出るのを待っている間のまま止まるように、画面の動きを止める。
    const cdp = await page.createCDPSession();
    await cdp.send("Animation.enable");
    await cdp.send("Animation.setPlaybackRate", { playbackRate: 0 });

    // 入力欄を開くと端末が低くなり、新しい大きさが合ったと core が知らせるまで、端末の上に知らせが重なる。
    answersResize = false;
    await page.$eval('.keys [aria-label="Input"]', (node) => (node as HTMLButtonElement).click());
    await page.waitForSelector(".notices .notice.late");
    const row = await page.$eval(".xterm-rows > div", (node) => node.getBoundingClientRect().toJSON());
    await page.touchscreen.tap(row.x + row.width / 4, row.y + row.height / 2);
    await until(async () => (await keyboardShown()) === "true");
    expect(await page.evaluate("document.activeElement?.className")).toBe("xterm-helper-textarea");
  });

  test("iPhone: なぞると遡り、長押しのあとのなぞりは選択を広げる", async () => {
    await openPage(DEVICES.iphone);
    const onScreen = (text: string) => page.evaluate(`document.querySelector(".xterm-screen").textContent.includes(${JSON.stringify(text)})`);
    expect(await onScreen(FIRST_LINE)).toBe(false);

    // 1. ただのなぞりは遡る
    const screen = await page.$eval(".xterm-screen", (node) => node.getBoundingClientRect().toJSON());
    const middle = { x: screen.x + screen.width / 2, y: screen.y + screen.height / 2 };
    const swipe = await page.touchscreen.touchStart(middle.x, middle.y);
    for (let step = 1; step <= 8; step++) {
      await swipe.move(middle.x, middle.y + (screen.height / 8) * step * 0.9);
      await pause(40);
    }
    await swipe.end();
    await until(() => onScreen(FIRST_LINE));
    expect(await selectionRows()).toBe(0);
    await shoot("iphone-scrolled-back");

    // 2. 長押しのあとのなぞりは、遡らずに選択を広げる
    const word = await textPoint("line 3 filler", 0);
    const finger = await longPress(word.x, word.y);
    await until(async () => (await selectionRows()) > 0);
    const before = await page.evaluate('document.querySelector(".xterm-screen").textContent');
    for (let step = 1; step <= 4; step++) {
      await finger.move(word.x + step * 12, word.y);
      await pause(60);
    }
    await finger.end();
    expect(await page.evaluate('document.querySelector(".xterm-screen").textContent')).toBe(before);
    await tapCopy();
    await until(async () => (await copied()).length === 1);
    expect((await copied())[0]?.startsWith("line 3")).toBe(true);
  });

  test("PC: 修飾クリックで開き方の窓、ドラッグで選択。つまみ・Copy・下線は出ない", async () => {
    await openPage(DEVICES.desktop);

    // 1. ドラッグで選べる（xterm のいつもの選択）
    const from = await textPoint(WORDS_LINE, 0);
    const to = await textPoint(WORDS_LINE, WORDS_LINE.length - 1);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 8 });
    await page.mouse.up();
    await until(async () => (await selectionRows()) > 0);
    await shoot("pc-drag-selection");

    // 2. 指のための飾りは出ない
    expect(await underlines()).toBe(0);
    expect(await page.$(".term-touch .term-grip:not([hidden])")).toBeNull();
    expect(await page.$(".term-touch .term-copy:not([hidden])")).toBeNull();

    // 3. 選んだままの右クリックは、ブラウザのメニューに任せる（xterm が、選んだ文字を写せるようにする）
    const menu = await page.evaluate(`(() => {
      const screen = document.querySelector(".xterm-screen");
      return screen.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    })()`);
    expect(menu).toBe(true);

    // 4. 修飾なしのクリックでは小窓は出ず、修飾クリックで出る
    const path = await textPoint(PATH_LINE, 3);
    await page.mouse.click(path.x, path.y);
    await pause(200);
    expect(await page.$(".dialog.open-choice")).toBeNull();

    const modifier = process.platform === "darwin" ? "Meta" : "Control";
    await page.mouse.move(path.x, path.y);
    await page.keyboard.down(modifier);
    await page.mouse.click(path.x, path.y);
    await page.keyboard.up(modifier);
    await page.waitForSelector(".dialog.open-choice .choice-option");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.querySelector(".dialog.open-choice") === null);
  });

  test("iPad: 日本語の文の中のパスは、パスの部分だけに下線が引かれる", async () => {
    await openPage(DEVICES.ipad);
    // 行の左端と 1 セルの幅は、行頭の `-`（半角 1 セル）から測る。
    const head = await textBox(CJK_PATH_LINE, 0, 1);
    const cell = head.width;
    const middle = head.top + head.height / 2;

    // その行の下線は 1 本だけで、パスの桁（`SECURITY.md` の 11 セル）にぴったり重なる。
    const bars = (await underlineBoxes()).filter((bar) => bar.top < middle && bar.bottom > middle);
    expect(bars.length).toBe(1);
    expect(Math.abs((bars[0]?.left ?? 0) - (head.left + CJK_PATH_COLS * cell))).toBeLessThan(cell / 2);
    expect(Math.abs((bars[0]?.width ?? 0) - "SECURITY.md".length * cell)).toBeLessThan(cell / 2);
    await shoot("ipad-cjk-path-underline");

    const path = await textBox(CJK_PATH_LINE, CJK_PATH_LINE.indexOf("SECURITY.md"), "SECURITY.md".length);
    // 下線は、格子だけでなく、実際に描かれたパスの文字にも重なる。全角の約物（`、`）の送り幅を
    // ブラウザが詰めると、約物 1 つごとに約 0.8 セル、後ろの文字だけが右へずれる（`screen.css` の
    // `text-spacing-trim`）。この行の `、` は 2 つなので、詰められると 1.6 セルずれる。
    expect(Math.abs(path.left - (bars[0]?.left ?? 0))).toBeLessThan(cell / 4);

    // 下線のない日本語をタップしても窓は出ず、パスのタップでは出る。
    const sentence = await textPoint(CJK_PATH_LINE, 2);
    await page.touchscreen.tap(sentence.x, sentence.y);
    await pause(200);
    expect(await page.$(".dialog.open-choice")).toBeNull();
    await page.touchscreen.tap(path.left + path.width / 2, middle);
    await page.waitForSelector(".dialog.open-choice .choice-option");
  });

  test("iPad: Copy に指を当てている間に行が増えて、ボタンが動いても写せる", async () => {
    await openPage(DEVICES.ipad);
    const word = await textPoint(WORDS_LINE, 8);
    const finger = await longPress(word.x, word.y);
    await until(async () => (await selectionRows()) > 0);
    await finger.end();
    const box = await page.$eval(".term-touch .term-copy", (node) => node.getBoundingClientRect().toJSON());
    const tap = await page.touchscreen.touchStart(box.x + box.width / 2, box.y + box.height / 2);
    // agent が動いている間は、こうして画面が送られる。
    sockets.find((socket) => socket.attaches.length > 0)?.data(channelOf(), "\r\nnew 1\r\nnew 2\r\n$ ");
    await until(async () => (await page.$eval(".term-touch .term-copy", (node) => node.getBoundingClientRect().y)) < box.y);
    await tap.end();
    await until(async () => (await copied()).length === 1);
    expect(await copied()).toEqual(["me"]);
    await until(async () => (await selectionRows()) === 0);
  });

  test("iPad: 長押しで選び、Copy で写せる", async () => {
    await openPage(DEVICES.ipad);
    const word = await textPoint(WORDS_LINE, 8);
    const finger = await longPress(word.x, word.y);
    await until(async () => (await selectionRows()) > 0);
    await finger.end();
    await shoot("ipad-word-selected");
    await tapCopy();
    await until(async () => (await copied()).length === 1);
    expect(await copied()).toEqual(["me"]);
    expect(await keyboardShown()).toBe("false");
  });
});
