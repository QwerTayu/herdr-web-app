// Herdr アプリの mod の場所（ビューアー）を、headless の Chrome で開いて確かめる。
// 偽の core は、machine.exec を、このマシンの一時のフォルダの中だけで本物の sh と dd に動かさせる。
// 画面を撮るときは、VIEWER_SHOTS に置き場所のフォルダを渡す。
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, truncateSync, writeFileSync } from "node:fs";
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
import { EVIL_SVG, HTML_NOT_IMAGE, makePng, PLAIN_SVG, UNREADABLE_HEIC } from "./sample-files.ts";

const ROOT = join(import.meta.dirname, "../..");
/** ほかのテストが使う dist とは分ける。 */
const BUILT = "dist/viewers-test";
const SHOTS = process.env.VIEWER_SHOTS;

/** マシンのファイルを置く、一時のフォルダ。 */
const DISK = realpathSync(mkdtempSync(join(tmpdir(), "herdr-viewers-")));
const onDisk = (name: string) => join(DISK, name);

const block = (address: string, rest: object = {}) => ({ id: `p-${address}`, type: "block", content: { terminal: address }, ...rest });
const viewer = (id: string, mod: string, props?: object) => ({ id, type: "block", content: { mod, ...(props ? { props } : {}) } });
const image = (id: string, name: string) => viewer(id, "image-view", { file: onDisk(name) });

const TERMINALS: readonly Terminal[] = [terminal("t1", { title: "claude" }), terminal("t2", { title: "server" })];
/** 左に端末、右に画像。アプリの imgview で開いた形。 */
const layoutWith = (...images: object[]) => ({
  spaces: [
    {
      id: "demo",
      name: "demo",
      tabs: [
        { id: "work", name: "work", root: { type: "row", children: [block("t1", { size: { weight: 0.55 } }), ...images.map((each) => ({ ...each, size: { weight: 0.45 } }))] } },
        { id: "graph", root: viewer("g", "git-graph") },
        { id: "palette", root: viewer("m", "md-preview") },
        { id: "logs", name: "logs", root: block("t2") },
      ],
    },
  ],
});

/** 1 回に、この数だけ答えて、あとは止める。null なら止めない。 */
let answering: number | null = null;
let heldExecs: (() => void)[] = [];
const execs: { readonly argv: readonly string[]; readonly on?: string }[] = [];
/** かたまりを読んだ exec。 */
const pieces = () => execs.filter(({ argv }) => argv[2]?.includes("exec dd"));

/** 出力を上限で切る包み。中の argv を見るときは、これを外す。 */
const WRAPPER = capped([]);
const inside = (argv: readonly string[]): readonly string[] =>
  WRAPPER.every((word, at) => argv[at] === word) ? argv.slice(WRAPPER.length) : argv;

/** 一時のフォルダの中のファイルを読む、決まった形のコマンド（sh -c <文> sh <パス> ...）だけを、本物の sh で動かす。 */
const exec: FakeExec = async (params) => {
  execs.push(params);
  const [program = "", ...args] = inside(params.argv);
  const path = args[3] ?? "";
  const isOnDisk = path === DISK || path.startsWith(`${DISK}/`);
  if (program !== "sh" || !isOnDisk) return { error: { code: -32602, message: "動かさない", data: { kind: "invalid_params", hint: "" } } };
  if (answering !== null) {
    if (answering === 0) await new Promise<void>((resolve) => heldExecs.push(resolve));
    else answering--;
  }
  // 包みも本物の sh で動かして、切り方と終了コードの受け渡しごと確かめる。
  const [outer = "", ...outerArgs] = params.argv;
  const ran = spawnSync(outer, outerArgs);
  const result = { code: ran.status, signal: null, stdout: ran.stdout.toString("base64"), stderr: ran.stderr.toString("base64"), truncated: false, timed_out: false, ms: 1 };
  return { result };
};

const core = { silent: false, refuseHello: null, terminals: [...TERMINALS], files: new FakeFiles(), layout: new FakeLayout(), exec };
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

const until = <T>(read: () => T) => vi.waitUntil(read, { timeout: 10_000 });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 色の帯の絵。 */
const stripes = (width: number, height: number, hue: number) =>
  makePng(width, height, (x, y) => [(x * 255) / width, (y * 255) / height, hue, 255]);

describe.skipIf(!existsSync(CHROME))("ビューアー", { timeout: 30_000 }, () => {
  let bridge: Bridge;
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let problems: string[];

  beforeAll(async () => {
    await build({ configFile: join(ROOT, "vite.config.ts"), root: join(ROOT, "src/web"), build: { outDir: join(ROOT, BUILT) }, logLevel: "warn" });
    bridge = await startBridge(0, { box }, () => builtPage(BUILT));
    browser = await puppeteer.launch({ executablePath: CHROME, headless: true });
    mkdirSync(onDisk("shots"));
    writeFileSync(onDisk("shots/a.png"), stripes(600, 400, 40));
    writeFileSync(onDisk("shots/b.png"), stripes(300, 500, 200));
    writeFileSync(onDisk("shots/notes.md"), "# メモ\n");
    writeFileSync(onDisk("large.png"), stripes(1600, 1200, 120));
    writeFileSync(onDisk("big.png"), "");
    truncateSync(onDisk("big.png"), 64 * 1024 * 1024 + 1);
    writeFileSync(onDisk("photo.heic"), UNREADABLE_HEIC);
    // 前後に移る一覧を shots と分けるため、別のフォルダに置く。
    mkdirSync(onDisk("odd"));
    writeFileSync(onDisk("odd/bomb.svg"), EVIL_SVG);
    writeFileSync(onDisk("odd/plain.svg"), PLAIN_SVG);
    writeFileSync(onDisk("odd/page.png"), HTML_NOT_IMAGE);
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await bridge?.close();
    rmSync(DISK, { recursive: true, force: true });
  });

  beforeEach(() => {
    core.silent = false;
    core.layout.write(layoutWith(image("photo", "shots/a.png")));
    answering = null;
    heldExecs = [];
    execs.length = 0;
    problems = [];
  });

  afterEach(async () => {
    release();
    await context.close();
    expect(problems).toEqual([]);
  });

  function release(): void {
    answering = null;
    for (const resolve of heldExecs.splice(0)) resolve();
  }

  async function openPage(viewport: Viewport): Promise<void> {
    context = await browser.createBrowserContext();
    page = await context.newPage();
    page.setDefaultTimeout(10_000);
    page.on("pageerror", (error) => problems.push(String(error)));
    await page.exposeFunction("reportViolation", (what: string) => {
      // SVG を無害化する DOMPurify の中の DOMParser が、悪い SVG の on* 属性を見つけて出すもの。
      // スクリプトは動かず、on* 属性も DOMPurify が落とすので、この種類だけは出てよい。
      if (what.startsWith("script-src-attr")) return;
      problems.push(`CSP: ${what}`);
    });
    await page.evaluateOnNewDocument(
      'addEventListener("securitypolicyviolation", (event) => reportViolation(`${event.violatedDirective} ${event.blockedURI}`))',
    );
    await page.setViewport(viewport);
    if (viewport.hasTouch) await page.evaluateOnNewDocument(FAKE_KEYBOARD);
    await page.goto(bridge.url);
  }

  async function openSpace(viewport: Viewport): Promise<void> {
    await openPage(viewport);
    await page.locator('[data-space="demo"]').click();
    await untilShown("claude");
  }

  const slotOf = (title: string) => `.slot[aria-label="${title}"]`;
  const untilShown = (title: string) =>
    page.waitForFunction(`document.querySelector(${JSON.stringify(`${slotOf(title)} .xterm-screen`)})?.textContent.includes("$")`);
  const untilDrawn = (selector = ".viewer") =>
    page.waitForFunction(`document.querySelector(${JSON.stringify(`${selector} .canvas img`)})?.style.width.endsWith("px")`);
  const attachOf = (address: string) => until(() => line.attaches.findLast((attach) => attach.terminal === address));
  const typed = async (address: string) => line.typed((await attachOf(address)).channel);
  /** 端末の大きさと、打っていることを伝えたフレーム。 */
  const acts = (address: string) =>
    line.attaches
      .filter(({ terminal }) => terminal === address)
      .flatMap(({ channel }) => line.frames.filter((frame) => frame.channel === channel && ["data", "resize", "focus"].includes(frame.kind)))
      .map(({ kind }) => kind);
  const rectOf = (selector: string) =>
    page.$eval(selector, (node) => node.getBoundingClientRect().toJSON() as Record<"x" | "y" | "width" | "height", number>);
  const center = async (selector: string) => {
    const { x, y, width, height } = await rectOf(selector);
    return [x + width / 2, y + height / 2] as const;
  };
  const tap = async (selector: string) => page.touchscreen.tap(...(await center(selector)));
  const active = () => page.$$eval('[data-active="true"]', (slots) => slots.map((slot) => slot.getAttribute("aria-label")));
  const textOf = (selector: string) => page.$eval(selector, (node) => (node as unknown as { innerText: string }).innerText);
  const texts = (selector: string) => page.$$eval(selector, (nodes) => nodes.map((node) => (node as unknown as { innerText: string }).innerText));
  const shoot = async (name: string) => {
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) as `${string}.png` });
  };

  describe("PC", () => {
    test("分割の中の画像を、端末と同じ枠に収めて出す。端末が打つ先のままで、画像を読んでも、端末の大きさは変えない", async () => {
      await openSpace(DEVICES.desktop);
      await untilDrawn();
      await shoot("pc-split");
      expect(await texts(".slot .head .name")).toEqual(["claude", "a.png"]);
      expect(await textOf(".viewer .head small")).toBe(`${join(DISK, "shots")}　600 x 400　${Math.round(stripes(600, 400, 40).length / 1024)} KB`);
      expect(await textOf(".viewer .hnum")).toBe("1 / 2");
      // 余白を残して、等倍より大きくせずに収める。
      const [picture, img] = [await rectOf(".viewer .picture"), await rectOf(".viewer img")];
      expect(img.width).toBeLessThanOrEqual(Math.min(600, picture.width - 32) + 0.5);
      expect(img.width / img.height).toBeCloseTo(1.5, 1);
      expect(await active()).toEqual(["claude"]);
      // 見える端末は 1 つなので、開いたときに、人がその端末を選んだのと同じになる。そのあとは何も伝えない。
      await pause(200);
      expect([line.attaches.map(({ terminal, resumed }) => [terminal, resumed]), acts("t1")]).toEqual([[["t1", false]], ["focus"]]);
      await page.keyboard.type("ls");
      await until(async () => (await typed("t1")) === "ls");
      // 分けて読む。外のホストには何も取りに行かない（CSP が止めれば problems に入る）。
      expect(pieces().length).toBeGreaterThan(0);
    });

    test("押すと打つ先がビューアーに移り、打った文字は端末に入らない。← → で前後の画像、1 で 1:1、0 で収める。端末を押すと戻る", async () => {
      await openSpace(DEVICES.desktop);
      await untilDrawn();
      const before = acts("t1");
      await page.locator(".viewer .picture").click();
      await until(async () => (await active()).join() === "a.png");
      expect(await page.$eval(".foot", (foot) => foot.textContent)).toContain("Typing to: a.png (viewer)");
      await page.keyboard.type("q");
      await page.keyboard.press("ArrowRight");
      await page.waitForFunction(`document.querySelector(".viewer .head .name")?.textContent === "b.png"`);
      await untilDrawn();
      expect(await textOf(".viewer .hnum")).toBe("2 / 2");
      await page.keyboard.press("1");
      await page.waitForSelector('.viewer .hb[aria-pressed="true"]:nth-last-child(1)');
      expect(await rectOf(".viewer img")).toMatchObject({ width: 300, height: 500 });
      await page.keyboard.press("0");
      await page.waitForFunction(`document.querySelector(".viewer .hb[aria-pressed=true]")?.textContent === "Fit"`);
      expect(await typed("t1")).toBe("");
      // 端末からフォーカスが外れたことだけを伝え、大きさは変えない。
      expect(acts("t1").slice(before.length)).toEqual(["focus"]);

      await page.locator(`${slotOf("claude")} .xterm-screen`).click();
      await until(async () => (await active()).join() === "claude");
      await page.keyboard.type("pwd");
      await until(async () => (await typed("t1")) === "pwd");
      expect(acts("t1")).not.toContain("resize");
    });

    test("拡大ボタンでビューアーだけになり、もう 1 度押すと戻る", async () => {
      await openSpace(DEVICES.desktop);
      await untilDrawn();
      await page.locator('.viewer [aria-label="Maximize pane"]').click();
      await until(async () => (await page.$$(".slot")).length === 1);
      await untilDrawn();
      expect(await active()).toEqual(["a.png"]);
      await page.locator('.viewer [aria-label="Restore layout"]').click();
      await until(async () => (await page.$$(".slot")).length === 2);
    });

    test("Ctrl を押しながらホイールを回すと、指した点を中心に拡大する", async () => {
      core.layout.write(layoutWith(image("photo", "large.png")));
      await openSpace(DEVICES.desktop);
      await untilDrawn();
      const before = await rectOf(".viewer img");
      const [x, y] = await center(".viewer .picture");
      await page.mouse.move(x, y);
      await page.keyboard.down("Control");
      await page.mouse.wheel({ deltaY: -50 });
      await page.keyboard.up("Control");
      await until(async () => (await rectOf(".viewer img")).width > before.width * 1.1);
      // 真ん中を指したので、画像の真ん中は、まだ真ん中にある。
      const after = await rectOf(".viewer img");
      expect(after.x + after.width / 2).toBeCloseTo(x, -1);
    });

    test("64 MB を超えるファイルは、中身を読まずに、わけを出す", async () => {
      core.layout.write(layoutWith(image("photo", "big.png")));
      await openSpace(DEVICES.desktop);
      await page.waitForSelector(".viewer .state .err");
      expect(await textOf(".viewer .state .err")).toBe("Couldn't read it. Over 64 MB, so it won't be read.");
      expect(pieces()).toEqual([]);
      await shoot("pc-too-big");
    });

    test("ないファイルと、このブラウザで描けない画像は、わけを出す。もう一度読める", async () => {
      core.layout.write(layoutWith(image("photo", "gone.png"), image("heic", "photo.heic")));
      await openSpace(DEVICES.desktop);
      await page.waitForFunction(`document.querySelectorAll(".viewer .state .err").length === 2`);
      expect(await texts(".viewer .state .err")).toEqual(["Couldn't read it. The file doesn't exist.", "This image format can't be shown in this browser."]);
      expect(await textOf(".viewer .state code")).toBe(onDisk("gone.png"));
      writeFileSync(onDisk("gone.png"), stripes(40, 30, 0));
      await page.locator(".viewer .state .btn").click();
      await untilDrawn(`.viewer[data-viewer="photo"]`);
      rmSync(onDisk("gone.png"));
    });

    test("SVG は無害にしてから描き、画像でない中身は断る", async () => {
      core.layout.write(layoutWith(image("bomb", "odd/bomb.svg"), image("plain", "odd/plain.svg"), image("page", "odd/page.png")));
      await openSpace(DEVICES.desktop);
      await untilDrawn('.viewer[data-viewer="bomb"]');
      await untilDrawn('.viewer[data-viewer="plain"]');
      await page.waitForSelector('.viewer[data-viewer="page"] .state .err');

      // 色と図形だけの SVG は、これまでどおり描ける。画像でない中身は、blob にせず断る。
      expect(await textOf('.viewer[data-viewer="page"] .state .err')).toBe("Couldn't read it. It isn't an image.");
      const drawn = (await page.evaluate(`(() => {
        const sizeOf = (id) => {
          const img = document.querySelector(\`.viewer[data-viewer="\${id}"] .canvas img\`);
          return { blob: img.src.startsWith("blob:"), width: img.naturalWidth, height: img.naturalHeight };
        };
        return { bomb: sizeOf("bomb"), plain: sizeOf("plain"), pwned: window.__pwned ?? null };
      })()`)) as { bomb: object; plain: object; pwned: unknown };
      expect(drawn).toEqual({
        bomb: { blob: true, width: 120, height: 80 },
        plain: { blob: true, width: 90, height: 60 },
        pwned: null,
      });

      // 人が画像を新しいタブで開くと、画面と同じ origin の文書になる。そこに危ないものが残っていない。
      const blobUrl = await page.$eval('.viewer[data-viewer="bomb"] .canvas img', (node) => (node as HTMLImageElement).src);
      const tab = await context.newPage();
      await tab.goto(blobUrl);
      const asDocument = (await tab.evaluate(
        "({ markup: document.documentElement.outerHTML, pwned: window.__pwned ?? null, root: document.documentElement.localName })",
      )) as { markup: string; pwned: unknown; root: string };
      await tab.close();

      expect(asDocument.pwned).toBeNull();
      expect(asDocument.root).toBe("svg");
      for (const gone of ["<script", "IN_SVG_SCRIPT", "onload", "IN_SVG_ONLOAD", "foreignObject", "IN_FOREIGN_OBJECT", "@import", "evil.example.com"]) {
        expect(asDocument.markup).not.toContain(gone);
      }
      // 絵そのものは残っている。
      expect(asDocument.markup).toContain("circle");
      await shoot("pc-svg");
    });

    test("読んでいる間は進み具合と「やめる」を出す。やめたら、もう一度読める", async () => {
      core.layout.write(layoutWith(image("photo", "large.png")));
      answering = 3;
      await openSpace(DEVICES.desktop);
      await page.waitForSelector(".viewer .state progress");
      await until(() => heldExecs.length > 0);
      expect(await textOf(".viewer .state span")).toMatch(/^Reading \d+ KB \/ \d+ KB…$/);
      await shoot("pc-reading");
      await page.locator(".viewer .state .btn").click();
      await page.waitForFunction(`document.querySelector(".viewer .state .err")?.textContent === "Stopped reading."`);
      release();
      await page.locator(".viewer .state .btn").click();
      await untilDrawn();
    });

    test("読む途中で切れても、つなぎ直したら初めから読み直す。端末にもつなぎ直す", async () => {
      core.layout.write(layoutWith(image("photo", "large.png")));
      answering = 2;
      await openSpace(DEVICES.desktop);
      await until(() => heldExecs.length > 0);
      const before = line;
      bridge.dropAll();
      await until(() => line !== before);
      release();
      await untilDrawn();
      await untilShown("claude");
    });

    test("mod だけのタブは、ファイルか mod の名前で出し、mod の絵を付ける。ファイルが決まっていなければ、そう出す", async () => {
      await openSpace(DEVICES.desktop);
      expect(await texts(".top .tabs .tab .name")).toEqual(["work", "Git Graph", "Markdown", "logs"]);
      expect(await page.$$eval(".top .tab", (tabs) => tabs.map((tab) => tab.querySelector(".viewer") !== null))).toEqual([false, true, true, false]);
      await page.locator(".top .tab:nth-child(3)").click();
      await page.waitForSelector(".viewer .state");
      expect(await textOf(".viewer .state")).toBe("Opened from the command palette, so the layout doesn't record which file it is.");
      expect(await active()).toEqual(["Markdown"]);
      await page.locator(".top .tab:nth-child(2)").click();
      // git-graph は中身を持つ（git-graph.test.ts）。この偽の core は git を動かさないので、読めなかったと出す。
      await page.waitForFunction(`document.querySelector(".viewer .state .err")?.textContent === "git couldn't read it."`);
      await shoot("pc-git-graph");
    });
  });

  describe("iPhone", () => {
    const keysOf = () => texts(".keys button");

    test("端末の段に、mod の絵を付けてビューアーも並べる。押すとビューアーだけを見せ、下の帯がビューアーの操作に替わる", async () => {
      await openSpace(DEVICES.iphone);
      expect(await texts(".terminals .tab .name")).toEqual(["claude", "a.png"]);
      expect(await page.$$eval(".terminals .tab", (tabs) => tabs.map((tab) => [tab.querySelector(".viewer") !== null, tab.querySelector(".mark") !== null]))).toEqual([
        [false, false],
        [true, false],
      ]);
      const terminalKeys = await rectOf(".keys");
      await tap(".terminals .tab:nth-child(2)");
      await untilDrawn();
      await shoot("iphone-viewer");
      expect(await page.$$eval(".slot", (slots) => slots.map((slot) => slot.getAttribute("aria-label")))).toEqual(["a.png"]);
      expect(await keysOf()).toEqual(["←", "→", "−", "+", "Fit", "1:1"]);
      expect(await textOf(".viewer-keys .num")).toBe("1 / 2");
      // 端末の帯と同じ高さなので、画面の高さは変わらない。
      expect(await rectOf(".keys")).toEqual(terminalKeys);
      // ビューアーを押しても、ソフトキーボードは出ない。
      expect(await page.evaluate("document.activeElement.tagName")).not.toBe("TEXTAREA");

      const fitted = await rectOf(".viewer img");
      await tap('.keys [aria-label="Zoom in"]');
      await until(async () => (await rectOf(".viewer img")).width > fitted.width * 1.2);
      await tap('.keys [aria-label="Zoom out"]');
      await until(async () => Math.abs((await rectOf(".viewer img")).width - fitted.width) < 1);

      await tap('.keys [aria-label="Next image"]');
      await page.waitForFunction(`document.querySelector(".terminals [aria-current=true] .name")?.textContent === "a.png"`);
      await page.waitForFunction(`document.querySelector(".viewer-keys .num")?.textContent === "2 / 2"`);
      await tap(".terminals .tab:nth-child(1)");
      await untilShown("claude");
      expect(await keysOf()).toContain("Esc");
    });

    test("2 本の指で拡大すると、収めるから外れて大きくなる。「収める」で戻る", async () => {
      core.layout.write(layoutWith(image("photo", "large.png")));
      await openSpace(DEVICES.iphone);
      await tap(".terminals .tab:nth-child(2)");
      await untilDrawn();
      const before = await rectOf(".viewer img");
      const [x, y] = await center(".viewer .picture");
      const cdp = await page.createCDPSession();
      const fingers = (spread: number) => [
        { x: x - spread, y, id: 1 },
        { x: x + spread, y, id: 2 },
      ];
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: fingers(20) });
      for (const spread of [40, 60, 80]) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: fingers(spread) });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await until(async () => (await rectOf(".viewer img")).width > before.width * 3);
      expect(await page.$eval('.keys [aria-pressed="true"]', (button) => button.textContent).catch(() => null)).toBeNull();
      // ページは拡大していない。
      expect(await page.evaluate("visualViewport.scale")).toBe(1);
      await shoot("iphone-pinch");
      await tap('.keys button:nth-last-child(2)');
      await until(async () => Math.abs((await rectOf(".viewer img")).width - before.width) < 1);
    });

    test("読む途中は、帯に、読み終えると操作が出ることを出す", async () => {
      answering = 1;
      await openSpace(DEVICES.iphone);
      await tap(".terminals .tab:nth-child(2)");
      await page.waitForSelector(".viewer .state progress");
      expect(await textOf(".viewer-keys")).toBe("Controls appear once it's loaded");
    });

    test.each([
      ["読めなかった", "gone.png", false],
      ["このブラウザで描けない", "photo.heic", false],
      ["読むのをやめた", "shots/a.png", true],
    ])("%s画像では、帯に、読み終えると操作が出るとは出さない", async (_, name, stops) => {
      core.layout.write(layoutWith(image("photo", name)));
      if (stops) answering = 1;
      await openSpace(DEVICES.iphone);
      await tap(".terminals .tab:nth-child(2)");
      if (stops) {
        await page.waitForSelector(".viewer .state progress");
        await tap(".viewer .state .btn");
      }
      await page.waitForSelector(".viewer .state .err");
      expect(await textOf(".viewer-keys")).not.toContain("Controls appear");
    });
  });

  test("iPad では、見出しにボタンを並べ、ビューアーを押すと、下の帯もビューアーの操作に替わる", async () => {
    await openSpace(DEVICES.ipad);
    await untilDrawn();
    await tap(".viewer .picture");
    await until(async () => (await active()).join() === "a.png");
    expect(await texts(".keys button")).toEqual(["←", "→", "−", "+", "Fit", "1:1"]);
    await shoot("ipad-viewer");
    await tap(`${slotOf("claude")} .xterm-screen`);
    await until(async () => (await active()).join() === "claude");
    expect(await texts(".keys button")).toContain("Esc");
    await pause(100);
  });
});
