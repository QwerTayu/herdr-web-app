import { describe, expect, test } from "vitest";
import { type BufferLike, collectLogicalLine, findLinkAtCell, findLinksInBuffer, findPathsInLine, resolveTerminalPath } from "./terminal-links.ts";

describe("findPathsInLine", () => {
  test("絶対パスと行の中の位置を見つける", () => {
    const line = "open /Users/me/docs/guide.md now";
    const found = findPathsInLine(line);
    expect(found).toEqual([{ start: 5, end: 28, text: "/Users/me/docs/guide.md", path: "/Users/me/docs/guide.md" }]);
  });

  test("~/ で始まるパスと相対パスを見つける", () => {
    const line = "~/Desktop/shot.png ./images/a.png ../README.md src/web/app.ts";
    expect(findPathsInLine(line).map((f) => f.path)).toEqual([
      "~/Desktop/shot.png",
      "./images/a.png",
      "../README.md",
      "src/web/app.ts",
    ]);
  });

  test("ビューアーで開ける拡張子の単体ファイル名を拾い、ふつうのドット語は拾わない", () => {
    const line = "console.log README.md v1.2.3 diagram.png report.pdf obj.prop";
    expect(findPathsInLine(line).map((f) => f.path)).toEqual(["README.md", "diagram.png", "report.pdf"]);
  });

  test("空白を含むパス（引用符付き・バックスラッシュエスケープ）と日本語の名前を見つける", () => {
    const line = `ls "/Users/me/My Photos/夏 2026.png" '/tmp/a b.pdf' /tmp/my\\ file.md ./資料/議事録.md`;
    expect(findPathsInLine(line).map((f) => f.path)).toEqual([
      "/Users/me/My Photos/夏 2026.png",
      "/tmp/a b.pdf",
      "/tmp/my file.md",
      "./資料/議事録.md",
    ]);
  });

  test(":12 や :12:3 の行番号・列番号付きパスは範囲に含め、path から外す", () => {
    const line = "Error at src/web/app.ts:42:5 and /tmp/日本語.md:10 (README.md:3)";
    const found = findPathsInLine(line);
    expect(found.map((f) => ({ text: f.text, path: f.path }))).toEqual([
      { text: "src/web/app.ts:42:5", path: "src/web/app.ts" },
      { text: "/tmp/日本語.md:10", path: "/tmp/日本語.md" },
      { text: "README.md:3", path: "README.md" },
    ]);
  });

  test("URL・日付・分数・記号だけのものは対象外にする", () => {
    const line =
      "https://example.com/a/b.png http://127.0.0.1:5180/x.md file:///tmp/a.png [web](https://example.com/p.md) mailto:a@b.com 2026/12/08 1/2 //comment / ./ ../ ~/";
    expect(findPathsInLine(line)).toEqual([]);
  });

  test("括弧や末尾の句読点、key= の後ろからパスを取り出す", () => {
    const line = "See (/tmp/a(1).png), --out=./out/pic.png and /tmp/notes.md.";
    expect(findPathsInLine(line).map((f) => f.path)).toEqual(["/tmp/a(1).png", "./out/pic.png", "/tmp/notes.md"]);
  });
});

describe("resolveTerminalPath", () => {
  const base = { cwd: "/Users/me/project", home: "/Users/me" };

  test("絶対パス・~/・相対パスを正規化して絶対パスに直す", () => {
    expect(resolveTerminalPath("/tmp/a/../b.png", base)).toBe("/tmp/b.png");
    expect(resolveTerminalPath("~/Desktop/shot.png", base)).toBe("/Users/me/Desktop/shot.png");
    expect(resolveTerminalPath("./docs/guide.md", base)).toBe("/Users/me/project/docs/guide.md");
    expect(resolveTerminalPath("../shared/a.pdf", base)).toBe("/Users/me/shared/a.pdf");
    expect(resolveTerminalPath("README.md", base)).toBe("/Users/me/project/README.md");
  });

  test("基準がない・NUL がある・長すぎる・- で始まる・ルートより上へ抜けるものは null", () => {
    expect(resolveTerminalPath("~/a.md", { cwd: "/tmp", home: null })).toBeNull();
    expect(resolveTerminalPath("a.md", { cwd: null, home: "/Users/me" })).toBeNull();
    expect(resolveTerminalPath("/tmp/a\0b", base)).toBeNull();
    expect(resolveTerminalPath(`/${"a".repeat(4097)}`, base)).toBeNull();
    expect(resolveTerminalPath("-rf", base)).toBeNull();
    expect(resolveTerminalPath("/../../etc/passwd", base)).toBeNull();
  });
});

/** 全角文字（幅 2）と折り返しを模擬する簡易バッファ。 */
function makeBuffer(rows: readonly { readonly text: string; readonly wrapped?: boolean }[]): BufferLike {
  const lines = rows.map(({ text, wrapped = false }) => {
    const cells: { chars: string; width: number }[] = [];
    for (const ch of text) {
      const wide = /[^\x00-\x7f]/.test(ch);
      cells.push({ chars: ch, width: wide ? 2 : 1 });
      if (wide) cells.push({ chars: "", width: 0 });
    }
    return {
      isWrapped: wrapped,
      length: cells.length,
      getCell: (x: number) => {
        const cell = cells[x];
        return cell ? { getChars: () => cell.chars, getWidth: () => cell.width } : undefined;
      },
    };
  });
  return { length: lines.length, getLine: (y) => lines[y] };
}

describe("バッファのセル位置計算（全角文字・折り返し）", () => {
  test("全角文字の後ろにあるパスの 1-based セル列がずれない", () => {
    const buffer = makeBuffer([{ text: "図: /tmp/絵.png" }]);
    // "図"(1-2), ":"(3), " "(4), "/"(5) ... "絵"(10-11), "."(12), "p"(13), "n"(14), "g"(15)
    const links = findLinksInBuffer(buffer, 0);
    expect(links).toEqual([{ start: { x: 5, y: 1 }, end: { x: 15, y: 1 }, text: "/tmp/絵.png", path: "/tmp/絵.png" }]);
    expect(findLinkAtCell(buffer, { x: 4, y: 1 })).toBeNull();
    expect(findLinkAtCell(buffer, { x: 5, y: 1 })?.path).toBe("/tmp/絵.png");
    expect(findLinkAtCell(buffer, { x: 11, y: 1 })?.path).toBe("/tmp/絵.png");
    expect(findLinkAtCell(buffer, { x: 16, y: 1 })).toBeNull();
  });

  test("複数行に折り返したパスを 1 つのリンクとして見つけ、どちらの行を押しても拾える", () => {
    const buffer = makeBuffer([
      { text: "see /Users/me/very" },
      { text: "/long/path.pdf", wrapped: true },
    ]);
    const logical = collectLogicalLine(buffer, 1);
    expect(logical?.text).toBe("see /Users/me/very/long/path.pdf");
    const links = findLinksInBuffer(buffer, 0);
    expect(links).toEqual([
      { start: { x: 5, y: 1 }, end: { x: 14, y: 2 }, text: "/Users/me/very/long/path.pdf", path: "/Users/me/very/long/path.pdf" },
    ]);
    expect(findLinkAtCell(buffer, { x: 6, y: 1 })?.path).toBe("/Users/me/very/long/path.pdf");
    expect(findLinkAtCell(buffer, { x: 3, y: 2 })?.path).toBe("/Users/me/very/long/path.pdf");
    expect(findLinkAtCell(buffer, { x: 15, y: 2 })).toBeNull();
  });
});
