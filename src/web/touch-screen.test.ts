import { expect, test } from "vitest";
import { Terminal } from "@xterm/xterm";
import { tappedPaths } from "./touch-screen.ts";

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
