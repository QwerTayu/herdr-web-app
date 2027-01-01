// Herdr アプリの space・タブ・分割を写した画面を、headless の Chrome で開き、偽の core につないで確かめる。
// 端末を 1 つだけ開いたときのことは page.test.ts。
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import puppeteer, { type Browser, type BrowserContext, type CDPSession, type Page, type Viewport } from "puppeteer-core";
import { build } from "vite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { Terminal } from "../../src/protocol/index.ts";
import { type Attach, type ExecCall, FakeExecs, FakeFiles, FakeLayout, FakeSocket, terminal } from "../../src/web/test/fake-hub.ts";
import { type Bridge, builtPage, startBridge } from "./bridge.ts";
import { CHROME, DEVICES, FAKE_KEYBOARD, REPORT_VIOLATIONS, dropFiles, traceFinger } from "./chrome.ts";
import type { Connect } from "./machines.ts";

const ROOT = join(import.meta.dirname, "../..");
/** dist/web と dist/page-test は、同時に動くほかのテストが使う。 */
const BUILT = "dist/splits-test";

/** 状態を伝えているエージェント。`app` は名乗った名前。 */
const agent = (address: string, state: string, app: string, fields: Partial<Terminal> = {}) =>
  terminal(address, { status: { state, msg: "", app }, cwd: "/home/me/code/app", ...fields });
/** いま前で `argv` が動いている。 */
const runs = (...argv: string[]): Partial<Terminal> => ({ foreground: { name: argv[0] ?? "", argv, cwd: "/home/user" } });
const block = (address: string, rest: object = {}) => ({ id: `p-${address}`, type: "block", content: { terminal: address }, ...rest });
const tab = (id: string, root: object) => ({ id, name: id, root });

const TERMINALS = [
  agent("t1", "blocked", "codex", { title: "直す" }),
  terminal("t2", { title: "test" }),
  terminal("t3", { title: "server", ...runs("node", "/home/user/app/node_modules/.bin/vite") }),
  agent("t4", "working", "antigravity", { title: "書く" }),
  terminal("loose", { title: "どこにもない", ...runs("my-tool") }),
];
/** t1 が左の 3/5、右の上に t2、下に t3。 */
const SPLIT = {
  type: "row",
  children: [
    block("t1", { size: { weight: 3 } }),
    { type: "column", size: { weight: 2 }, children: [block("t2"), block("t3")] },
  ],
};
const LAYOUT = {
  spaces: [
    { id: "web", name: "web", tabs: [tab("dev", SPLIT), tab("logs", block("t4"))] },
    { id: "notes", name: "├── notes", tabs: [tab("draft", { type: "row", children: [block("t4"), { id: "m", type: "block", content: { mod: "md-preview" } }] })] },
  ],
};

const core = { silent: false, refuseHello: null, terminals: TERMINALS, files: new FakeFiles(), layout: new FakeLayout(), exec: new FakeExecs() };
/** 画面と core の、今の接続。 */
let line: FakeSocket;
/** ほかの画面が使っている端末の大きさ。人がこの画面で選ぶまで、変わらない。 */
let elsewhere: Readonly<Record<string, { cols: number; rows: number }>> = {};

const box: Connect = (receive, closed) => {
  const socket = new FakeSocket("ws://core/ws/box", core);
  socket.addEventListener("message", (event) => receive(new Uint8Array((event as MessageEvent).data)));
  socket.addEventListener("close", () => closed(1011));
  socket.open();
  line = socket;
  /** 本物の core と同じに、つないだ端末の初めの画面を送り、頼まれた大きさにしたと知らせる。 */
  const answered = new Set<Attach>();
  return {
    write(bytes) {
      const before = socket.frames.length;
      socket.send(bytes);
      for (const attach of socket.attaches) {
        if (answered.has(attach)) continue;
        answered.add(attach);
        const { cols, rows } = (attach.resumed && elsewhere[attach.terminal]) || attach;
        socket.event("size", attach.terminal, { cols, rows });
        attach.accept({ cols, rows });
        socket.data(attach.channel, `${attach.terminal}$ `);
      }
      for (const frame of socket.frames.slice(before)) {
        const attach = socket.attaches.find(({ channel }) => channel === frame.channel);
        if (frame.kind === "resize" && attach) socket.event("size", attach.terminal, { cols: frame.cols, rows: frame.rows });
      }
    },
    end() {},
  };
};

const until = <T>(read: () => T) => vi.waitUntil(read, { timeout: 10_000 });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!existsSync(CHROME))("分割を写した画面", { timeout: 30_000 }, () => {
  let bridge: Bridge;
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let problems: string[];

  beforeAll(async () => {
    await build({
      configFile: join(ROOT, "vite.config.ts"),
      root: join(ROOT, "src/web"),
      build: { outDir: join(ROOT, BUILT) },
      logLevel: "warn",
    });
    bridge = await startBridge(0, { box }, () => builtPage(BUILT));
    browser = await puppeteer.launch({ executablePath: CHROME, headless: true });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await bridge?.close();
  });

  beforeEach(() => {
    core.silent = false;
    core.terminals = TERMINALS;
    core.files = new FakeFiles();
    core.layout.refuse = null;
    core.layout.write(LAYOUT);
    core.exec = new FakeExecs();
    elsewhere = {};
    problems = [];
  });

  afterEach(async () => {
    await context.close();
    expect(problems).toEqual([]);
  });

  async function openPage(viewport: Viewport, { fresh = true } = {}): Promise<void> {
    if (fresh) context = await browser.createBrowserContext();
    page = await context.newPage();
    page.setDefaultTimeout(10_000);
    page.on("pageerror", (error) => problems.push(String(error)));
    await page.exposeFunction("reportViolation", (what: string) => problems.push(`CSP: ${what}`));
    await page.evaluateOnNewDocument(
      REPORT_VIOLATIONS,
    );
    await page.setViewport(viewport);
    if (viewport.hasTouch) await page.evaluateOnNewDocument(FAKE_KEYBOARD);
    await page.goto(bridge.url);
  }

  const slotOf = (title: string) => `.slot[aria-label="${title}"]`;
  const screenOf = (title: string) => `${slotOf(title)} .xterm-screen`;
  const attachOf = (address: string) => until(() => line.attaches.findLast((attach) => attach.terminal === address));
  const typed = async (address: string) => line.typed((await attachOf(address)).channel);
  /** 人の操作に数えられるもの。 */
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
  const shown = () => page.$$eval(".slot", (slots) => slots.map((slot) => slot.getAttribute("aria-label")));
  const active = () => page.$$eval('[data-active="true"]', (slots) => slots.map((slot) => slot.getAttribute("aria-label")));
  const untilActive = (title: string | null) => until(async () => (await active())[0] === (title ?? undefined));
  const rowsIn = (selector: string) => page.$$eval(`${selector} .name`, (names) => names.map((name) => name.textContent));
  /**
   * `selector` の中の、プログラムの絵の名前と描き方。絵は、ページと同じところから読めて、描けるものに限る。
   * 単色の絵は、周りの文字の色で塗ってあるものに限る。
   */
  const programsIn = (selector: string) =>
    page.$$eval(`${selector} .program`, (icons) =>
      Promise.all(
        icons.map(async (icon) => {
          const picture = icon.querySelector("img");
          const tint = icon.querySelector(".tint");
          const style = (node: Element) => node.ownerDocument.defaultView?.getComputedStyle(node);
          const url = picture?.src ?? (tint && /^url\("(.+)"\)$/.exec(style(tint)?.maskImage ?? "")?.[1]) ?? null;
          const drawn =
            url !== null &&
            new URL(url).origin === location.origin &&
            (await new Promise((resolve) => {
              const image = new Image();
              image.onload = () => resolve(image.naturalWidth > 0);
              image.onerror = () => resolve(false);
              image.src = url;
            })) &&
            (!tint || style(tint)?.backgroundColor === style(icon)?.color);
          const kind = picture ? "絵" : tint ? "単色" : "端末の絵";
          return `${icon.getAttribute("aria-label") ?? "名前なし"}: ${kind}${url && !drawn ? "（描けない）" : ""}`;
        }),
      ),
    );
  const untilShown = (title: string) => page.waitForFunction(`document.querySelector(${JSON.stringify(screenOf(title))})?.textContent.includes("$")`);
  const focused = () => page.evaluate('document.activeElement.closest(".slot")?.getAttribute("aria-label") ?? document.activeElement.tagName');
  const fontOf = (title: string) =>
    page.$eval(`${slotOf(title)} .xterm-rows`, (rows) => Number.parseFloat(rows.ownerDocument.defaultView?.getComputedStyle(rows).fontSize ?? ""));
  /** プログラムが、マウスの報告を頼んだ。 */
  async function reportMouse(title: string, channel: number, mode: string): Promise<void> {
    line.data(channel, `${mode}\x1b[?1006hmouse`);
    await page.waitForFunction(`document.querySelector(${JSON.stringify(screenOf(title))}).textContent.includes("mouse")`);
  }

  /** IME で変換している。 */
  async function compose(...texts: string[]): Promise<CDPSession> {
    const cdp = await page.createCDPSession();
    for (const text of texts) {
      await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Process", windowsVirtualKeyCode: 229 });
      await cdp.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
    }
    return cdp;
  }

  /** フォーカスのある端末に、送れないファイルを貼り付けた。 */
  const pasteEmpty = (name: string) =>
    page.evaluate(`(() => {
      const clipboardData = new DataTransfer();
      clipboardData.items.add(new File([], "${name}"));
      document.activeElement.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    })()`);

  async function openSplit(viewport: Viewport): Promise<void> {
    await openPage(viewport);
    await page.locator('[data-space="web"]').click();
    await untilShown("直す");
  }

  describe("見えなくなった端末のいくつかに、ファイルを送れなかったとき", () => {
    const buttons = `${slotOf("server")} .notices button`;
    /** `nth` 番目のボタンの真ん中を押すと、そのボタンに届く。 */
    const isPressable = (selector: string, nth = 0) =>
      page.evaluate(`(() => {
        const button = document.querySelectorAll(${JSON.stringify(selector)})[${nth}];
        const { x, y, width, height } = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      })()`);

    test.each([
      { name: "PC", device: DEVICES.desktop, keyboard: null },
      { name: "iPad", device: DEVICES.ipad, keyboard: null },
      { name: "横向きの iPad でソフトキーボードを出した", device: { ...DEVICES.ipad, width: 1180, height: 820 }, keyboard: 400 },
      { name: "iPhone", device: DEVICES.iphone, keyboard: null },
      { name: "iPhone でソフトキーボードを出した", device: DEVICES.iphone, keyboard: 411 },
    ])("見ている端末の見出しも知らせも隠さずに、その下に出す。出しても閉じても、大きさは変わらない（$name）", async ({ device, keyboard }) => {
      await openSplit(device);
      const wide = device !== DEVICES.iphone;
      for (const [i, title] of ["直す", "test", "server"].entries()) {
        if (!wide) await tap(`.terminals .tab:nth-child(${i + 1})`);
        await untilShown(title);
        await page.locator(screenOf(title)).click();
        await untilActive(title);
        await pasteEmpty(`${i + 1}.txt`);
        await page.waitForFunction(`document.querySelector(${JSON.stringify(slotOf(title))}).textContent.includes("“${i + 1}.txt”")`);
      }
      if (wide) await page.locator(`${slotOf("server")} .zoom`).click();
      await until(async () => (await shown()).join() === "server");
      if (keyboard) await page.evaluate(`showKeyboard(${keyboard}, 0)`);
      // ほかの画面が、この端末を使い始めた。
      await pause(300);
      line.event("size", "t3", { cols: 200, rows: 90 });
      await page.waitForSelector(`${slotOf("server")} .notice ::-p-text(Fit to this screen)`);
      await page.waitForFunction("document.getAnimations().every((animation) => animation.effect.getTiming().iterations === Infinity)");

      if (wide) expect(await isPressable(`${slotOf("server")} [aria-label="Restore layout"]`), "Restore layout").toBe(true);
      // この端末の知らせが先にある。あとのものは、低い画面では、動かして見る。
      for (const nth of [0, 1]) expect(await isPressable(buttons, nth), `${nth}`).toBe(true);
      const labels = await page.$$eval(buttons, (nodes) => nodes.map((button) => button.closest(".notice")?.textContent?.match(/“\d\.txt”|Fit to this screen/)?.[0]));
      expect(labels).toEqual(["Fit to this screen", "“3.txt”", "“1.txt”", "“2.txt”"]);

      const state = async () => ({ screen: await rectOf(`${slotOf("server")} .screen`), focused: await focused(), attaches: line.attaches.length, acts: acts("t3") });
      const before = await state();
      for (const nth of [3, 2, 1]) {
        await (await page.$$(buttons))[nth]?.click();
        await until(async () => (await page.$$(buttons)).length === nth);
      }
      await pause(300);
      expect(await state()).toEqual(before);
    });

    test("指で閉じても、ソフトキーボードは出ない", async () => {
      await openSplit(DEVICES.iphone);
      await tap(screenOf("直す"));
      await pasteEmpty("1.txt");
      await tap(".back");
      await page.locator('[data-space="notes"]').click();
      await untilShown("書く");
      expect(await focused()).toBe("BODY");
      await tap(".stage .sending .actions button");
      await until(async () => (await page.$(".stage .sending .actions")) === null);
      await pause(100);
      expect(await focused()).toBe("BODY");
    });

    describe("どの端末に送るものだったかを、見出しと同じ名前で出す", () => {
      const recipients = (within = ".stage") => page.$$eval(`${within} .sending .to`, (nodes) => nodes.map((node) => (node as unknown as { innerText: string }).innerText.replace(/\s+/g, " ")));
      /** 開いているタブの端末のそれぞれで、空のファイルを貼り付けて、ほかのタブに移る。 */
      async function failOnEachThenLeave(titles: readonly string[]): Promise<void> {
        await openSplit(DEVICES.desktop);
        for (const [i] of titles.entries()) {
          await page.waitForFunction(`document.querySelectorAll(".slot .xterm-screen")[${i}]?.textContent.includes("$")`);
          await (await page.$$(".slot .xterm-screen"))[i]?.click();
          await pasteEmpty(`${i + 1}.txt`);
        }
        await until(async () => (await page.$$(".stage .sending .actions")).length === titles.length);
        expect(await recipients()).toEqual([]);
        await page.locator(".tab:nth-child(2)").click();
        await until(async () => (await recipients()).length === titles.length);
      }

      test("題が変われば合わせる。終わって一覧から消えても、最後の名前のまま", async () => {
        await failOnEachThenLeave(["直す", "test", "server"]);
        expect(await recipients()).toEqual(["Sending to: 直す ~/code/app", "Sending to: test ~", "Sending to: server ~"]);
        line.event("title", "t1", { title: "直した" });
        await until(async () => (await recipients())[0] === "Sending to: 直した ~/code/app");

        // 見えている端末が、アプリで閉じられた。
        await pasteEmpty("4.txt");
        await page.waitForFunction('document.querySelector(".stage").textContent.includes("“4.txt”")');
        line.event("title", "t4", { title: "書いた" });
        await page.waitForSelector(slotOf("書いた"));
        line.event("finished", "t4", { reason: "killed", exit_code: null, signal: 15, finished_ms: 1 });
        line.event("removed", "t4", {});
        core.layout.write({ spaces: [{ id: "web", name: "web", tabs: [tab("dev", SPLIT), tab("logs", block("t3"))] }] });
        line.documentChanged();
        await until(async () => (await shown()).join() === "server");
        await until(async () => (await recipients()).includes("Sending to: 書いた ~/code/app"));
      });

      test("同じ名前とフォルダの端末がほかにもあれば、番号も出す", async () => {
        core.terminals = TERMINALS.map((each) => (each.address === "t2" ? terminal("t2", { title: "server" }) : each));
        await failOnEachThenLeave(["直す", "server", "server"]);
        expect(await recipients()).toEqual(["Sending to: 直す ~/code/app", "Sending to: server ~ t2", "Sending to: server ~ t3"]);
        // 片方が一覧から消えても、見分けられる。
        line.event("removed", "t2", {});
        await pause(200);
        expect(await recipients()).toEqual(["Sending to: 直す ~/code/app", "Sending to: server ~ t2", "Sending to: server ~ t3"]);
      });

      test.each([320, 393])("長くても、iPhone の幅（%d）に 1 行で収まり、番号は切れない", async (width) => {
        const long = { title: "とても長い題".repeat(12), cwd: `/home/me/${"long-folder-name".repeat(5)}` };
        core.terminals = TERMINALS.map((each) => (each.address === "t1" || each.address === "t2" ? { ...each, ...long } : each));
        await openPage({ ...DEVICES.iphone, width });
        await page.locator('[data-space="web"]').click();
        await page.waitForFunction('document.querySelector(".xterm-screen")?.textContent.includes("$")');
        await tap(".slot .xterm-screen");
        await pasteEmpty("1.txt");
        await page.$eval(".terminals .tab:nth-child(3)", (button) => (button as unknown as { click(): void }).click());
        for (const within of [".stage", ".list"]) {
          if (within === ".list") await tap(".back");
          const to = `${within} .sending .to`;
          await page.waitForSelector(to, { visible: true });
          const [line, text, id] = [await rectOf(to), await rectOf(`${within} .sending .text`), await rectOf(`${to} :last-child`)];
          expect(line.height).toBeLessThan(30);
          expect(id.x + id.width).toBeLessThanOrEqual(text.x + text.width + 0.5);
          expect(await page.$eval(`${to} :last-child`, (node) => [node.textContent, node.scrollWidth <= node.clientWidth])).toEqual(["t1", true]);
          expect(await page.evaluate("document.documentElement.scrollWidth")).toBe(width);
        }
      });
    });

    test("打つ先が決まっていなければ、初めの端末に出す", async () => {
      await openSplit(DEVICES.desktop);
      await untilShown("server");
      await pasteEmpty("1.txt");
      await page.waitForFunction(`document.querySelector(${JSON.stringify(slotOf("直す"))}).textContent.includes("“1.txt”")`);
      core.layout.write({ spaces: [{ id: "web", name: "web", tabs: [tab("dev", { type: "row", children: [block("t2"), block("t3")] })] }] });
      line.documentChanged();
      await until(async () => (await shown()).join() === "test,server");
      expect(await active()).toEqual([]);
      await page.waitForFunction('document.querySelector(".stage").textContent.includes("“1.txt”")');
      expect([await isPressable(`${slotOf("test")} .zoom`), await isPressable(".stage .sending .actions button")]).toEqual([true, true]);
    });
  });

  describe("PC と iPad", () => {
    test("space を開くと、アプリと同じ割合で並び、どの端末も 8px 空く。1 本の接続でつなぎ、大きさは変えない", async () => {
      await openSplit(DEVICES.desktop);
      for (const title of ["test", "server"]) await untilShown(title);
      expect(await shown()).toEqual(["直す", "test", "server"]);
      const [left, upper, lower, side, foot] = await Promise.all([
        rectOf(`${slotOf("直す")} .pane`),
        rectOf(`${slotOf("test")} .pane`),
        rectOf(`${slotOf("server")} .pane`),
        rectOf(".list"),
        rectOf(".foot"),
      ]);
      expect(side.width).toBe(268);
      expect((left.width + 8) / (upper.width + 8)).toBeCloseTo(1.5, 2);
      expect([left.x - 268, upper.x - (left.x + left.width), lower.y - (upper.y + upper.height), foot.y - (lower.y + lower.height)].map(Math.round)).toEqual([8, 8, 8, 8]);
      expect(Math.abs(upper.height - lower.height)).toBeLessThan(1);
      expect(line.attaches.map(({ terminal, resumed }) => [terminal, resumed])).toEqual([
        ["t1", true],
        ["t2", true],
        ["t3", true],
      ]);
      await pause(300);
      expect([...acts("t1"), ...acts("t2"), ...acts("t3")]).toEqual([]);
    });

    test("開いたらすぐに、枠に色の付いた端末に打てる。押した端末に、色と打つ先が移る", async () => {
      await openSplit(DEVICES.desktop);
      expect(await active()).toEqual(["直す"]);
      await page.keyboard.type("one");
      await until(async () => (await typed("t1")) === "one");

      await untilShown("server");
      await page.locator(screenOf("server")).click();
      await untilActive("server");
      const [on, off] = await Promise.all(["server", "直す"].map((title) => page.$eval(`${slotOf(title)} .pane`, (pane) => pane.ownerDocument.defaultView?.getComputedStyle(pane).borderColor)));
      expect(on).not.toBe(off);
      await page.keyboard.type("two");
      await until(async () => (await typed("t3")) === "two");
      expect([await typed("t1"), acts("t2")]).toEqual(["one", []]);
      expect(await page.$eval(".foot", (foot) => foot.textContent)).toContain("Typing to: server");

      // 見出しを押しても同じ。
      await page.locator(`${slotOf("test")} .head .name`).click();
      await untilActive("test");
      await page.keyboard.type("three");
      await until(async () => (await typed("t2")) === "three");
      expect([await typed("t1"), await typed("t3")]).toEqual(["one", "two"]);
    });

    test("タブの段は、タブが 1 つでも出す（右端に「+」を置くため）。1 回で替わり、続けて打てる", async () => {
      await openSplit(DEVICES.desktop);
      expect(await rowsIn(".tabs")).toEqual(["dev", "logs"]);
      expect(await page.$$eval(".tab .mark", (marks) => marks.map((mark) => mark.getAttribute("aria-label")))).toEqual(["Needs you", "Working"]);
      const before = [await attachOf("t1"), await attachOf("t2"), await attachOf("t3")];
      await page.locator(".tab:nth-child(2)").click();
      await untilShown("書く");
      expect(await shown()).toEqual(["書く"]);
      await page.keyboard.type("ls");
      await until(async () => (await typed("t4")) === "ls");
      // 見えなくなった端末からは離れる。
      for (const { channel } of before) expect(line.frames.some((frame) => frame.channel === channel && frame.kind === "close")).toBe(true);
      // 1 つだけ見えるタブでは、人がその端末を選んだのと同じ。
      expect((await attachOf("t4")).resumed).toBe(false);

      await page.locator('[data-space="notes"]').click();
      await page.waitForSelector('.row[data-space="notes"][aria-current="true"]');
      expect(await rowsIn(".tabs")).toEqual(["draft"]);
      expect(await page.$$eval(".slot", (slots) => slots.map((slot) => (slot as unknown as { innerText: string }).innerText.split("\n")[0]))).toEqual(["書く", "Markdown"]);
    });

    describe("見出しの分割と閉じる", () => {
      const isDo = ({ argv }: ExecCall) => argv[0] === "herdr-app" && argv[1] === "do";
      const doneCalls = () => core.exec.calls.filter(isDo).map(({ argv }) => [argv[2], JSON.parse(argv[3] ?? "")]);
      /** アプリが動いていて、頼まれたら `after` の並びに書き直す。 */
      const appRewrites = (after: object) => {
        core.exec.answer = (call) => {
          if (call.argv[0] === "herdr-app" && call.argv[1] === "status") return { code: 0, stdout: "{}" };
          if (!isDo(call)) return { refuse: "spawn_failed" };
          setTimeout(() => {
            core.layout.write(after);
            line.documentChanged();
          }, 50);
          return { code: 0, stdout: "{}" };
        };
      };
      const toolsOf = (title: string) =>
        page.$$eval(`${slotOf(title)} .pane-tools button`, (buttons) =>
          buttons.filter((button) => getComputedStyle(button).display !== "none").map((button) => button.getAttribute("aria-label")),
        );

      test("どの見出しにも、右と下に分割・拡大・閉じるが並ぶ。右に分割を押すと、アプリに頼み、書き直した並びに新しい端末が出る", async () => {
        const split = {
          ...SPLIT,
          children: [
            block("t1", { size: { weight: 3 } }),
            { type: "column", size: { weight: 2 }, children: [{ type: "row", children: [block("t2"), block("t4")] }, block("t3")] },
          ],
        };
        appRewrites({ ...LAYOUT, spaces: [{ ...LAYOUT.spaces[0], tabs: [tab("dev", split), tab("logs", block("t4"))] }, LAYOUT.spaces[1]] });
        await openSplit(DEVICES.desktop);
        for (const title of ["直す", "test", "server"]) expect(await toolsOf(title)).toEqual(["Split right", "Split down", "Maximize pane", "Close pane"]);
        await page.locator(`${slotOf("test")} [aria-label="Split right"]`).click();
        await until(() => doneCalls().length > 0);
        expect(doneCalls()).toEqual([["pane.split", { pane: "p-t2", direction: "right" }]]);
        await until(async () => (await shown()).length === 4);
        expect(await shown()).toEqual(["直す", "test", "書く", "server"]);
      });

      test("閉じるを押すと、その場所をアプリに閉じてもらう。確かめない（アプリと同じ）", async () => {
        appRewrites({ ...LAYOUT, spaces: [{ ...LAYOUT.spaces[0], tabs: [tab("dev", { type: "row", children: [block("t1"), block("t3")] }), tab("logs", block("t4"))] }, LAYOUT.spaces[1]] });
        await openSplit(DEVICES.desktop);
        await page.locator(`${slotOf("test")} [aria-label="Close pane"]`).click();
        await until(() => doneCalls().length > 0);
        expect(doneCalls()).toEqual([["pane.close", { pane: "p-t2" }]]);
        await until(async () => (await shown()).join() === "直す,server");
      });

      test("場所が 1 つのタブには、閉じるを出さない（タブの × で閉じる）。分割は出る", async () => {
        await openSplit(DEVICES.desktop);
        await page.locator('.tabs [role="tab"]:nth-child(2), .tabs .tab:nth-child(2)').click();
        await until(async () => (await shown()).join() === "書く");
        expect(await toolsOf("書く")).toEqual(["Split right", "Split down"]);
      });

      test("アプリが動いていなければ、何も頼まずに、そのわけを出す", async () => {
        core.exec.answer = () => ({ refuse: "spawn_failed" });
        await openSplit(DEVICES.desktop);
        await page.locator(`${slotOf("test")} [aria-label="Split down"]`).click();
        await until(() => page.$eval(".made .notice.problem", (line) => line.textContent).catch(() => null));
        expect(await page.$eval(".made .notice.problem", (line) => line.textContent)).toContain("Herdr app isn't running, so the pane can't be split.");
        expect(doneCalls()).toEqual([]);
      });

      test("見出しが狭いと、分割と閉じるを「…」のメニューにまとめ、そこから頼める", async () => {
        appRewrites(LAYOUT);
        await openSplit({ ...DEVICES.desktop, width: 760 });
        expect(await toolsOf("test")).toEqual(["Maximize pane", "Pane actions"]);
        await page.locator(`${slotOf("test")} [aria-label="Pane actions"]`).click();
        const items = await page.$$eval(`${slotOf("test")} .pane-menu button`, (buttons) => buttons.map((button) => button.textContent));
        expect(items).toEqual(["Split right", "Split down", "Close pane"]);
        // メニューは場所の外に切れずに見える。
        const menu = await rectOf(`${slotOf("test")} .pane-menu`);
        const slot = await rectOf(slotOf("test"));
        expect(menu.x).toBeGreaterThanOrEqual(slot.x);
        await page.locator(`${slotOf("test")} .pane-menu ::-p-text(Split down)`).click();
        await until(() => doneCalls().length > 0);
        expect(doneCalls()).toEqual([["pane.split", { pane: "p-t2", direction: "down" }]]);
        expect(await page.$(`${slotOf("test")} .pane-menu`)).toBeNull();
      });
    });

    describe("境界線のドラッグ", () => {
      const widthOf = async (title: string) => (await rectOf(slotOf(title))).width;
      const heightOf = async (title: string) => (await rectOf(slotOf(title))).height;
      const ROW = '.divider[data-kind="row"]';
      const COLUMN = '.divider[data-kind="column"]';
      /** 見せる場所の左端から `share` の所。 */
      const xAt = async (share: number) => {
        const { x, width } = await rectOf(".slots");
        return x + width * share;
      };
      const writes = () => line.calls.filter((method) => method === "doc.set" || method === "machine.exec");

      test("左右と上下の分割の間に線が出る。ドラッグの間は線だけが動き、離すとその比になる。アプリには何も送らない", async () => {
        await openSplit(DEVICES.desktop);
        expect(await page.$$eval(".divider", (lines) => lines.map((line) => line.getAttribute("data-kind")))).toEqual(["column", "row"]);
        // アプリの比は 3:2。
        expect((await widthOf("直す")) / (await widthOf("test"))).toBeCloseTo(1.5, 1);
        const before = await widthOf("直す");
        const [x, y] = await center(ROW);
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(await xAt(0.5), y, { steps: 5 });
        expect(await page.$eval(`${ROW} .divider-ratio`, (badge) => badge.textContent)).toBe("50 : 50");
        expect(await widthOf("直す")).toBe(before);
        await page.mouse.up();
        await until(async () => Math.abs((await widthOf("直す")) - (await widthOf("test"))) < 2);
        expect(await page.$(".divider-ratio")).toBeNull();
        expect(writes()).toEqual([]);
        // 打つ先は、ドラッグの前のまま。
        expect(await active()).toEqual(["直す"]);
      });

      test("上下の線も動かせる。見出しが隠れるほどは縮めない", async () => {
        await openSplit(DEVICES.desktop);
        const [x, y] = await center(COLUMN);
        const { y: top } = await rectOf(".slots");
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x, top + 10, { steps: 5 });
        await page.mouse.up();
        await until(async () => (await heightOf("test")) < (await heightOf("server")) - 100);
        expect(await heightOf("test")).toBeGreaterThanOrEqual(120);
      });

      test("決めた比は、読み直しても残る。ダブルクリックでアプリの比に戻る", async () => {
        await openSplit(DEVICES.desktop);
        const [x, y] = await center(ROW);
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(await xAt(0.5), y, { steps: 5 });
        await page.mouse.up();
        await until(async () => Math.abs((await widthOf("直す")) - (await widthOf("test"))) < 2);

        await page.close();
        await openPage(DEVICES.desktop, { fresh: false });
        await page.locator('[data-space="web"]').click();
        await untilShown("直す");
        expect(Math.abs((await widthOf("直す")) - (await widthOf("test")))).toBeLessThan(2);

        await page.click(ROW, { count: 2 });
        await until(async () => Math.abs((await widthOf("直す")) / (await widthOf("test")) - 1.5) < 0.05);
        expect(writes()).toEqual([]);
      });

      test("矢印のキーでも動かせる", async () => {
        await openSplit(DEVICES.desktop);
        await page.focus(ROW);
        await page.keyboard.press("ArrowLeft");
        // 3:2（60%）から 5% 左へ。
        await until(async () => Math.abs((await widthOf("直す")) / ((await widthOf("直す")) + (await widthOf("test"))) - 0.55) < 0.01);
      });

      test("iPad では、指で線をつかんで動かせる。つかめる幅は 24px", async () => {
        await openSplit(DEVICES.ipad);
        expect((await rectOf(ROW)).width).toBe(24);
        const [x, y] = await center(ROW);
        await page.touchscreen.touchStart(x, y);
        await page.touchscreen.touchMove(await xAt(0.5), y);
        await page.touchscreen.touchEnd();
        await until(async () => Math.abs((await widthOf("直す")) - (await widthOf("test"))) < 2);
        expect(writes()).toEqual([]);
      });

      test("iPhone では線を出さない（端末を 1 つずつ見せる）", async () => {
        await openSplit(DEVICES.iphone);
        expect(await page.$$(".divider")).toEqual([]);
      });
    });

    test("拡大ボタンで 1 つだけになり、もう 1 度押すと戻る。打つ先はつないだままで、続けて打てる", async () => {
      await openSplit(DEVICES.desktop);
      await untilShown("test");
      await page.locator(`${slotOf("test")} [aria-label="Maximize pane"]`).click();
      await until(async () => (await shown()).join() === "test");
      const [pane, stage] = [await rectOf(".pane"), await rectOf(".stage")];
      expect([Math.round(stage.width - pane.width), Math.round(stage.height - pane.height)]).toEqual([16, 16]);
      await page.keyboard.type("big");
      await until(async () => (await typed("t2")) === "big");

      await page.locator('[aria-label="Restore layout"]').click();
      await until(async () => (await shown()).length === 3);
      await untilShown("server");
      await page.keyboard.type(" small");
      await until(async () => (await typed("t2")) === "big small");
      expect(line.attaches.map(({ terminal }) => terminal)).toEqual(["t1", "t2", "t3", "t1", "t3"]);
      expect([await active(), await typed("t1"), await typed("t3")]).toEqual([["test"], "", ""]);
    });

    test("Agents は入力待ちからまとまり、どのタブにもない端末は、マシンの下に出る。どちらからも開ける", async () => {
      await openPage(DEVICES.desktop);
      await page.waitForSelector('.agents [data-address="t1"]');
      expect(await page.$$eval(".agents h3", (heads) => heads.map((head) => head.textContent))).toEqual(["Needs you 1", "Working 1"]);
      expect(await page.$$eval(".agents .row", (rows) => rows.map((row) => row.getAttribute("data-address")))).toEqual(["t1", "t4"]);
      expect(await page.$$eval(".machine .row", (rows) => rows.map((row) => row.getAttribute("data-address")))).toEqual(["loose"]);

      await page.locator('.machine [data-address="loose"]').click();
      await untilShown("どこにもない");
      expect([await shown(), await page.$(".tabs"), await page.$(".zoom")]).toEqual([["どこにもない"], null, null]);
      await page.locator('.agents [data-address="t1"]').click();
      await untilShown("直す");
      expect([(await attachOf("t1")).resumed, (await attachOf("t2")).resumed]).toEqual([false, true]);
    });

    test.each([
      ["並びの文書がない", () => core.layout.write(null), [], ["t1", "t4", "t2", "t3", "loose"]],
      ["並びを読ませてもらえない", () => (core.layout.refuse = "unknown_method"), [], ["t1", "t4", "t2", "t3", "loose"]],
      ["並びが壊れている", () => core.layout.write({ spaces: "?" }), [""], ["t1", "t4", "t2", "t3", "loose"]],
    ])("%s マシンの端末も、マシンの下から開ける", async (_, spoil, spaces, addresses) => {
      spoil();
      await openPage(DEVICES.desktop);
      await page.waitForSelector('.machine [data-address="loose"]');
      expect(await page.$$eval(".row[data-space] small", (rows) => rows.map((row) => row.textContent))).toEqual(spaces);
      expect(await page.$$eval(".machine .row", (rows) => rows.map((row) => row.getAttribute("data-address")))).toEqual(addresses);
      await page.locator('.machine [data-address="t2"]').click();
      await untilShown("test");
      await page.keyboard.type("ls");
      await until(async () => (await typed("t2")) === "ls");
    });

    test("ほかの画面の大きさで写っている端末は、縮めて全体を見せる。押すと、この画面の大きさと、いつもの文字になる", async () => {
      elsewhere = { t2: { cols: 180, rows: 70 } };
      await openSplit(DEVICES.desktop);
      await untilShown("test");
      const size = async (title: string) => {
        const { width, height } = await rectOf(screenOf(title));
        return { width, height, font: await fontOf(title) };
      };
      await until(async () => (await size("test")).font < 13);
      const [area, small] = [await rectOf(`${slotOf("test")} .screen`), await size("test")];
      expect(small.height).toBeLessThanOrEqual(area.height);
      expect((await size("直す")).font).toBe(13);

      // マウスを使うプログラムに、縮めた画面の中で押した場所を伝えない。
      const { channel } = await attachOf("t2");
      await reportMouse("test", channel, "\x1b[?1000h");
      await page.locator(screenOf("test")).click();
      await until(async () => (await size("test")).font === 13);
      expect(acts("t2")).toEqual(["resize", "focus"]);
      await page.locator(screenOf("test")).click();
      await until(() => line.typed(channel).startsWith("\x1b[<0;"));
    });

    test("開いたときから打つ先の端末も、1 度押せば、この画面の大きさになる", async () => {
      elsewhere = { t1: { cols: 180, rows: 70 } };
      await openSplit(DEVICES.desktop);
      await until(async () => (await fontOf("直す")) < 13);
      expect([await focused(), acts("t1")]).toEqual(["直す", []]);
      await page.locator(screenOf("直す")).click();
      await until(async () => (await fontOf("直す")) === 13);
      expect(acts("t1")).toEqual(["resize", "focus"]);
    });

    test("ウィンドウを切り替えて戻っても、押していない端末の大きさを変えない", async () => {
      elsewhere = { t1: { cols: 180, rows: 70 } };
      await openSplit(DEVICES.desktop);
      expect(await focused()).toBe("直す");
      await page.evaluate('document.addEventListener("focusin", ({ target }) => { window.focusedAgain = target.className; })');
      const other = await context.newPage();
      await other.bringToFront();
      await page.bringToFront();
      await until(async () => (await page.evaluate("window.focusedAgain")) === "xterm-helper-textarea");
      await other.close();
      await pause(300);
      expect(acts("t1")).toEqual([]);
    });

    test("マウスが上を通っただけでは、押していない端末にも、縮めて写している端末にも、プログラムに伝えない", async () => {
      await openSplit(DEVICES.desktop);
      const { channel } = await attachOf("t1");
      await reportMouse("直す", channel, "\x1b[?1003h");
      const [x, y] = await center(screenOf("直す"));
      const pass = async () => {
        await page.mouse.move(x, y);
        await page.mouse.move(x + 60, y + 60, { steps: 5 });
        await pause(200);
      };
      expect(await focused()).toBe("直す");
      await pass();
      expect(acts("t1")).toEqual([]);

      await page.mouse.click(x, y);
      await pass();
      expect(line.typed(channel)).toContain("\x1b[<35;");

      // ほかの画面で使い始めた。
      line.event("size", "t1", { cols: 180, rows: 70 });
      await until(async () => (await fontOf("直す")) < 13);
      const before = acts("t1");
      await pass();
      expect(acts("t1")).toEqual(before);
    });

    test("打つ先でない端末の上でホイールを回しても、プログラムに伝えない。打つ先なら伝わる", async () => {
      await openSplit(DEVICES.desktop);
      await untilShown("server");
      const { channel } = await attachOf("t3");
      line.data(channel, "\x1b[?1049h\x1b[?1000h\x1b[?1006hfull");
      await page.waitForFunction(`document.querySelector(${JSON.stringify(screenOf("server"))}).textContent.includes("full")`);
      await page.mouse.move(...(await center(screenOf("server"))));
      for (let i = 0; i < 3; i++) await page.mouse.wheel({ deltaY: 120 });
      await pause(200);
      expect(acts("t3")).toEqual([]);
      await page.locator(screenOf("server")).click();
      await page.mouse.wheel({ deltaY: 120 });
      await until(() => line.typed(channel).includes("\x1b[<65;"));
    });

    test("打つ先でない端末を指で縦や横になぞっても、プログラムに伝えない。打つ先なら伝わる", async () => {
      await openSplit(DEVICES.ipad);
      await untilShown("server");
      const { channel } = await attachOf("t3");
      await reportMouse("server", channel, "\x1b[?1049h\x1b[?1000h");
      const swipe = async (dx: number, dy: number) => {
        const [x, y] = await center(screenOf("server"));
        await page.touchscreen.touchStart(x, y);
        for (let i = 1; i <= 8; i++) await page.touchscreen.touchMove(x + dx * i, y + dy * i);
        await page.touchscreen.touchEnd();
        await pause(200);
      };
      await swipe(0, -12);
      await swipe(-12, 0);
      expect(acts("t3")).toEqual([]);
      await tap(screenOf("server"));
      await untilActive("server");
      await swipe(-12, 0);
      await until(() => line.typed(channel).includes("\x1b[<67;"));
    });

    test("縮めて写している端末を横になぞっても、始めの少しの縦のぶれを、縦のホイールとして伝えない", async () => {
      elsewhere = { t1: { cols: 180, rows: 70 } };
      await openSplit(DEVICES.ipad);
      const { channel } = await attachOf("t1");
      await reportMouse("直す", channel, "\x1b[?1049h\x1b[?1000h");
      await until(async () => (await fontOf("直す")) < 13);
      const { x, y, width, height } = await rectOf(screenOf("直す"));
      // 1 行は、向きを決めるまでの 10px より低い。
      expect(height / 70).toBeLessThan(9);
      const [startX, startY] = [x + width / 2, y + height / 2];
      await traceFinger(page, screenOf("直す"), [[startX, startY], [startX - 3, startY - 9], [startX - 60, startY - 9]]);
      await until(() => line.typed(channel) !== "");
      await pause(200);
      expect([...new Set(line.typed(channel).match(/\x1b\[<\d+;/g))]).toEqual(["\x1b[<67;"]);
    });

    test("px で決まった場所が画面より大きくても、どの端末も見えて、下の段に重ならない", async () => {
      const column = [block("t1", { size: { px: 500 } }), block("t2", { size: { px: 400 } }), block("t3")];
      core.layout.write({ spaces: [{ id: "web", name: "web", tabs: [tab("dev", { type: "column", children: column })] }] });
      await openSplit(DEVICES.desktop);
      const [upper, middle, lower, foot] = await Promise.all([...["直す", "test", "server"].map((title) => rectOf(`${slotOf(title)} .pane`)), rectOf(".foot")]);
      if (!upper || !middle || !lower || !foot) throw new Error("見えていない");
      expect(upper.height / middle.height).toBeCloseTo(1.25, 1);
      expect(lower.height).toBeGreaterThan(100);
      expect([middle.y - (upper.y + upper.height), lower.y - (middle.y + middle.height), foot.y - (lower.y + lower.height)].map(Math.round)).toEqual([8, 8, 8]);
    });

    test("変換中に別の端末を押しても、その文字は、押した端末に入らない", async () => {
      await openSplit(DEVICES.desktop);
      await untilShown("test");
      await compose("か", "かな");
      await page.locator(screenOf("test")).click();
      await untilActive("test");
      await page.keyboard.type("x");
      await until(async () => (await typed("t2")) === "x");
      await pause(300);
      expect([await typed("t1"), await typed("t2")]).toEqual(["かな", "x"]);
    });

    test("見ているだけの端末に日本語で打ち始めると、決めた文字が 1 度だけ入り、その端末を選んだことになる", async () => {
      const layout = (front: string) => {
        const stack = { type: "stack", active: front, children: [block("t1"), block("t2")] };
        return { spaces: [{ id: "web", name: "web", tabs: [tab("dev", { type: "row", children: [stack, block("t3")] })] }] };
      };
      core.layout.write(layout("p-t1"));
      await openSplit(DEVICES.desktop);
      await untilShown("server");
      const cdp = await compose("に", "にほん");
      expect(acts("t1")).toEqual([]);
      await cdp.send("Input.insertText", { text: "日本" });
      await page.keyboard.type("!");
      await until(async () => (await typed("t1")).endsWith("!"));
      await pause(100);
      expect([await typed("t1"), acts("t1"), acts("t3")]).toEqual(["日本!", ["focus", "data", "data"], []]);
      // 選んだ端末は、アプリで重ねた裏に回っても、見え続ける。
      core.layout.write(layout("p-t2"));
      line.documentChanged();
      await until(async () => (await shown()).join() === "直す");
      await page.keyboard.type("?");
      await until(async () => (await typed("t1")) === "日本!?");
    });

    test("ファイルは、落とした端末に届き、そこが打つ先になる", async () => {
      const folder = mkdtempSync(join(tmpdir(), "herdr-splits-"));
      try {
        writeFileSync(join(folder, "a.txt"), "a");
        await openSplit(DEVICES.desktop);
        await untilShown("server");
        await dropFiles(page, screenOf("server"), join(folder, "a.txt"));
        await until(async () => (await typed("t3")) === "/state/files/t3/a.txt ");
        expect(core.files.landed.map(({ terminal }) => terminal)).toEqual(["t3"]);
        await page.keyboard.type("!");
        await until(async () => (await typed("t3")) === "/state/files/t3/a.txt !");
        expect([await active(), await typed("t1")]).toEqual([["server"], ""]);
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    });

    test("並んだ端末のそれぞれに、送れなかったファイルの知らせが出る。F6 は、打つ先の知らせに移る", async () => {
      await openSplit(DEVICES.desktop);
      await untilShown("server");
      await pasteEmpty("one.txt");
      await page.locator(screenOf("server")).click();
      await untilActive("server");
      await pasteEmpty("three.txt");
      for (const [title, name] of [["直す", "one.txt"], ["server", "three.txt"]] as const) {
        await page.waitForFunction(`document.querySelector(${JSON.stringify(`${slotOf(title)} .sending`)}).innerText.includes("“${name}”")`);
      }
      await page.keyboard.press("F6");
      expect(await page.evaluate('document.activeElement.closest("button") && document.activeElement.closest(".slot").getAttribute("aria-label")')).toBe("server");
      await page.keyboard.press("Enter");
      await until(async () => (await focused()) === "server");
      await page.keyboard.type("ls");
      await until(async () => (await typed("t3")) === "ls");
      expect(await typed("t1")).toBe("");
    });

    describe("知らせを、F6 と Enter で閉じると", () => {
      const onButton = () => page.evaluate('document.activeElement.closest(".sending") !== null');
      async function closeByKeyboard(): Promise<void> {
        const count = async () => (await page.$$(".stage .sending .actions")).length;
        const before = await count();
        await page.keyboard.press("F6");
        expect(await onButton()).toBe(true);
        await page.keyboard.press("Enter");
        await until(async () => (await count()) === before - 1);
        await pause(100);
      }

      test("見えなくなった端末のものでも、打つ先の端末に戻る。選んだことにはならず、打つまで何も送らない", async () => {
        elsewhere = { t1: { cols: 180, rows: 70 } };
        await openPage(DEVICES.desktop);
        await page.locator('.machine [data-address="loose"]').click();
        await untilShown("どこにもない");
        await pasteEmpty("1.txt");
        await page.locator('[data-space="notes"]').click();
        await untilShown("書く");
        await pasteEmpty("2.txt");
        await page.locator('[data-space="web"]').click();
        await untilShown("server");
        for (let i = 0; i < 2; i++) {
          await closeByKeyboard();
          expect(await focused()).toBe("直す");
        }
        expect([...acts("t1"), ...acts("t2"), ...acts("t3")]).toEqual([]);
        expect(await fontOf("直す")).toBeLessThan(13);
        await page.keyboard.type("ls");
        await until(async () => (await typed("t1")) === "ls");
      });

      test("Enter を押したままでも、繰り返しは端末に届かない。離してから打ったものは届く", async () => {
        await openSplit(DEVICES.desktop);
        await pasteEmpty("1.txt");
        await page.keyboard.press("F6");
        await page.keyboard.down("Enter");
        await until(async () => (await focused()) === "直す");
        for (let i = 0; i < 3; i++) await page.keyboard.down("Enter");
        await page.keyboard.up("Enter");
        await pause(100);
        expect(acts("t1")).toEqual([]);
        await page.keyboard.type("ls");
        await page.keyboard.press("Enter");
        await until(async () => (await typed("t1")) === "ls\r");
      });

      test("並んだほかの端末のものでも、打つ先は替わらない", async () => {
        await openSplit(DEVICES.desktop);
        await untilShown("server");
        await pasteEmpty("1.txt");
        await page.locator(screenOf("server")).click();
        await untilActive("server");
        const before = acts("t1");
        await closeByKeyboard();
        expect([await focused(), await active()]).toEqual(["server", ["server"]]);
        await page.keyboard.type("ls");
        await until(async () => (await typed("t3")) === "ls");
        expect(acts("t1")).toEqual(before);
      });

      test("打つ先がなければ、どこにも打たない", async () => {
        await openSplit(DEVICES.desktop);
        await pasteEmpty("1.txt");
        core.layout.write({ spaces: [{ id: "web", name: "web", tabs: [tab("dev", { type: "row", children: [block("t2"), block("t3")] })] }] });
        line.documentChanged();
        await until(async () => (await shown()).join() === "test,server");
        await closeByKeyboard();
        expect([await focused(), await active()]).toEqual(["BODY", []]);
        await page.keyboard.type("rm -rf x");
        await page.keyboard.press("Enter");
        await pause(200);
        expect([...acts("t2"), ...acts("t3")]).toEqual([]);
      });
    });

    test("打っている端末がアプリで閉じられたら、続けて打っても、隣の端末に入らない", async () => {
      await openSplit(DEVICES.desktop);
      await page.keyboard.type("exit");
      await until(async () => (await typed("t1")) === "exit");
      const closed = line;
      core.layout.write({ spaces: [{ id: "web", name: "web", tabs: [tab("dev", { type: "row", children: [block("t2"), block("t3")] })] }] });
      closed.documentChanged();
      await until(async () => (await shown()).join() === "test,server");
      expect(await active()).toEqual([]);
      await page.keyboard.type("rm -rf x");
      await page.keyboard.press("Enter");
      await pause(200);
      expect([await typed("t1"), await typed("t2"), await typed("t3")]).toEqual(["exit", "", ""]);
    });

    test("切れても、見えている端末のすべてに、大きさを変えずに戻る", async () => {
      await openSplit(DEVICES.desktop);
      await page.keyboard.type("x");
      await untilShown("server");
      const before = line;
      bridge.dropAll();
      await until(() => line !== before && line.attaches.length === 3);
      expect(line.attaches.every(({ resumed }) => resumed)).toBe(true);
      await page.waitForFunction('document.querySelectorAll(".stage .notice").length === 0');
      expect([...acts("t1"), ...acts("t2"), ...acts("t3")]).toEqual([]);
      await page.keyboard.type("y");
      await until(async () => (await typed("t1")) === "y");
    });
  });

  describe("iPad", () => {
    const key = (label: string) => `.keys [aria-label="${label}"]`;
    const FIELD = ".write textarea";
    const textInField = () => page.$eval(FIELD, (field) => (field as unknown as { value: string }).value);
    const pressIn = (selector: string) => page.$eval(selector, (button) => (button as unknown as { click(): void }).click());

    async function openField(): Promise<void> {
      await page.evaluate(`document.querySelector(".pages").scrollTo({ left: 9999, behavior: "instant" })`);
      await pressIn(key("Input"));
      await page.waitForSelector(`${FIELD}:focus`);
    }

    test("入れた文が届いたかわからなければ、その端末にだけ出し、欄に戻す。ほかの端末にもタブにも付いていかず、戻ると残っている", async () => {
      await openSplit(DEVICES.ipad);
      await untilShown("server");
      await tap(screenOf("test"));
      await untilActive("test");
      await openField();
      core.silent = true;
      await page.keyboard.type("long text");
      await tap(".card .enter");
      await until(async () => (await textInField()) === "");
      core.silent = false;
      const before = line;
      bridge.dropAll();
      await until(() => line !== before && line.attaches.length === 3);
      /** 知らせの出ている端末と、欄の文。 */
      const state = async () => [
        await page.$$eval(".slot", (slots) => slots.filter((slot) => slot.textContent?.includes("tell whether")).map((slot) => slot.getAttribute("aria-label"))),
        await textInField(),
      ];
      await until(async () => (await textInField()) === "long text");
      expect(await state()).toEqual([["test"], "long text"]);

      await tap(`${slotOf("直す")} .head .name`);
      await untilActive("直す");
      expect(await state()).toEqual([["test"], ""]);
      await tap(".top .tab:nth-child(2)");
      await untilShown("書く");
      expect(await state()).toEqual([[], ""]);
      await tap(".top .tab:nth-child(1)");
      await untilShown("test");
      await tap(`${slotOf("test")} .head .name`);
      await untilActive("test");
      expect(await state()).toEqual([["test"], "long text"]);

      await tap(".card .enter");
      await until(async () => (await typed("t2")) === "long text");
      expect([await state(), await typed("t1"), await typed("t3"), await typed("t4")]).toEqual([[[], ""], "", "", ""]);
    });

    test("つないだキーボードの F6 と Enter で、届いたかわからない文の知らせを閉じると、打つ先の端末に戻る", async () => {
      await openSplit(DEVICES.ipad);
      await untilShown("server");
      await tap(screenOf("test"));
      await untilActive("test");
      await openField();
      core.silent = true;
      await page.keyboard.type("long text");
      await tap(".card .enter");
      await until(async () => (await textInField()) === "");
      core.silent = false;
      const before = line;
      bridge.dropAll();
      await until(() => line !== before && line.attaches.length === 3);
      await until(async () => (await textInField()) === "long text");
      await page.keyboard.press("F6");
      expect(await page.evaluate("document.activeElement.textContent")).toBe("Close");
      await page.keyboard.press("Enter");
      await until(async () => (await page.$(".stage .sending .actions")) === null);
      await pause(100);
      expect([await focused(), await textInField(), acts("t2")]).toEqual(["test", "long text", []]);
    });

    test.each([
      { how: "並べているとき", titles: ["直す", "test", "server"], height: 430 },
      { how: "1 つを全面にしたとき", titles: ["server"], height: 400 },
    ])("長い文を書いた入力欄が端末に重なっても、どの端末の知らせのボタンも押せる（$how）", async ({ titles, height }) => {
      await openSplit({ ...DEVICES.ipad, width: 1180, height: 820 });
      await untilShown("server");
      for (const title of titles) {
        await tap(screenOf(title));
        await untilActive(title);
        await pasteEmpty("empty.txt");
        await page.waitForSelector(`${slotOf(title)} .sending .actions button`);
      }
      if (titles.length === 1) {
        await tap(`${slotOf("server")} .zoom`);
        await until(async () => (await shown()).join() === "server");
      }
      await openField();
      for (let i = 0; i < 14; i++) await page.keyboard.press("Enter");
      await page.evaluate(`showKeyboard(${height}, 0)`);
      const card = await rectOf(".card");
      const covered: boolean[] = [];
      for (const title of titles) {
        const button = `${slotOf(title)} .sending .actions button`;
        const [x, y] = await center(button);
        covered.push(y > card.y);
        expect(await page.evaluate(`document.querySelector(${JSON.stringify(button)}).contains(document.elementFromPoint(${x}, ${y}))`), title).toBe(true);
      }
      // 確かめになるように、少なくとも 1 つは、欄と重なる高さにある。
      expect(covered).toContain(true);
    });

    test("「貼付」で何もできなかったわけは、帯か入力欄のすぐ上に、端末の側の幅で出る", async () => {
      await openSplit(DEVICES.ipad);
      await page.evaluate("navigator.clipboard.read = async () => []");
      await page.evaluate(`document.querySelector(".pages").scrollTo({ left: 9999, behavior: "instant" })`);
      const main = await rectOf(".main");
      for (const below of [".keys", ".card"]) {
        if (below === ".card") await openField();
        await pressIn(key("Paste"));
        await page.waitForSelector(".hint p");
        const [hint, next] = [await rectOf(".hint p"), await rectOf(below)];
        expect(next.y - (hint.y + hint.height), below).toBeCloseTo(8, -1);
        expect(hint.x, below).toBeGreaterThan(main.x);
        expect(hint.x + hint.width, below).toBeLessThan(main.x + main.width);
        await tap(`${slotOf("直す")} .head small`);
        await page.waitForFunction('!document.querySelector(".hint p")');
      }
    });

    test("帯のキーと入力欄は、打つ先の端末に入る。別の端末を触ると、押してあった Ctrl も入力欄も持ち込まない", async () => {
      await openSplit(DEVICES.ipad);
      await untilShown("test");
      await tap(key("Esc"));
      await until(async () => (await typed("t1")) === "\x1b");
      await tap(key("Ctrl"));
      await page.evaluate(`document.querySelector(".pages").scrollTo({ left: 9999, behavior: "instant" })`);
      await page.$eval(key("Input"), (button) => (button as unknown as { click(): void }).click());
      await page.keyboard.type("for t1");
      await tap(screenOf("test"));
      await untilActive("test");
      await until(async () => !(await page.$eval(".write", (field) => (field as unknown as { checkVisibility(): boolean }).checkVisibility())));
      expect(await focused()).toBe("test");
      expect(await page.$eval(key("Ctrl"), (button) => button.getAttribute("aria-pressed"))).toBe("false");
      await page.keyboard.type("c");
      await until(async () => (await typed("t2")) === "c");
      expect(await typed("t1")).toBe("\x1b");
      expect(await page.$eval(".write textarea", (field) => (field as unknown as { value: string }).value)).toBe("");
    });

    describe("端末で変換中に帯のキーを押すと", () => {
      const textareaOf = (title: string) => `${slotOf(title)} .xterm-helper-textarea`;
      /** 外付けキーボードの iPad のように、変換を始めたまま決めない。 */
      const startComposing = (title: string) =>
        page.$eval(textareaOf(title), (node) =>
          node.dispatchEvent(new (node.ownerDocument as any).defaultView.CompositionEvent("compositionstart", { bubbles: true })),
        );

      /** ほかの画面が使っている端末に、押さずにフォーカスした。 */
      async function focusWithoutPressing(): Promise<void> {
        elsewhere = { t1: { cols: 180, rows: 70 }, t2: { cols: 180, rows: 70 } };
        await openSplit(DEVICES.ipad);
        await untilShown("server");
        await until(async () => (await fontOf("直す")) < 13);
        await tap(key("Keyboard"));
        await until(async () => (await focused()) === "直す");
      }

      test("決まるのを待つためにフォーカスを外して戻しても、選んだことにはならない", async () => {
        await focusWithoutPressing();
        await page.$eval(textareaOf("直す"), (node) => {
          const counted = window as unknown as { blurs: number };
          counted.blurs = 0;
          node.addEventListener("blur", () => counted.blurs++);
        });
        await startComposing("直す");
        await tap(key("Ctrl"));
        await until(async () => (await page.$eval(key("Ctrl"), (button) => button.getAttribute("aria-pressed"))) === "true");
        await pause(200);
        expect(await page.evaluate("window.blurs")).toBeGreaterThan(0);
        expect([await focused(), acts("t1"), acts("t2"), acts("t3")]).toEqual(["直す", [], [], []]);
        expect(await fontOf("直す")).toBeLessThan(13);
      });

      test("決まった文字のあとに届く。並んだほかの端末には、何も送らない", async () => {
        await focusWithoutPressing();
        await compose("に", "にほん");
        await tap(key("Esc"));
        await until(async () => (await typed("t1")) === "にほん\x1b");
        await pause(200);
        expect([await focused(), acts("t2"), acts("t3")]).toEqual(["直す", [], []]);
      });

      test("決まる前に別の端末を押すと、どちらにも送らない", async () => {
        await openSplit(DEVICES.ipad);
        await untilShown("server");
        await tap(screenOf("直す"));
        // 決まるのを待つのは 300 ミリ秒まで（composition.ts の LIMIT_MS）。遅い CI では、2 つを押し終える前に切れて Esc が届く。
        // その待ちを、別の端末を押し終えるまで止めておく。ほかに 300 ミリ秒の setTimeout はない。
        await page.evaluate(() => {
          const held: (() => void)[] = [];
          const original = window.setTimeout;
          (window as any).heldLimits = held;
          (window as any).setTimeout = (run: () => void, ms?: number, ...rest: unknown[]) =>
            ms === 300 ? (held.push(run), 0) : original(run, ms, ...rest);
          (window as any).releaseLimits = () => {
            window.setTimeout = original;
            for (const run of held.splice(0)) run();
          };
        });
        await startComposing("直す");
        await tap(key("Esc"));
        expect(await page.evaluate("window.heldLimits.length")).toBe(1);
        await tap(screenOf("test"));
        await untilActive("test");
        await page.evaluate("window.releaseLimits()");
        await pause(500);
        expect([await typed("t1"), await typed("t2")]).toEqual(["", ""]);
      });
    });

    test("使っていた端末をアプリで使ってから、戻って 1 度触ると、またこの画面の大きさになる", async () => {
      await openSplit(DEVICES.ipad);
      await tap(screenOf("直す"));
      await page.keyboard.type("ls");
      await until(async () => (await typed("t1")) === "ls");
      line.event("size", "t1", { cols: 200, rows: 90 });
      await until(async () => (await fontOf("直す")) < 13);
      expect(await focused()).toBe("直す");
      const before = acts("t1");
      await tap(screenOf("直す"));
      await until(async () => (await fontOf("直す")) === 13);
      expect(acts("t1")).toEqual([...before, "resize"]);
    });

    test("ソフトキーボードで低くなったら、見ているだけの端末は、つなぎ直して伝える。戻しても同じ", async () => {
      await openSplit(DEVICES.ipad);
      for (const title of ["test", "server"]) await untilShown(title);
      const rows = (await attachOf("t2")).rows;
      await page.evaluate("showKeyboard(700, 0)");
      const lower = await until(() => line.attaches.findLast((attach) => attach.terminal === "t2" && attach.rows < rows));
      await page.evaluate("showKeyboard(null, 0)");
      await until(() => line.attaches.at(-1)?.rows !== lower?.rows && line.attaches.findLast(({ terminal }) => terminal === "t2")?.rows === rows);
      expect(line.attaches.every(({ resumed }) => resumed)).toBe(true);
      expect([...acts("t2"), ...acts("t3")]).toEqual([]);
    });

    test("アプリとして開いて、上の端に時計が重なっても、タブの段と端末の見出しは、その下に出る", async () => {
      await openPage(DEVICES.ipad);
      const before = await rectOf(".list h1");
      const cdp = await page.createCDPSession();
      await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 32 } });
      await page.locator('[data-space="web"]').click();
      await untilShown("直す");
      expect((await rectOf(".list h1")).y).toBeGreaterThan(before.y);
      expect((await rectOf(".top .tabs")).y).toBe(32);
      expect((await rectOf(`${slotOf("test")} .head`)).y).toBeGreaterThan(32 + 44);
      // 段のない端末。
      await page.locator('.machine [data-address="loose"]').click();
      await untilShown("どこにもない");
      expect((await rectOf(".slot .head")).y).toBeGreaterThan(32);
    });

    test.each([
      { name: "縦", width: 820, height: 1180 },
      { name: "横", width: 1180, height: 820 },
    ])("$name でも、行と端末の見出しは 44、タブは 36 の高さで、拡大ボタンは 44 四方", async (size) => {
      await openSplit({ ...DEVICES.ipad, ...size });
      const heights = (selector: string) => page.$$eval(selector, (nodes) => [...new Set(nodes.map((node) => node.getBoundingClientRect().height))]);
      expect([await heights(".row"), await heights(".head"), await heights(".tabs"), await heights(".tab")]).toEqual([[44], [44], [44], [36]]);
      expect(await rectOf(`${slotOf("server")} .zoom`)).toMatchObject({ width: 44, height: 44 });
      expect(await page.evaluate("document.documentElement.scrollWidth")).toBe(size.width);
    });
  });

  describe("iPhone", () => {
    test("見出し・タブの段・端末の段の順に並び、端末を 1 つずつ見せる。1 回押すと替わり、前の端末から離れる", async () => {
      await openSplit(DEVICES.iphone);
      const tops = await Promise.all([".bar h2", ".top .tabs:not(.terminals)", ".terminals", ".stage"].map(async (selector) => (await rectOf(selector)).y));
      expect(tops.toSorted((a, b) => a - b)).toEqual(tops);
      expect([await page.$eval(".bar h2", (title) => title.textContent), await rowsIn(".top .tabs:not(.terminals)"), await rowsIn(".terminals")]).toEqual(["web", ["dev", "logs"], ["直す", "test", "server"]]);
      const first = await attachOf("t1");
      expect([first.resumed, line.attaches.length]).toEqual([false, 1]);

      await tap(".terminals .tab:nth-child(2)");
      await untilShown("test");
      expect([await shown(), (await attachOf("t2")).resumed]).toEqual([["test"], false]);
      expect(line.frames).toContainEqual({ channel: first.channel, kind: "close", reason: null });
      // 打っていなければ、ソフトキーボードは出さない。
      expect(await focused()).toBe("BODY");
      await tap('.keys [aria-label="Esc"]');
      await until(async () => (await typed("t2")) === "\x1b");

      await tap(".top .tabs:not(.terminals) .tab:nth-child(2)");
      await untilShown("書く");
      expect(await page.$(".terminals")).toBeNull();
      // 前に見ていた端末に戻る。
      await tap(".top .tab:nth-child(1)");
      await untilShown("test");
      expect(line.attaches.map(({ terminal }) => terminal)).toEqual(["t1", "t2", "t4", "t2"]);
    });

    test("打っているところで替えると、押したその場で、替えた先の端末に打てる", async () => {
      await openSplit(DEVICES.iphone);
      await tap(screenOf("直す"));
      await page.keyboard.type("one");
      expect(await focused()).toBe("直す");
      // iPhone の Safari は、押したその場でフォーカスしないと、ソフトキーボードをしまう。
      const after = await page.$eval(".terminals .tab:nth-child(3)", (button) => {
        (button as unknown as { click(): void }).click();
        return (button.ownerDocument as unknown as { activeElement: Element }).activeElement.closest(".slot")?.getAttribute("aria-label");
      });
      expect(after).toBe("server");
      await untilShown("server");
      await page.keyboard.type("two");
      await until(async () => (await typed("t3")) === "two");
      expect(await typed("t1")).toBe("one");
    });

    test("縦向きでは、ソフトキーボードが出て低くなっても、見出しと 2 つの段を、重ねずに縦に並べる", async () => {
      await openSplit({ ...DEVICES.iphone, width: 390, height: 844 });
      const boxes = () => Promise.all([".top .bar", ".top .tabs:not(.terminals)", ".terminals", ".stage"].map(rectOf));
      const before = await boxes();
      // シミュレーターの Safari で測った低さ。
      await page.evaluate("showKeyboard(411, 0)");
      const during = await boxes();
      expect(during.slice(0, 3)).toEqual(before.slice(0, 3));
      expect(during.map(({ width }) => width)).toEqual([390, 390, 390, 390]);
      expect(during[3]?.height).toBeGreaterThan(200);
    });

    test("Spaces と Agents を段で替える。どのタブにもない端末も、Spaces の下から開ける", async () => {
      await openPage(DEVICES.iphone);
      await page.waitForSelector('[data-space="web"]');
      expect(await page.$(".agents")).toBeNull();
      expect(await page.$eval(".segments .mark", (mark) => mark.getAttribute("aria-label"))).toBe("Needs you");
      await tap(".segments .tab:nth-child(2)");
      await page.waitForSelector('.agents [data-address="t4"]');
      expect(await page.$("[data-space]")).toBeNull();
      await tap('.agents [data-address="t4"]');
      await untilShown("書く");
      await tap(".back");
      // 見ていた一覧に戻る。
      await page.waitForSelector('.agents [data-address="t4"]', { visible: true });
      await tap(".segments .tab:nth-child(1)");
      await tap('.machine [data-address="loose"]');
      await untilShown("どこにもない");
      expect(await page.$eval(".bar h2", (title) => title.textContent)).toBe("どこにもない");
    });

    test("開き直すと、前に見ていた端末がすぐに出る。大きさは変えない。「一覧」で戻れて、読み直しても一覧のまま", async () => {
      await openSplit(DEVICES.iphone);
      await tap(".terminals .tab:nth-child(2)");
      await untilShown("test");
      await page.close();

      elsewhere = { t2: { cols: 120, rows: 50 } };
      await openPage(DEVICES.iphone, { fresh: false });
      await untilShown("test");
      expect(line.attaches.map(({ terminal, resumed }) => [terminal, resumed])).toEqual([["t2", true]]);
      await tap(".back");
      await page.waitForSelector('[data-space="web"]', { visible: true });
      await page.reload();
      await page.waitForSelector('[data-space="web"]', { visible: true });
      await pause(300);
      expect(line.attaches).toEqual([]);
    });

    test.each([
      { name: "375", width: 375, height: 667 },
      { name: "390", width: 390, height: 844 },
      { name: "横向き", width: 844, height: 390 },
    ])("$name で、行は 44、タブは 36 の高さで、横にはみ出さず、端末の行が残る", async (size) => {
      await openSplit({ ...DEVICES.iphone, ...size });
      const heights = (selector: string) => page.$$eval(selector, (nodes) => [...new Set(nodes.map((node) => node.getBoundingClientRect().height))]);
      expect([await heights(".top .tabs"), await heights(".top .tab")]).toEqual([[44], [36]]);
      expect(await page.evaluate("document.documentElement.scrollWidth")).toBe(size.width);
      expect((await rectOf(".stage")).height).toBeGreaterThan(size.height - 220);
      // 替えた先の段が、見えるところに来る。
      await page.$eval(".terminals .tab:last-child", (button) => (button as unknown as { click(): void }).click());
      await untilShown("server");
      const last = await rectOf(".terminals .tab:last-child");
      expect(last.x + last.width).toBeLessThanOrEqual(size.width);
    });
  });

  // t1 は codex、t4 は Antigravity と名乗ったエージェント。t2 は bash、t3 は node で動かす vite（絵は入れていない）、
  // どのタブにもない端末は、表にないプログラム。
  describe("プログラムごとに、Herdr アプリと同じ絵と名前を出す", () => {
    test("PC の一覧・Agents・タブの段・端末の見出し", async () => {
      await openSplit(DEVICES.desktop);
      await page.waitForSelector('.agents [data-address="t4"]');
      expect(await programsIn(".agents")).toEqual(["Codex: 絵", "Antigravity: 絵"]);
      expect(await programsIn(".machine")).toEqual(["my-tool: 端末の絵"]);
      expect(await programsIn(".tabs")).toEqual(["Codex: 絵", "Antigravity: 絵"]);
      expect(await programsIn(".slot .head")).toEqual(["Codex: 絵", "bash: 単色", "Vite: 端末の絵"]);
    });

    test("iPhone のタブの段と端末の段", async () => {
      await openSplit(DEVICES.iphone);
      expect(await programsIn(".top .tabs:not(.terminals)")).toEqual(["Codex: 絵", "Antigravity: 絵"]);
      expect(await programsIn(".terminals")).toEqual(["Codex: 絵", "bash: 単色", "Vite: 端末の絵"]);
    });
  });
});
