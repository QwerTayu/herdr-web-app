import type { ILink, ILinkProvider, Terminal as Xterm } from "@xterm/xterm";
import { expect, onTestFinished, test, vi } from "vitest";
import { encodeBase64 } from "../protocol/base64.ts";
import type { AttachStream } from "../protocol/index.ts";
import { type KittyCell, kittyMark } from "./kitty-layer.ts";
import { isLinkModifier, Screen } from "./screen.ts";
import { terminal } from "./test/fake-hub.ts";

const created: Xterm[] = vi.hoisted(() => []);
const providers: ILinkProvider[] = vi.hoisted(() => []);
vi.mock("@xterm/xterm", async (importOriginal) => {
  const original = await importOriginal<typeof import("@xterm/xterm")>();
  return {
    Terminal: class extends original.Terminal {
      constructor(options: ConstructorParameters<typeof original.Terminal>[0]) {
        super(options);
        created.push(this);
      }
      override registerLinkProvider(provider: ILinkProvider) {
        providers.push(provider);
        return super.registerLinkProvider(provider);
      }
    },
  };
});

function show() {
  const typed: string[] = [];
  const replied: string[] = [];
  const opened: string[] = [];
  let receive: (data: Uint8Array) => void = () => {};
  let consumed = 0;
  const stream: AttachStream = {
    terminal: terminal("t1", { cols: 80, rows: 24 }),
    onData: (listener) => {
      receive = listener;
    },
    onClose() {},
    write() {},
    reply: (data) => replied.push(new TextDecoder().decode(data)),
    resize() {},
    focus() {},
    consumed: (bytes) => {
      consumed += bytes;
    },
    close() {},
  };
  const screen = new Screen({
    pressed() {},
    isChosen: () => true,
    typed: (text) => typed.push(text),
    typedBytes() {},
    pasted() {},
    pastedFiles() {},
    focused() {},
    fitted() {},
    openPath: (raw) => opened.push(...raw),
  });
  screen.show(stream);
  const xterm = created.at(-1);
  const provider = providers.at(-1);
  if (!xterm || !provider) throw new Error("xterm が作られていない");
  return {
    screen,
    stream,
    xterm,
    provider,
    typed,
    replied,
    opened,
    /** プログラムの出力が届き、xterm が読み終えるまで待つ。 */
    async output(text: string) {
      const before = consumed;
      const data = new TextEncoder().encode(text);
      receive(data);
      await vi.waitUntil(() => consumed === before + data.length);
    },
  };
}

test("xterm が自分で返す応答と、人が打ったものを、別に伝える", async () => {
  const { xterm, typed, replied, output } = show();
  await output("\x1b[c\x1b[6n");
  xterm.input("ls");
  await output("\x1b[5n");
  xterm.input("\r");
  expect(replied).toEqual(["\x1b[?1;2c", "\x1b[1;1R", "\x1b[0n"]);
  expect(typed).toEqual(["ls", "\r"]);
});

test("kitty の問い合わせを前後の xterm の応答と順に返し、合図だけのかたまりにも CREDIT を返す", async () => {
  const { xterm, typed, replied, output } = show();
  const query = "\x1b_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\";
  await output(`前\x1b[5n${query}\x1b[c後`);
  await output("\x1b_");
  await output(query.slice(2));
  expect(replied).toEqual(["\x1b[0n", "\x1b_Gi=31;OK\x1b\\", "\x1b[?1;2c", "\x1b_Gi=31;OK\x1b\\"]);
  expect(typed).toEqual([]);
  expect(xterm.buffer.active.getLine(0)?.translateToString(true)).toBe("前後");
});

test("画像を送る途中でプログラムが止まっても、続くシェルの出力が端末に出て、CREDIT も返る", async () => {
  const { xterm, output } = show();
  await output("\x1b_Ga=T,U=1,q=2,f=100,i=42,c=4,r=2,m=1;iVBORw0KGgo");
  await output("\x1b[31m^C\x1b[m\r\n\x1b[32m$\x1b[m ls\r\nREADME.md\r\n");
  expect([0, 1, 2].map((y) => xterm.buffer.active.getLine(y)?.translateToString(true))).toEqual(["^C", "$ ls", "README.md"]);
});

test("kitty の印を実際の xterm のセルから読む。色や行が変わると左の印の続きにしない", async () => {
  const { xterm, output } = show();
  const mark = "\u{10eeee}";
  await output(`\x1b[9;4H\x1b[38;2;80;202;159m${mark}\u0305\u0305`);
  await output(`\x1b[38;5;42m${mark}\u030d\u0305\u030e${mark}${mark}\u030d${mark}\u030d\u0310${mark}\u030e`);
  // xterm は下線を引くときだけ下線の色をセルに残す。
  await output(`\x1b[38;5;43m${mark}\x1b[4;58;5;3m${mark}`);
  const line = xterm.buffer.active.getLine(8)!;
  const cell = xterm.buffer.active.getNullCell() as KittyCell;
  let left: ReturnType<typeof kittyMark> = null;
  const marks = [];
  for (let x = 3; x < 11; x++) {
    line.getCell(x, cell);
    left = kittyMark(cell, left);
    marks.push(left && [left.id, left.row, left.col]);
  }
  expect(marks).toEqual([
    [5294751, 0, 0],
    [33554474, 1, 0],
    [33554474, 1, 1],
    [33554474, 1, 2],
    [33554474, 1, 3],
    [42, 2, 0],
    [43, 0, 0],
    [43, 0, 0],
  ]);
});

test("つなぎ直しでは画像を残し、別の端末に替えたときと画面を捨てたときには閉じる", async () => {
  const { screen, stream, output } = show();
  const close = vi.fn();
  vi.stubGlobal("createImageBitmap", async () => ({ width: 1, height: 1, close }));
  vi.stubGlobal("ImageData", class { data = new Uint8ClampedArray(4); });
  onTestFinished(() => { vi.unstubAllGlobals(); });
  const image = "\x1b_Ga=T,U=1,i=1,c=1,r=1,f=32,s=1,v=1;AQIDBA==\x1b\\";
  await output(image);
  screen.show({ ...stream });
  await output("same");
  expect(close).not.toHaveBeenCalled();
  screen.show({ ...stream, terminal: terminal("t2") });
  await output(image);
  expect(close).toHaveBeenCalledTimes(1);
  screen.dispose();
  await vi.waitUntil(() => close.mock.calls.length === 2);
});

test("絵文字を、core と同じ 2 桁に数える", async () => {
  const { xterm, output } = show();
  await output("✅|日|");
  expect(Array.from({ length: 6 }, (_, x) => xterm.buffer.active.getLine(0)?.getCell(x)?.getChars())).toEqual([
    "✅",
    "",
    "|",
    "日",
    "",
    "|",
  ]);
});

test("xterm の中の表で、ambiguous な記号を 1 セル、全角を 2 セルと数える", () => {
  const { xterm } = show();
  // glyph-fit.ts は、字形を縮めてよいかをこの数えで決める。公開の API にないので、中から借りている。
  const { unicodeService } = (xterm as unknown as { _core: { unicodeService: { wcwidth(cp: number): number } } })._core;
  const cells = (cp: number) => unicodeService.wcwidth(cp);
  expect([0x2460, 0x2121, 0x2235].map(cells)).toEqual([1, 1, 1]); // ① ℡ ∵
  expect([0x8868, 0x3042, 0x1f600].map(cells)).toEqual([2, 2, 2]); // 表 あ 😀
});

test("プログラムがフォーカスの報告を頼んでも、xterm の報告は送らない。core が報告する", async () => {
  const { typed, replied, output } = show();
  await output("\x1b[?1004h");
  expect([...typed, ...replied]).toEqual([]);
});

test("同じ画面に別の端末を写すと、前の端末が頼んだキーの形を忘れる", async () => {
  const { screen, stream, output } = show();
  await output("\x1b[>5u");
  expect(screen.modes.disambiguate).toBe(true);
  screen.show({ ...stream, terminal: terminal("t2") });
  await output("$ ");
  expect(screen.modes.disambiguate).toBe(false);
});

test("捨てた画面にキーが遅れて届いても、xterm の後片付けのあとに物を足さない", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  const screen = new Screen({ typed() {}, resized() {}, pressed() {} } as unknown as ConstructorParameters<typeof Screen>[0]);
  const xterm = created.at(-1)!;
  screen.dispose();
  await new Promise<void>((resolve) => xterm.write("", resolve));
  expect(screen.modes.disambiguate).toBe(false);
  expect(warn).not.toHaveBeenCalled();
});

test("kitty keyboard protocol の問い合わせには答えない。頼まれても、すべてのキーは送り分けられない", async () => {
  const { replied, output } = show();
  await output("\x1b[>5u\x1b[?u\x1b[c");
  expect(replied).toEqual(["\x1b[?1;2c"]);
});

/** ページがクリップボードに書いた文字。 */
function watchClipboard(): string[] {
  const written: string[] = [];
  vi.stubGlobal("navigator", { clipboard: { writeText: async (text: string) => void written.push(text) } });
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  return written;
}

const base64 = (text: string) => encodeBase64(new TextEncoder().encode(text));

test.each([
  ["BEL で終わる", `\x1b]52;c;${base64("日本語 text")}\x07`],
  ["ST で終わる", `\x1b]52;c;${base64("日本語 text")}\x1b\\`],
  ["選ぶ先が空", `\x1b]52;;${base64("日本語 text")}\x07`],
  ["選ぶ先が primary", `\x1b]52;p;${base64("日本語 text")}\x07`],
  ["選ぶ先が select", `\x1b]52;s;${base64("日本語 text")}\x07`],
])("プログラムが OSC 52 で頼んだ文字を、クリップボードに書く（%s）", async (_, sequence) => {
  const written = watchClipboard();
  const { xterm, typed, replied, output } = show();
  await output(`${sequence}done`);
  expect(written).toEqual(["日本語 text"]);
  expect([...typed, ...replied]).toEqual([]);
  expect(xterm.buffer.active.getLine(0)?.translateToString(true)).toBe("done");
});

test("OSC 52 で読む頼みには答えない。書けない頼みと、1 MiB を超えるものは書かない", async () => {
  const written = watchClipboard();
  const { typed, replied, output } = show();
  await output("\x1b]52;c;?\x07");
  await output("\x1b]52;c;not base64\x07");
  await output("\x1b]52;c;\x07");
  await output("\x1b]52;x;eA==\x07");
  await output(`\x1b]52;c;${base64("x".repeat(1024 * 1024 + 1))}\x07`);
  await output(`\x1b]52;c;${base64("x".repeat(1024 * 1024))}\x07`);
  expect(written.map((text) => text.length)).toEqual([1024 * 1024]);
  expect([...typed, ...replied]).toEqual([]);
});

test("isLinkModifier は Mac で Cmd、ほかで Ctrl だけを受け入れる", () => {
  expect(isLinkModifier({ metaKey: true, ctrlKey: false, altKey: false }, "MacIntel")).toBe(true);
  expect(isLinkModifier({ metaKey: false, ctrlKey: true, altKey: false }, "MacIntel")).toBe(false);
  expect(isLinkModifier({ metaKey: false, ctrlKey: false, altKey: false }, "MacIntel")).toBe(false);
  expect(isLinkModifier({ metaKey: false, ctrlKey: true, altKey: false }, "Linux x86_64")).toBe(true);
  expect(isLinkModifier({ metaKey: true, ctrlKey: false, altKey: false }, "Win32")).toBe(false);
  expect(isLinkModifier({ metaKey: true, ctrlKey: false, altKey: true }, "MacIntel")).toBe(false);
});

test("リンクのクリックは修飾キーがあるときだけ開き、ふつうのクリックでは何もしない", async () => {
  const { provider, opened, output } = show();
  await output("図: /tmp/shot.png:12 https://example.com/a.png");
  const links = await new Promise<ILink[] | undefined>((resolve) => provider.provideLinks(1, resolve));
  expect(links?.map((l) => ({ text: l.text, range: l.range }))).toEqual([
    { text: "/tmp/shot.png:12", range: { start: { x: 5, y: 1 }, end: { x: 20, y: 1 } } },
  ]);

  const link = links?.[0];
  if (!link) throw new Error("link が見つからない");

  // 修飾キーなし: 何も起きない（端末の通常のクリックを妨げない）
  let prevented = false;
  link.activate({ metaKey: false, ctrlKey: false, altKey: false, preventDefault: () => (prevented = true) } as unknown as MouseEvent, link.text);
  expect(opened).toEqual([]);
  expect(prevented).toBe(false);

  // 実行環境の修飾キーあり（Node 環境は navigator.platform が空なので Ctrl）
  const isMac = /^(Mac|iP)/.test(globalThis.navigator?.platform ?? "");
  link.activate(
    { metaKey: isMac, ctrlKey: !isMac, altKey: false, preventDefault: () => (prevented = true) } as unknown as MouseEvent,
    link.text,
  );
  expect(opened).toEqual(["/tmp/shot.png"]);
  expect(prevented).toBe(true);
});

test("幅46で分かれた OSC 8 の範囲だけをリンクにし、どの行でも同じファイルだけを開く", async () => {
  const { provider, xterm, opened, output } = show();
  xterm.resize(46, 24);
  const path = "/private/tmp/claude-501/s/261790016861/scratchpad/push-mock/push-mock.png";
  const osc = (label: string) => "\x1b]8;;file://example.com" + path + ":12:3#L12\x07" + label + "\x1b]8;;\x07";
  const parts = ["/private/tmp/claude-501/s/2617", "90016861/scratchpad/push-mock/", "push-mock.png"];
  await output(["  ›      ", "  [image]", "         "].map((prefix, i) =>
    prefix + osc(parts[i]!) + [" (263.7", "KB)", ""][i]).join("\r\n"));
  for (const [i, label] of parts.entries()) {
    const links = await new Promise<ILink[] | undefined>((resolve) => provider.provideLinks(i + 1, resolve));
    expect(links?.map((l) => [l.text, l.range.start.x, l.range.end.x])).toEqual([[label, 10, 9 + label.length]]);
    const mac = /^(Mac|iP)/.test(globalThis.navigator?.platform ?? "");
    opened.length = 0;
    links![0]!.activate({ metaKey: mac, ctrlKey: !mac, preventDefault() {} } as MouseEvent, label);
    expect(opened).toEqual([path]);
  }
});

test("スキームなしの OSC 8 を読み、ほかのスキームと壊れた % は無視する", async () => {
  const { provider, output } = show();
  const targets = ["src/web/pointer.ts", "/a%20b", "https://example.com", "mailto:a", "javascript:x", "file:///bad%"];
  await output(targets.map((target, i) => "\x1b]8;;" + target + "\x07label" + i + "\x1b]8;;\x07").join(" "));
  const links = await new Promise<ILink[] | undefined>((resolve) => provider.provideLinks(1, resolve));
  expect(links?.map((l) => l.text)).toEqual(["label0", "label1"]);
});
