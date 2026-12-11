import { describe, expect, test } from "vitest";
import { type AbsolutePath, type FolderListing, readAbsolutePath } from "../protocol/index.ts";
import type { Files } from "./file-load.ts";
import { HtmlViewer } from "./html-viewer.ts";
import type { StyledSpan } from "./markdown-parse.ts";
import { viewerKindForPath } from "./open-choice.ts";

const path = (value: string) => readAbsolutePath(value) as AbsolutePath;
const encode = (text: string) => {
  const raw = new TextEncoder().encode(text);
  const out = new Uint8Array(raw.length);
  out.set(raw);
  return out;
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** 頼まれたファイルを、すぐに `content` で答えるマシン。 */
class OneFile implements Files {
  reads = 0;
  readonly content: Uint8Array<ArrayBuffer>;
  constructor(content: Uint8Array<ArrayBuffer>) {
    this.content = content;
  }
  async read() {
    this.reads++;
    return this.content;
  }
  async list(): Promise<readonly string[]> {
    return [];
  }
  async entries(): Promise<FolderListing> {
    return { entries: [], limited: false };
  }
  async stamp(): Promise<string> {
    throw new Error("見ない");
  }
  whenOnline() {
    return () => {};
  }
}

describe("HTML のビューアー", () => {
  test(".html と .htm は HTML View で開く。アプリに mod はないので、ブラウザだけの窓になる", () => {
    expect(viewerKindForPath(path("/w/report.html"))).toEqual({ kind: "html", label: "HTML View" });
    expect(viewerKindForPath(path("/w/OLD.HTM"))).toEqual({ kind: "html", label: "HTML View" });
    expect(viewerKindForPath(path("/w/page.xhtml"))).toBeNull();
  });

  test("開くと描いた見た目（Preview）から始まり、Source にしたときに初めて色を付ける", async () => {
    const asked: string[] = [];
    const highlight = async (code: string, lang: string) => {
      asked.push(lang);
      return code.split("\n").map((content): readonly StyledSpan[] => [{ content, color: null, italic: false, bold: false, underline: false, strike: false }]);
    };
    const viewer = new HtmlViewer(new OneFile(encode("<h1>Report</h1>\n<p>ok</p>")), path("/w/report.html"), highlight);
    viewer.open();
    await settle();
    const read = viewer.state.get();
    expect(read.mode).toBe("preview");
    expect(read.load.kind === "read" && read.load.value.text).toBe("<h1>Report</h1>\n<p>ok</p>");
    expect(asked).toEqual([]);

    viewer.show("source");
    await settle();
    expect(viewer.state.get().mode).toBe("source");
    expect(asked).toEqual(["html"]);
    expect(viewer.state.get().lines?.map((line) => line.map(({ content }) => content).join(""))).toEqual(["<h1>Report</h1>", "<p>ok</p>"]);

    // 戻しても、付けた色は捨てない。もう一度 Source にしても、色を付け直さない。
    viewer.show("preview");
    viewer.show("source");
    await settle();
    expect(asked).toEqual(["html"]);
    viewer.dispose();
  });

  test("文字でないファイルは、読めなかったことにする", async () => {
    const viewer = new HtmlViewer(new OneFile(encode("<p>\0</p>")), path("/w/broken.html"), async () => null);
    viewer.open();
    await settle();
    expect(viewer.state.get().load).toEqual({ kind: "failed", problem: "notText" });
    viewer.dispose();
  });
});
