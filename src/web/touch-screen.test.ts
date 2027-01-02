import { afterEach, expect, test, vi } from "vitest";
import { Terminal } from "@xterm/xterm";
import { tappedPaths, TouchScreen } from "./touch-screen.ts";

afterEach(() => vi.unstubAllGlobals());

const write = (term: Terminal, text: string) => new Promise<void>((done) => term.write(text, done));
const link = (uri: string, label: string) => `\x1b]8;;${uri}\x07${label}\x1b]8;;\x07`;

/** 20 桁 4 行、1 セル 8x17 px の画面に、指のイベントを渡す。 */
function touchable() {
  class Screen extends EventTarget {
    closest() { return null; }
    querySelector() { return this; }
    getBoundingClientRect() { return { left: 0, top: 0, width: 160, height: 68 }; }
  }
  vi.stubGlobal("Element", Screen);
  vi.stubGlobal("requestAnimationFrame", () => 1);
  const term = new Terminal({ cols: 20, rows: 4, allowProposedApi: true });
  const element = new Screen();
  Object.defineProperty(term, "element", { value: element });
  const opened: (readonly string[])[] = [];
  const host = { scrollsItself: () => false, scrollsSideways: () => false, scrollSideways() {}, openPath: (paths: readonly string[]) => void opened.push(paths) };
  new TouchScreen(term, host, false).watch(element as unknown as HTMLElement);
  /** ブラウザに任せなければ true。 */
  const fire = (name: string, clientX: number, clientY: number): boolean => {
    const touches = name === "touchstart" ? [{ clientX, clientY }] : [];
    return !element.dispatchEvent(Object.assign(new Event(name, { cancelable: true }), { touches }));
  };
  return { term, opened, fire };
}

test("直上を優先し、空きセルからは px で近い方だけを拾う", async () => {
  const term = new Terminal({ cols: 20, rows: 3 });
  await new Promise<void>((done) => term.write("./a    ./b\r\n   ./c", done));
  const tap = (x: number, y: number) => tappedPaths(term, x, y, 160, 60);
  expect(tap(23, 19)).toEqual(["./a"]);
  expect(tap(32, 17)).toEqual(["./c"]);
  expect(tap(48, 3)).toEqual(["./b"]);
  expect(tap(96, 3)).toBeNull();
  // 隣の行の真ん中は、その行を押したもの。
  expect(tap(4, 30)).toBeNull();
  expect(tap(4, 27)).toEqual(["./a"]);
  term.dispose();
});

test("OSC 8 の相対・絶対パスを復号し、表示の文字から拾ったものは使わない", async () => {
  const term = new Terminal({ cols: 40, rows: 3 });
  const osc = (uri: string) => "\x1b]8;;" + uri + "\x07./label.ts\x1b]8;;\x07";
  const lines = ["src/web/pointer.ts:12#L12", "/a%20b", "file://example.com/a%23b"].map(osc);
  await new Promise<void>((done) => term.write(lines.join("\r\n"), done));
  for (const [i, path] of ["src/web/pointer.ts", "/a b", "/a#b"].entries()) {
    expect(tappedPaths(term, 5, i * 20 + 10, 320, 60)).toEqual([path]);
  }
  term.dispose();
});

test("指を当てている間に画面が流れても、触れたときに下にあったパスを開く", async () => {
  const { term, opened, fire } = touchable();
  await write(term, "one\r\n./wanted.png\r\n./other.png\r\nlast");
  fire("touchstart", 20, 25);
  await write(term, "\r\nnew line");
  fire("touchend", 20, 25);
  expect(opened).toEqual([["./wanted.png"]]);
});

test("取り消された指では、パスを開かない", async () => {
  const { term, opened, fire } = touchable();
  await write(term, "./a.png");
  fire("touchstart", 20, 8);
  expect(fire("touchcancel", 20, 8)).toBe(false);
  expect(opened).toEqual([]);
});

test.each(["https://example.com/x", "mailto:a@example.com", "file:///bad%"])("行き先 %s が付いた文字は、パスに見えてもパスとして開かない", async (uri) => {
  const { term, opened, fire } = touchable();
  await write(term, link(uri, "README.md"));
  fire("touchstart", 20, 8);
  expect(fire("touchend", 20, 8)).toBe(false);
  expect(opened).toEqual([]);
});

test("https のリンクの真上のタップは、横や上の行のパスに取られない", async () => {
  const { term, opened, fire } = touchable();
  const site = link("https://example.com/x", "site");
  await write(term, `${site} ./a.png\r\n${site}`);
  for (const [x, y] of [[28, 8], [12, 21]] as const) {
    fire("touchstart", x, y);
    expect(fire("touchend", x, y)).toBe(false);
  }
  expect(opened).toEqual([]);
});

test.each([["pointer.ts:12", ["pointer.ts"]], ["README.md:3:1", ["README.md"]], ["tel:12", null]])("フォルダのない行き先 %s", async (uri, paths) => {
  const { term } = touchable();
  await write(term, link(uri, "label"));
  expect(tappedPaths(term, 20, 8, 160, 68)).toEqual(paths);
});

test.each(["file:///", ".", "-rf", "file:///tmp/a%0Ab.txt", `/${"a".repeat(5000)}`])("開けない行き先 %#は、リンクにしない", async (uri) => {
  const { term } = touchable();
  await write(term, link(uri, "./label.ts"));
  expect(tappedPaths(term, 20, 8, 160, 68)).toBeNull();
});
