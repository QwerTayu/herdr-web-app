import { describe, expect, test } from "vitest";
import { makeBuffer } from "./test/fake-buffer.ts";
import { type CellPos, type BufferLike, collectLogicalLine, findLinksInBuffer, isCellInRange, pathCandidates, findPathsInLine, resolveTerminalPath } from "./terminal-links.ts";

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

  test("日本語の文の中のパスは、読点をまたいで広がらず、パスだけを拾う", () => {
    const line = "- 表に書いてあった、守る人が知っておくべき点が、SECURITY.md";
    expect(findPathsInLine(line)).toEqual([{ start: 25, end: 36, text: "SECURITY.md", path: "SECURITY.md" }]);
  });

  test("読点・句点・全角の括弧を、パスの区切りとして扱う", () => {
    expect(findPathsInLine("ファイルは src/web/app.ts、README.md と docs/setup.md。").map((f) => f.path)).toEqual([
      "src/web/app.ts",
      "README.md",
      "docs/setup.md",
    ]);
    expect(findPathsInLine("（詳しくは docs/hub.ja.md）").map((f) => f.path)).toEqual(["docs/hub.ja.md"]);
    expect(findPathsInLine("「議事録.md」を開く")).toEqual([{ start: 1, end: 7, text: "議事録.md", path: "議事録.md" }]);
    expect(findPathsInLine("図：資料/図.png！")).toEqual([{ start: 2, end: 10, text: "資料/図.png", path: "資料/図.png" }]);
    expect(findPathsInLine("見て　README.md").map((f) => f.path)).toEqual(["README.md"]);
  });

  test("日本語の名前のファイルは、これまでどおり拾う", () => {
    expect(findPathsInLine("資料/図.png と 議事録.md を見た").map((f) => f.path)).toEqual(["資料/図.png", "議事録.md"]);
    // 引用符で囲めば、読点や中黒の入った名前もそのまま拾う。
    expect(findPathsInLine(`open "/tmp/資料、まとめ.md" '山田・鈴木.md'`).map((f) => f.path)).toEqual([
      "/tmp/資料、まとめ.md",
      "山田・鈴木.md",
    ]);
  });

  test("4096 文字を超える候補は、パスとして拾わない", () => {
    const long = `/tmp/${"a".repeat(4096)}.md`;
    expect(findPathsInLine(long)).toEqual([]);
    const fits = `/tmp/${"a".repeat(4000)}.md`;
    expect(findPathsInLine(fits).map((f) => f.path)).toEqual([fits]);
  });
});

describe("長い行でも、パスを探すのに時間をかけすぎない", () => {
  // 行の長さの 2 乗でかかっていたころは、この 3 つが 1.3s・3.9s・2.0s（この Mac での実測）かかっていた。
  // 直したあとは 32ms 未満。CI の揺れで落ちないように、どちらからも離した値にしてある。
  const BUDGET_MS = 200;

  const tookMs = (line: string): number => {
    const at = performance.now();
    findPathsInLine(line);
    return performance.now() - at;
  };

  test("JSON を二重に文字列にした 9 万文字の行", () => {
    const obj = Object.fromEntries(Array.from({ length: 2800 }, (_, i) => [`key${i}`, `value number ${i}`]));
    const line = JSON.stringify(JSON.stringify(obj));
    expect(line.length).toBeGreaterThan(90_000);
    expect(tookMs(line)).toBeLessThan(BUDGET_MS);
  });

  test("閉じ括弧が 4 万個続く行", () => {
    expect(tookMs(`/a${")".repeat(40_000)}`)).toBeLessThan(BUDGET_MS);
  });

  test("引用符とバックスラッシュが 4 万組続く行", () => {
    expect(tookMs('"\\'.repeat(40_000))).toBeLessThan(BUDGET_MS);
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

const linkAt = (buffer: BufferLike, cell: CellPos) =>
  findLinksInBuffer(buffer, cell.y - 1).find(({ start, end }) => isCellInRange(cell, start, end)) ?? null;

describe("バッファのセル位置計算（全角文字・折り返し）", () => {
  test("全角文字の後ろにあるパスの 1-based セル列がずれない", () => {
    const buffer = makeBuffer([{ text: "図: /tmp/絵.png" }]);
    // "図"(1-2), ":"(3), " "(4), "/"(5) ... "絵"(10-11), "."(12), "p"(13), "n"(14), "g"(15)
    const links = findLinksInBuffer(buffer, 0);
    expect(links).toEqual([{ start: { x: 5, y: 1 }, end: { x: 15, y: 1 }, text: "/tmp/絵.png", path: "/tmp/絵.png" }]);
    expect(linkAt(buffer, { x: 4, y: 1 })).toBeNull();
    expect(linkAt(buffer, { x: 5, y: 1 })?.path).toBe("/tmp/絵.png");
    expect(linkAt(buffer, { x: 11, y: 1 })?.path).toBe("/tmp/絵.png");
    expect(linkAt(buffer, { x: 16, y: 1 })).toBeNull();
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
    expect(linkAt(buffer, { x: 6, y: 1 })?.path).toBe("/Users/me/very/long/path.pdf");
    expect(linkAt(buffer, { x: 3, y: 2 })?.path).toBe("/Users/me/very/long/path.pdf");
    expect(linkAt(buffer, { x: 15, y: 2 })).toBeNull();
  });
});

describe("プログラムが自分で折り返したパス", () => {
  // Claude Code（Ink）は、幅で切って改行と字下げを入れる。端末の折り返し（isWrapped）にはならない。
  const COLS = 24;
  const wrappedByProgram = () =>
    makeBuffer(
      [
        { text: "  見て: /Users/me/Docume" },
        { text: "  nts/notes/plan.md を" },
        { text: "  直した" },
      ],
      COLS,
    );

  test("前半を押すと、次の行の続きをつないだパスを先に試し、押した分も残す", () => {
    const buffer = wrappedByProgram();
    const link = linkAt(buffer, { x: 12, y: 1 });
    expect(link?.path).toBe("/Users/me/Docume");
    expect(pathCandidates(buffer, link!)).toEqual(["/Users/me/Documents/notes/plan.md", "/Users/me/Docume"]);
  });

  test("後半を押すと、前の行の終わりをつないだパスを先に試す", () => {
    const buffer = wrappedByProgram();
    const link = linkAt(buffer, { x: 5, y: 2 });
    expect(link?.path).toBe("nts/notes/plan.md");
    expect(pathCandidates(buffer, link!)).toEqual(["/Users/me/Documents/notes/plan.md", "nts/notes/plan.md"]);
  });

  test("3 行にまたがっても、真ん中を押してつなげる", () => {
    const buffer = makeBuffer(
      [{ text: "  /Users/me/aaaaaaaaaaaaaa" }, { text: "  bbbbbbbbbb/bbbbbbbbbbb" }, { text: "  cc/file.md です" }],
      COLS + 2,
    );
    const link = linkAt(buffer, { x: 5, y: 2 });
    expect(pathCandidates(buffer, link!)[0]).toBe("/Users/me/aaaaaaaaaaaaaabbbbbbbbbb/bbbbbbbbbbbcc/file.md");
  });

  test("右端まで来ていない行のパスは、次の行とつながない", () => {
    const buffer = makeBuffer([{ text: "  /tmp/a.md" }, { text: "  b.md" }], COLS);
    const link = linkAt(buffer, { x: 4, y: 1 });
    expect(pathCandidates(buffer, link!)).toEqual(["/tmp/a.md"]);
  });

  test("パスのあとに文が続いていれば、次の行とつながない", () => {
    const buffer = makeBuffer([{ text: "  /tmp/a.md を見て、直し" }, { text: "  た" }], COLS);
    const link = linkAt(buffer, { x: 4, y: 1 });
    expect(pathCandidates(buffer, link!)).toEqual(["/tmp/a.md"]);
  });
});
