import { Unicode11Addon } from "@xterm/addon-unicode11";
import { Terminal } from "@xterm/xterm";
import { expect, onTestFinished, test, vi } from "vitest";
import { fitKittyImage, type KittyCell, watchKitty } from "./kitty-layer.ts";

test("24 列 6 行に収める。横長なら上下、縦長なら左右に同じ幅を空ける", () => {
  expect(fitKittyImage({ width: 800, height: 200 }, 240, 120)).toEqual({ x: 0, y: 30, width: 240, height: 60 });
  expect(fitKittyImage({ width: 200, height: 400 }, 240, 120)).toEqual({ x: 90, y: 0, width: 60, height: 120 });
});

/** xterm のバッファは実物を使い、ブラウザに描かせる範囲と画像を記録する。 */
function setup(cols: number, rows: number, image: { cols: number; rows: number }) {
  const xterm = new Terminal({ allowProposedApi: true, cols, rows });
  xterm.loadAddon(new Unicode11Addon());
  xterm.unicode.activeVersion = "11";
  const write = (text: string) => new Promise<void>((done) => xterm.write(text, done));
  // xterm が描いた行。字形を隠すところだけが読む。
  const spans: { textContent: string; style: { visibility?: string } }[][] = [];
  const screen = {
    style: { width: `${cols * 10}px`, height: `${rows * 20}px` },
    append: vi.fn(),
    querySelector: () => ({ children: spans.map((children) => ({ children })) }),
  };
  const canvas = { width: 0, height: 0, getContext: () => ctx };
  const ctx = {
    canvas,
    fillStyle: "",
    fillRect: vi.fn(),
    clearRect: vi.fn(),
    drawImage: vi.fn(),
    rect: vi.fn(),
    save() {},
    beginPath() {},
    clip() {},
    restore() {},
  };
  vi.stubGlobal("devicePixelRatio", 2);
  vi.stubGlobal("document", { createElement: () => canvas });
  onTestFinished(() => {
    vi.unstubAllGlobals();
    xterm.dispose();
  });
  let render: (e: { start: number; end: number }) => void = () => {};
  const onRender: Terminal["onRender"] = (listener) => {
    render = listener;
    return { dispose() {} };
  };
  Object.defineProperty(xterm, "onRender", { value: onRender });
  const bitmap = { width: 40, height: 40 } as ImageBitmap;
  const images = { get: (id: number) => id === 5294751 ? { bitmap, ...image } : null };
  watchKitty(xterm, screen as unknown as HTMLElement, xterm.buffer.active.getNullCell() as KittyCell, images, "#181818");
  return { xterm, screen, spans, canvas, ctx, bitmap, write, render };
}

test("見えている行の印だけに画像を描く。画像がなければ地の色で隠し、印を上書きすると消える", async () => {
  const { xterm, screen, canvas, ctx, bitmap, write, render } = setup(10, 2, { cols: 2, rows: 1 });
  render({ start: 0, end: 1 });
  expect(screen.append).not.toHaveBeenCalled();

  const mark = "\u{10eeee}\u0305\u0305";
  await write(`\x1b[38;2;80;202;159m${mark}\r\n  ${mark}\u{10eeee}\x1b[38;5;42m${mark}\r\n`);
  expect(xterm.buffer.active.viewportY).toBe(1);
  render({ start: 0, end: 1 });
  expect(screen.append).toHaveBeenCalledWith(canvas);
  expect([canvas.width, canvas.height]).toEqual([200, 80]);
  expect(ctx.fillStyle).toBe("#181818");
  expect(ctx.fillRect.mock.calls).toEqual([[40, 0, 40, 40], [80, 0, 20, 40]]);
  expect(ctx.rect.mock.calls).toEqual([[40, 0, 40, 40]]);
  expect(ctx.drawImage.mock.calls).toEqual([[bitmap, 40, 0, 40, 40]]);

  screen.style.width = "50px";
  screen.style.height = "20px";
  render({ start: 1, end: 1 });
  expect(ctx.drawImage).toHaveBeenLastCalledWith(bitmap, 20, 0, 20, 20);
  await write("\x1b[H\x1b[2K");
  ctx.drawImage.mockClear();
  render({ start: 0, end: 0 });
  expect(ctx.clearRect).toHaveBeenLastCalledWith(0, 0, 100, 20);
  expect(ctx.drawImage).not.toHaveBeenCalled();
});

test("Claude Code の 24 列 6 行の印を行ごとにまとめる。途中を消しても残りの画像の位置は変わらない", async () => {
  const { ctx, bitmap, write, render } = setup(80, 24, { cols: 24, rows: 6 });
  const marks = "\u0305\u030d\u030e\u0310\u0312\u033d\u033e\u033f\u0346\u034a\u034b\u034c" +
    "\u0350\u0351\u0352\u0357\u035b\u0363\u0364\u0365\u0366\u0367\u0368\u0369";
  let text = "";
  for (let y = 0; y < 6; y++) {
    text += `\x1b[${9 + y};4H\x1b[38;2;80;202;159m`;
    for (const col of marks) text += `\u{10eeee}${marks[y]}${col}`;
  }
  await write(text);
  render({ start: 0, end: 23 });
  expect(ctx.drawImage).toHaveBeenCalledTimes(6);
  for (let y = 0; y < 6; y++) {
    expect(ctx.rect.mock.calls[y]).toEqual([60, 320 + y * 40, 480, 40]);
    expect(ctx.drawImage.mock.calls[y]).toEqual([bitmap, 180, 320, 240, 240]);
  }
  ctx.drawImage.mockClear();
  ctx.rect.mockClear();
  await write("\x1b[11;16Hx");
  render({ start: 10, end: 10 });
  expect(ctx.rect.mock.calls).toEqual([[60, 400, 240, 40], [320, 400, 220, 40]]);
  expect(ctx.drawImage.mock.calls).toEqual([[bitmap, 180, 320, 240, 240], [bitmap, 180, 320, 240, 240]]);
});

test("マスの外にはみ出す印の字形は描かせず、隣の枠や、同じ色の文字や、カーソルと背景色だけの空白は残す", async () => {
  const { spans, write, render } = setup(10, 1, { cols: 2, rows: 1 });
  const mark = "\u{10eeee}\u0305\u0305";
  await write(`\x1b[38;2;80;202;159m${mark}`);
  const row = [`${mark}\u{10eeee}\u0305\u030d`, ` ${mark} `, "│", `${mark}x`, " ", "\u00a0\u00a0"].map((textContent) => ({ textContent, style: {} as { visibility?: string } }));
  spans.push(row);
  render({ start: 0, end: 0 });
  expect(row.map(({ style }) => style.visibility)).toEqual(["hidden", "hidden", undefined, undefined, undefined, undefined]);
});
