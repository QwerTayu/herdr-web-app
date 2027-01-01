// 日本語入力などで決めた文字が、core に 1 度だけ届くこと。公開するものと同じ画面を、headless の Chrome で確かめる。
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import puppeteer, { type Browser, type CDPSession, type MouseOptions, type Page, type Viewport } from "puppeteer-core";
import { build } from "vite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { FakeFiles, FakeSocket, terminal } from "../../src/web/test/fake-hub.ts";
import { type Bridge, builtPage, startBridge } from "./bridge.ts";
import { CHROME, DEVICES } from "./chrome.ts";

const ROOT = join(import.meta.dirname, "../..");
/** dist/web は、同時に動くほかのテストが読む。 */
const BUILT = "dist/ime-test";
const TRACES = join(import.meta.dirname, "ime-traces");

/** ほかのブラウザで記録した、打っている間のイベント。`turn` が同じものは、間に setTimeout の関数が動かずに続けて届いた。 */
type Trace = {
  readonly name: string;
  /** core に届くはずの文字。同じことを普通の入力欄ですると入る文字に、Enter などのキーを足したもの。 */
  readonly typed: string;
  readonly events: readonly RecordedEvent[];
};
type RecordedEvent = {
  readonly turn: number;
  readonly type: string;
  readonly prevented: boolean;
  /** イベントが届いたときの、入力欄の中身。 */
  readonly value: string;
  readonly selection: readonly [number, number];
  /** 端末ではなく、ページのほかの欄に起きた。 */
  readonly other?: true;
  readonly [field: string]: unknown;
};
type TraceFile = { readonly from: string; readonly traces: readonly Trace[] };

/**
 * 入力欄の中身をブラウザの代わりに変えながら、記録したイベントを順に起こす。
 * 記録と違う止め方をしたイベントと、記録と違う中身にした所を返す。その先は、記録したブラウザで起きることと違う。
 */
const REPLAY = `async (events) => {
  const field = document.activeElement;
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const differences = [];
  const elsewhere = document.body.appendChild(document.createElement("textarea"));
  let turn = events[0].turn;
  let before = field.value;
  for (const { turn: now, type, value, selection, prevented, other, ...init } of events) {
    if (now !== turn) await wait(5);
    turn = now;
    if (field.value !== before && field.value !== value) differences.push(type + " の前の中身 " + field.value);
    if (field.value !== value) field.value = value;
    before = value;
    const target = other ? elsewhere : field;
    if (type === "focus" || type === "blur") {
      target[type]();
      continue;
    }
    if (type === "pointerdown") {
      target.dispatchEvent(new PointerEvent(type, { bubbles: true }));
      continue;
    }
    field.setSelectionRange(...selection);
    const Type = type.startsWith("key") ? KeyboardEvent : type.startsWith("composition") ? CompositionEvent : InputEvent;
    const event = new Type(type, { bubbles: true, composed: true, cancelable: type !== "input", ...init });
    field.dispatchEvent(event);
    if (event.defaultPrevented !== prevented) differences.push(type + " " + (init.key ?? init.inputType));
  }
  await wait(50);
  return differences;
}`;

describe.skipIf(!existsSync(CHROME))("日本語入力", { timeout: 30_000 }, () => {
  let bridge: Bridge;
  let browser: Browser;
  let page: Page;
  let line: FakeSocket;
  let channel: number;

  beforeAll(async () => {
    await build({
      configFile: join(ROOT, "vite.config.ts"),
      root: join(ROOT, "src/web"),
      build: { outDir: join(ROOT, BUILT) },
      logLevel: "warn",
    });
    const core = { silent: false, refuseHello: null, terminals: [terminal("t1")], files: new FakeFiles() };
    const box = (receive: (bytes: Uint8Array) => void, closed: (code: number) => void) => {
      const socket = new FakeSocket("ws://core/ws/box", core);
      socket.addEventListener("message", (event) => receive(new Uint8Array((event as MessageEvent).data)));
      socket.addEventListener("close", () => closed(1011));
      socket.open();
      line = socket;
      return { write: (bytes: Uint8Array) => socket.send(bytes), end() {} };
    };
    bridge = await startBridge(0, { box }, () => builtPage(BUILT));
    browser = await puppeteer.launch({ executablePath: CHROME, headless: true });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await bridge?.close();
  });

  beforeEach(() => openTerminal());
  afterEach(() => page.browserContext().close());

  async function openTerminal(platform = "MacIntel", viewport: Viewport = DEVICES.desktop): Promise<void> {
    page = await (await browser.createBrowserContext()).newPage();
    page.setDefaultTimeout(10_000);
    await page.setViewport(viewport);
    await page.setUserAgent({ platform });
    await page.goto(bridge.url);
    await page.locator('[data-address="t1"]').click();
    const attach = await until(() => line.attaches[0]);
    attach.accept();
    channel = attach.channel;
    line.data(channel, "$ ");
    await page.waitForFunction('document.querySelector(".xterm-rows").textContent.includes("$")');
    // 指で使う画面では、端末を触るまでフォーカスしない。
    if (viewport.hasTouch) await page.tap(".xterm-screen");
    await page.waitForSelector(".xterm-helper-textarea:focus");
  }

  const until = <T>(read: () => T) => vi.waitUntil(read, { timeout: 10_000 });

  /** 打ち終わってから「!」を打ち、それが届くまでに届いた文字。遅れて 2 度めが届かないことも見る。 */
  async function typedSoFar(): Promise<string> {
    await page.evaluate("new Promise((resolve) => setTimeout(resolve, 50))");
    await page.focus(".xterm-helper-textarea");
    await page.keyboard.type("!");
    await until(() => line.typed(channel).endsWith("!"));
    return line.typed(channel).slice(0, -1);
  }

  const files = readdirSync(TRACES).map((file): TraceFile => JSON.parse(readFileSync(join(TRACES, file), "utf8")));
  describe.each(files)("$from", ({ traces }) => {
    test.each(traces)("$name", async ({ events, typed }) => {
      const differences = await page.evaluate(`(${REPLAY})(${JSON.stringify(events)})`);
      expect(await typedSoFar()).toBe(typed);
      // 違えば、直した画面で記録し直す。
      expect(differences).toEqual([]);
    });
  });

  describe("この Chrome が起こす本物のイベント", () => {
    let cdp: CDPSession;
    const connect = async () => {
      cdp = await page.createCDPSession();
    };
    beforeEach(connect);

    /** 変換中の文字を見せる。 */
    const compose = (text: string) =>
      cdp.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
    /** 変換中ならその文字を決め、変換中でなければそのまま入れる。 */
    const commit = (text: string) => cdp.send("Input.insertText", { text });
    /** IME が受け取ったキー。 */
    const imeKey = async (code: string) => {
      for (const type of ["rawKeyDown", "keyUp"] as const) {
        await cdp.send("Input.dispatchKeyEvent", { type, code, key: "Process", windowsVirtualKeyCode: type === "keyUp" ? 13 : 229 });
      }
    };

    test("Enter で決める。間を空けずに次の Enter を打っても、決めた文字が欠けない", async () => {
      await imeKey("KeyA");
      await compose("しんちょくを");
      await compose("進捗を");
      // ページが忙しい間に届いたものを、ブラウザは、setTimeout の関数を間に動かさずに続けて処理する。
      const busy = page.evaluate("for (const end = performance.now() + 300; performance.now() < end; );");
      const enter = () => page.keyboard.press("Enter");
      await Promise.all([busy, commit("進捗を"), enter(), compose("か"), compose("確認"), commit("確認"), enter()]);
      expect(await typedSoFar()).toBe("進捗を\r確認\r");
    });

    test("続けて打って決める", async () => {
      await compose("赤");
      await Promise.all([commit("赤"), compose("あ"), compose("青"), commit("青")]);
      expect(await typedSoFar()).toBe("赤青");
    });

    test("変換をやめる。1 文字ずつ消して、すべて消す", async () => {
      await compose("あい");
      await compose("");
      await compose("あい");
      await compose("あ");
      await compose("");
      await page.keyboard.press("Backspace");
      expect(await typedSoFar()).toBe("\x7f");
    });

    test("変換中に、IME が受け取らないキーを押す", async () => {
      await compose("あいう");
      // 「英数」を左の Command に割り当てていると、変換中にこのキーが届いてから決まる。
      await page.keyboard.press("F7");
      await page.keyboard.press("Meta");
      await commit("あいう");
      expect(await typedSoFar()).toBe("あいう");
    });

    test("変換しないで入る、記号・絵文字・音声入力の文字", async () => {
      await imeKey("Comma");
      await commit("、");
      await commit("👨‍👩‍👧");
      await commit("音声で入れた文");
      expect(await typedSoFar()).toBe("、👨‍👩‍👧音声で入れた文");
    });

    test("入った改行は、Enter として 1 度だけ送り、前の行を変換し直しても、打ち直さない", async () => {
      await commit("ls\n記者\r\n");
      await commit("が");
      await page.evaluate("document.activeElement.setSelectionRange(3, 5)");
      await commit("貴社");
      expect(await typedSoFar()).toBe("ls\r記者\rが貴社");
    });

    test("日本語入力を使わずに、大文字と、Windows のアクセントのキーを打つ", async () => {
      await page.keyboard.type("Ab");
      await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Dead", code: "Quote", windowsVirtualKeyCode: 222 });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Dead", code: "Quote", windowsVirtualKeyCode: 222 });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "é", text: "é", code: "KeyE", windowsVirtualKeyCode: 69 });
      await page.keyboard.press("ArrowLeft");
      expect(await typedSoFar()).toBe("Abé\x1b[D");
    });

    test.each(["Dead", "AltGraph"])("%s のキーのあとに、キーを通さずに文字が入っても、次のキーが届く", async (key) => {
      await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key, code: "Quote", windowsVirtualKeyCode: 222 });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key, code: "Quote", windowsVirtualKeyCode: 222 });
      await commit("é");
      await page.keyboard.press("Enter");
      await page.keyboard.press("ArrowLeft");
      expect(await typedSoFar()).toBe("é\r\x1b[D");
    });

    test("Ctrl を付けた Enter も、テンキーの Enter も、Enter のまま届く", async () => {
      await page.keyboard.down("Control");
      for (const key of ["Enter", "NumpadEnter", "KeyM", "KeyC"] as const) await page.keyboard.press(key);
      await page.keyboard.up("Control");
      await page.keyboard.press("NumpadEnter");
      expect(await typedSoFar()).toBe("\r\r\r\x03\r");
    });

    describe("プログラムが、Ctrl+Enter を見分けられる形で頼んでいるとき", () => {
      const ctrlEnter = async () => {
        await page.keyboard.down("Control");
        await page.keyboard.press("Enter");
        await page.keyboard.up("Control");
      };
      beforeEach(async () => {
        line.data(channel, "\x1b[>5uasked");
        await page.waitForFunction('document.querySelector(".xterm-rows").textContent.includes("asked")');
      });

      test("変換中の Ctrl+Enter は、端末に送らない。決めたあとなら送る", async () => {
        await compose("にほん");
        await ctrlEnter();
        await commit("日本");
        await ctrlEnter();
        expect(await typedSoFar()).toBe("日本\x1b[13;5u");
      });

      test("Ctrl+Enter のあとに、前の文字を変換し直しても、端末の文字を消さない", async () => {
        await commit("記者が");
        await ctrlEnter();
        const caret = { selectionStart: 3, selectionEnd: 3 };
        await cdp.send("Input.imeSetComposition", { text: "貴社が", ...caret, replacementStart: 0, replacementEnd: 3 });
        await commit("貴社が");
        expect(await typedSoFar()).toBe("記者が\x1b[13;5u貴社が");
      });
    });

    test("Shift+Enter のあとに、前の文字を変換し直しても、端末の文字を消さない", async () => {
      await commit("記者が");
      await page.keyboard.down("Shift");
      await page.keyboard.press("Enter");
      await page.keyboard.up("Shift");
      const caret = { selectionStart: 3, selectionEnd: 3 };
      await cdp.send("Input.imeSetComposition", { text: "貴社が", ...caret, replacementStart: 0, replacementEnd: 3 });
      await commit("貴社が");
      expect(await typedSoFar()).toBe("記者が\x1b\r貴社が");
    });

    test("Shift+Enter は、Alt+Enter と同じく改行として届き、Enter は Enter のまま", async () => {
      await page.keyboard.type("ls");
      await page.keyboard.down("Shift");
      await page.keyboard.press("Enter");
      await page.keyboard.up("Shift");
      await page.keyboard.type("-a");
      await page.keyboard.press("Enter");
      expect(await typedSoFar()).toBe("ls\x1b\r-a\r");
    });

    test("IME が、決めた文字を 1 文字消す", async () => {
      await commit("あい");
      const key = { code: "Backspace", key: "Process", windowsVirtualKeyCode: 229 };
      await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...key, commands: ["DeleteBackward"] });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
      expect(await typedSoFar()).toBe("あい\x7f");
    });

    describe("決めた文字を変換し直すと、端末でも書き換わる", () => {
      /** 入力欄の `start` から `end` までを変換し直して、`text` に決める。 */
      const reconvert = async (text: string, start: number, end: number) => {
        const caret = { selectionStart: text.length, selectionEnd: text.length };
        await cdp.send("Input.imeSetComposition", { text, ...caret, replacementStart: start, replacementEnd: end });
        await commit(text);
      };

      test("前の方だけが変わったら、変わらない後ろも打ち直す", async () => {
        await commit("記者が");
        await reconvert("貴社が", 0, 3);
        expect(await typedSoFar()).toBe("記者が\x7f\x7f\x7f貴社が");
      });

      test("途中の文字が減っただけでも、後ろを打ち直す", async () => {
        await commit("行なう");
        await reconvert("行う", 0, 3);
        expect(await typedSoFar()).toBe("行なう\x7f\x7fう");
      });

      test("決めたあとにほかのキーを打っていたら、そのキーの文字を消さない", async () => {
        await commit("会");
        await page.keyboard.type("abc");
        await reconvert("回", 0, 1);
        expect(await typedSoFar()).toBe("会abc回");
      });

      /** 帯は、指で使う画面にだけある。 */
      const openOnPhone = async () => {
        await page.browserContext().close();
        await openTerminal("iPhone", DEVICES.iphone);
        await connect();
      };

      /** 指で押す。帯のキーなら、そのページまでめくっておく。 */
      const tap = async (selector: string) => {
        const { x, y, width, height } = await page.$eval(selector, (node) => {
          node.closest(".page")?.scrollIntoView({ block: "nearest", inline: "start", behavior: "instant" });
          return node.getBoundingClientRect().toJSON();
        });
        await page.touchscreen.tap(x + width / 2, y + height / 2);
      };

      test.each([
        ["Backspace", "\x7f"],
        ["Tab", "\t"],
      ])("決めたあとに帯の %s を押していたら、キーボードで押したときと同じく、前の文字を消さない", async (label, sent) => {
        await openOnPhone();
        await commit("記者が");
        await tap(`.keys [aria-label="${label}"]`);
        await reconvert("貴社が", 0, 3);
        expect(await typedSoFar()).toBe(`記者が${sent}貴社が`);
      });

      test.each([
        [
          "帯の Paste で貼り付けて",
          async () => {
            await page.evaluate(
              `navigator.clipboard.read = async () => [new ClipboardItem({ "text/plain": new Blob(["ls"], { type: "text/plain" }) })]`,
            );
            await tap('.keys [aria-label="Paste"]');
          },
        ],
        [
          "端末に貼り付けて",
          async () => {
            await page.evaluate(`{
              const clipboardData = new DataTransfer();
              clipboardData.setData("text/plain", "ls");
              document.activeElement.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
            }`);
          },
        ],
        [
          "入力欄から送って",
          async () => {
            await tap('.keys [aria-label="Input"]');
            await page.keyboard.type("ls");
            await tap('[aria-label="Send to terminal"]');
            // 端末を触ると、端末に打つほうに戻る。
            await tap(".xterm-screen");
            await page.waitForSelector(".xterm-helper-textarea:focus");
          },
        ],
      ])("決めたあとに%sいたら、前の文字を消さない", async (_, pasteLs) => {
        await openOnPhone();
        await commit("記者が");
        await pasteLs();
        await until(() => line.typed(channel).endsWith("ls"));
        await reconvert("貴社が", 0, 3);
        expect(await typedSoFar()).toBe("記者がls貴社が");
      });

      test("間にほかのキーを打っていても、最後に決めた文字だけなら、書き換わる", async () => {
        await commit("会");
        await page.keyboard.type("abc");
        await commit("う");
        await reconvert("鵜", 1, 2);
        await reconvert("買う", 0, 2);
        expect(await typedSoFar()).toBe("会abcう\x7f鵜買う");
      });
    });

    test("入力欄の途中に入れても、入れた文字だけを送る", async () => {
      await commit("あい");
      // iPhone と iPad では、「空白」を長く押して、入力欄の中のカーソルを動かせる。
      await page.evaluate("document.activeElement.setSelectionRange(1, 1)");
      await commit("う");
      // 入力欄の終わりは「い」、端末の終わりは「う」なので、「い」を変換し直しても、「う」を消さない。
      await page.evaluate("document.activeElement.setSelectionRange(2, 3)");
      await commit("胃");
      expect(await typedSoFar()).toBe("あいう胃");
    });

    describe("端末の文字を選んでから打っても、端末に打ってある文字を消さない", () => {
      /** プログラムが文字を出す。シェルが、打った文字を映したときも同じ。 */
      const show = async (text: string) => {
        line.data(channel, text);
        await page.waitForFunction(`document.querySelector(".xterm-rows").textContent.includes(${JSON.stringify(text)})`);
      };
      /** カーソルのすぐ前の語を押す。 */
      const click = async (options: MouseOptions & { count?: number }) => {
        // xterm は、選んだところを描き直す間、カーソルを大きさのない要素にしておくことがある。
        const cursor = await page.waitForFunction(
          '(({ width, height, x, y }) => width > 0 && { height, x, y })(document.querySelector(".xterm-cursor").getBoundingClientRect())',
        );
        const { x, y, height } = (await cursor.jsonValue()) as { x: number; y: number; height: number };
        await page.mouse.click(x - 10, y + height / 2, options);
      };
      /** xterm は、貼り付けたりコピーしたりできるように、選んだ文字を入力欄に置く。 */
      const selected = (text: string) =>
        page.waitForFunction(`(({ value, selectionStart, selectionEnd }) =>
          value === ${JSON.stringify(text)} && value.slice(selectionStart, selectionEnd) === value)(document.activeElement)`);

      const doubleClick = () => click({ count: 2 });
      const rightClick = () => click({ button: "right" });
      describe.each([
        { way: "Linux でダブルクリックして", platform: "Linux x86_64", select: doubleClick },
        { way: "macOS で右クリックして", platform: "MacIntel", select: rightClick },
        { way: "Windows でダブルクリックしてから右クリックして", platform: "Win32", select: () => doubleClick().then(rightClick) },
      ])("$way", ({ platform, select }) => {
        beforeEach(async () => {
          await page.browserContext().close();
          await openTerminal(platform);
          await connect();
        });

        test("プログラムが出した語を選び、同じ字で始まる語を打つ", async () => {
          await show("進捗");
          await select();
          await selected("進捗");
          await compose("しんこう");
          await commit("進行");
          expect(await typedSoFar()).toBe("進行");
        });

        test("打ったばかりの語を選び、続きを打つ", async () => {
          await compose("しんちょく");
          await commit("進捗");
          await show("進捗");
          await select();
          await selected("進捗");
          await compose("を");
          await commit("を");
          expect(await typedSoFar()).toBe("進捗を");
        });

        test("選んだ語と同じ語を打ち、同じ所を選び直して、続きを打つ", async () => {
          await show("進捗");
          await select();
          await selected("進捗");
          await commit("進捗");
          await select();
          await selected("進捗");
          await commit("を");
          expect(await typedSoFar()).toBe("進捗を");
        });

        // xterm が入力欄を書き換えると、Chrome は、compositionend を起こさずに変換をやめる。IME が持っている文字は、あとで入る。
        test("変換中に選んでも、決めた文字と、続けて打つ文字が届く", async () => {
          await show("word");
          await compose("あい");
          await select();
          await selected("word");
          await commit("あい");
          await commit("、");
          await compose("う");
          await commit("う");
          expect(await typedSoFar()).toBe("あい、う");
        });
      });

      test.each(["", "abc"])("Cmd+A ですべて選んでから、「%s」と打って変換する", async (letters) => {
        await show("word");
        await compose("あい");
        await commit("あい");
        // xterm の入力欄の中身も、すべて選ばれる。
        await page.keyboard.down("Meta");
        await page.keyboard.press("a", { commands: ["selectAll"] });
        await page.keyboard.up("Meta");
        await selected("あい");
        await page.keyboard.type(letters);
        await compose("あう");
        await commit("あう");
        expect(await typedSoFar()).toBe(`あい${letters}あう`);
      });
    });

    test("変換中の文字がカーソルの場所に見え、決まると消える", async () => {
      const shown = () =>
        page.$eval(".composition-view.active", (view) => {
          const { left, top } = view.getBoundingClientRect();
          return { text: view.textContent, left: Math.round(left), top: Math.round(top) };
        });
      await compose("あ");
      await compose("あい");
      const cursor = await page.$eval(".xterm-cursor", (node) => node.getBoundingClientRect().toJSON());
      expect(await shown()).toEqual({ text: "あい", left: Math.round(cursor.left), top: Math.round(cursor.top) });
      // IME は、入力欄の場所に候補の窓を出す。
      const field = await page.$eval(".xterm-helper-textarea", (node) => node.getBoundingClientRect().toJSON());
      expect([Math.round(field.left), Math.round(field.top)]).toEqual([Math.round(cursor.left), Math.round(cursor.top)]);
      await commit("愛");
      expect(await page.$(".composition-view.active")).toBeNull();
    });

    test("変換中にほかの場所を押すと、打った文字は 1 度だけ届く", async () => {
      await compose("あい");
      await page.evaluate("document.activeElement.blur()");
      await page.focus(".xterm-helper-textarea");
      expect(await typedSoFar()).toBe("あい");
    });
  });
});
