import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  type AbsolutePath,
  DisconnectedError,
  FileError,
  type FolderListing,
  type HttpUrl,
  MAX_READ_BYTES,
  readAbsolutePath,
  readHttpUrl,
} from "../protocol/index.ts";
import type { ViewerFiles } from "./file-load.ts";
import {
  classifyImageSrc,
  extractLang,
  highlightCodeTokens,
  isMarpMarkdown,
  MAX_MARP_SLIDES,
  renderMarkdownHtml,
  sanitizeLinkHref,
  splitFrontmatter,
} from "./markdown-parse.ts";
import { extractSlideSize, MAX_MARP_CHARS, renderMarpDeck, sanitizeMarpCss } from "./markdown-marp.ts";
import { hasUnsafeMermaidStyle, readsOutside } from "./markdown-mermaid.ts";
import { MAX_MARKDOWN_BYTES, MarkdownViewer, WATCH_MS } from "./markdown-viewer.ts";

const path = (value: string) => readAbsolutePath(value) as AbsolutePath;
const httpUrl = (value: string) => readHttpUrl(value) as HttpUrl;
const encode = (text: string) => {
  const raw = new TextEncoder().encode(text);
  const out = new Uint8Array(raw.length);
  out.set(raw);
  return out;
};
/** 中身の先頭で PNG と見分けられる画像。画像の種類は、名前ではなく中身で決まる。 */
const png = (fill = 7) => {
  const out = new Uint8Array(32).fill(fill);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return out;
};

describe("frontmatter と Markdown の変換", () => {
  test("先頭の --- で囲まれた frontmatter を切り出す。閉じがなければ本文のまま残す", () => {
    expect(splitFrontmatter("---\ntitle: 計画\ndate: 2026-12-07\n---\n# 見出し\n")).toEqual({
      frontmatter: "title: 計画\ndate: 2026-12-07",
      body: "# 見出し\n",
    });
    expect(splitFrontmatter("\uFEFF---\r\ntitle: CRLF\r\n---\r\n本文")).toEqual({
      frontmatter: "title: CRLF",
      body: "本文",
    });
    expect(splitFrontmatter("---\n---\n本文")).toEqual({ frontmatter: "", body: "本文" });
    expect(splitFrontmatter("---\n閉じのない水平線\n")).toEqual({ frontmatter: null, body: "---\n閉じのない水平線\n" });
    expect(splitFrontmatter("# ふつうの見出し\n---\n")).toEqual({ frontmatter: null, body: "# ふつうの見出し\n---\n" });
  });

  test("GitHub の 5 種類のアラートを枠に変換し、中の太字やリンクも展開する。ふつうの引用はそのまま残す", () => {
    const md = [
      "> [!NOTE]",
      "> 先頭の **大事なメモ** と [案内](https://example.com/docs)",
      "",
      "> [!warning]",
      ">",
      "> 気をつけること",
      "",
      "> [!TIP]",
      "> コツ",
      "",
      "> [!IMPORTANT]",
      "> 要点",
      "",
      "> [!CAUTION]",
      "> 危険",
      "",
      "> ふつうの引用",
    ].join("\n");
    const html = renderMarkdownHtml(md);
    for (const [kind, label] of [
      ["note", "Note"],
      ["warning", "Warning"],
      ["tip", "Tip"],
      ["important", "Important"],
      ["caution", "Caution"],
    ] as const) {
      expect(html).toContain(`class="md-alert md-alert-${kind}"`);
      expect(html).toContain(`<p class="md-alert-title">${label}</p>`);
    }
    expect(html).toContain("<strong>大事なメモ</strong>");
    expect(html).toContain('href="https://example.com/docs"');
    expect(html).toContain("<blockquote>\n<p>ふつうの引用</p>\n</blockquote>");
  });

  test("details と Mermaid のコードブロックを HTML に出す", () => {
    const html = renderMarkdownHtml("<details><summary>開く</summary>\n\n中身\n\n</details>\n\n```mermaid\ngraph TD\n  A-->B\n```\n");
    expect(html).toContain("<details><summary>開く</summary>");
    expect(html).toContain('<code class="language-mermaid">graph TD\n  A--&gt;B\n</code>');
  });

  test("先頭 frontmatter に marp: true があるときだけ Marp とみなす", () => {
    expect(isMarpMarkdown("---\nmarp: true\n---\n# Slide 1\n")).toBe(true);
    expect(isMarpMarkdown("\uFEFF---\r\ntheme: gaia\r\nmarp: true # slide\r\n---\r\n# Slide 1")).toBe(true);
    expect(isMarpMarkdown("---\nmarp: false\n---\n# Not Marp\n")).toBe(false);
    expect(isMarpMarkdown("# 普通の文書\n\n---\nmarp: true\n---\n")).toBe(false);
    expect(isMarpMarkdown("---\nmarp: true\n閉じがない")).toBe(false);
  });
});

describe("Mermaid と Marp の安全化と上限", () => {
  test("Mermaid の CSS・属性の外部参照検査は # 始まりだけを許し、外への url・@import・逃げ文字を断る", () => {
    expect(readsOutside("fill: url(#herdr-mermaid-1-gradient)")).toBe(false);
    expect(readsOutside("color: #ccc; stroke-width: 2px;")).toBe(false);
    expect(readsOutside("background: url(https://evil.example/a.png)")).toBe(true);
    expect(readsOutside("background: url('data:image/svg+xml,<svg/>')")).toBe(true);
    expect(readsOutside('@import "https://evil.example/a.css";')).toBe(true);
    expect(readsOutside("background: \\75 rl(https://evil.example/a.png)")).toBe(true);

    expect(hasUnsafeMermaidStyle("flowchart TD\n  A --> B\n  style A fill:#1e293b")).toBe(false);
    expect(hasUnsafeMermaidStyle("flowchart TD\n  A --> B\n  style A fill:url(https://evil.example/x.png)")).toBe(true);
    expect(hasUnsafeMermaidStyle("flowchart TD\n  classDef bad background:url(https://evil.example/x.png)")).toBe(true);

    // %%{init: ...}%% の指示も、fontFamily などで CSS の値を渡せる。1 行でも、複数行でも断る。
    expect(hasUnsafeMermaidStyle('%%{init: {"theme": "dark"}}%%\nflowchart TD\n  A --> B')).toBe(false);
    expect(hasUnsafeMermaidStyle('%%{init: {"fontFamily": "monospace; background: url(https://evil.example/x.png)"}}%%\nflowchart TD')).toBe(true);
    expect(hasUnsafeMermaidStyle('%%{init: {\n  "fontFamily": "x; background: url(https://evil.example/x.png)"\n} }%%\nflowchart TD')).toBe(true);
    expect(hasUnsafeMermaidStyle('%%{init: {\n  "theme": "dark"\n} }%%\nflowchart TD\n  A["C:\\\\tmp"] --> B')).toBe(false);
  });

  test("Marp の CSS 浄化は @import・外部 url・data url・style タグ脱出を落とし、内部参照とふつうの色は残す", () => {
    const raw = [
      '@import "https://fonts.bunny.net/css?family=Lato";',
      "section { color: #123456; background-image: url('https://evil.example/bg.png'); }",
      'h1::before { content: ""; background: url("data:image/svg+xml,<svg/>"); }',
      "svg path { fill: url(#grad-1); }",
      "p { content: '</style><script>alert(1)</script>'; }",
    ].join("\n");
    const cleaned = sanitizeMarpCss(raw);
    expect(cleaned).toContain("color: #123456");
    expect(cleaned).toContain("url(#grad-1)");
    expect(cleaned).not.toContain("@import");
    expect(cleaned).not.toContain("fonts.bunny.net");
    expect(cleaned).not.toContain("evil.example");
    expect(cleaned).not.toContain("data:image/svg+xml");
    expect(cleaned).not.toContain("</style");
  });

  test("Marp の CSS 浄化は、逃げ文字で隠した @import と image-set・src の文字列も落とす", () => {
    const raw = [
      '@\\69 mport "https://evil.example/leak.css";',
      "section { background-image: image-set('https://evil.example/a.png' 1x, \"https://evil.example/b.png\" 2x); }",
      "@font-face { font-family: X; src: src('https://evil.example/f.woff'); }",
      "div { background: -webkit-image-set(url('https://evil.example/c.png') 1x); }",
      "p { content: '\\201C'; color: #abcdef; }",
      "svg path { fill: url(#grad-1); }",
    ].join("\n");
    const cleaned = sanitizeMarpCss(raw);
    expect(cleaned).not.toContain("evil.example");
    // 逃げ文字のある宣言・規則は丸ごと落とす。隣のふつうの宣言と、内部参照は残す。
    expect(cleaned).not.toContain("201C");
    expect(cleaned).not.toContain("\\");
    expect(cleaned).toContain("#abcdef");
    expect(cleaned).toContain("url(#grad-1)");
    // 落としたあとも `{` と `}` の数は合う。
    expect([...cleaned].filter((ch) => ch === "{").length).toBe([...cleaned].filter((ch) => ch === "}").length);
  });

  test("Marp スライドの縦横比を viewBox から取り出し、取れないときは 16:9 にする", () => {
    expect(extractSlideSize('<svg data-marpit-svg="" viewBox="0 0 960 720"></svg>')).toEqual({ width: 960, height: 720 });
    expect(extractSlideSize('<svg data-marpit-svg="" viewBox="0 0 1280 720"></svg>')).toEqual({ width: 1280, height: 720 });
    expect(extractSlideSize("<div>no svg</div>")).toEqual({ width: 1280, height: 720 });
  });

  test("Marp のレンダリングはスライドごとに分け、上限を超える枚数と大きさを制限する", async () => {
    const deck = await renderMarpDeck("---\nmarp: true\ntheme: gaia\n---\n# 1枚目\n\n---\n## 2枚目\n");
    expect(deck.ok).toBe(true);
    if (deck.ok) {
      expect(deck.deck.slides.length).toBe(2);
      expect(deck.deck.truncated).toBe(false);
      expect(deck.deck.slides[0]).toContain('<div class="marpit">');
      expect(deck.deck.slides[0]).not.toContain("fonts.bunny.net");
      expect(deck.deck.slides[0]).toContain("1枚目");
      expect(deck.deck.slides[1]).toContain("2枚目");
    }

    const tooMany = `---\nmarp: true\n---\n${Array.from({ length: MAX_MARP_SLIDES + 3 }, (_, i) => `# S${i + 1}`).join("\n---\n")}`;
    const limited = await renderMarpDeck(tooMany);
    expect(limited.ok).toBe(true);
    if (limited.ok) {
      expect(limited.deck.slides.length).toBe(MAX_MARP_SLIDES);
      expect(limited.deck.totalSlides).toBe(MAX_MARP_SLIDES + 3);
      expect(limited.deck.truncated).toBe(true);
    }

    const huge = `---\nmarp: true\n---\n${"a".repeat(MAX_MARP_CHARS + 1)}`;
    const rejected = await renderMarpDeck(huge);
    expect(rejected.ok).toBe(false);
  });

  test("Marp の数式は、MathJax の SVG に組まれ、元の $…$ のまま残らない", async () => {
    // Marp 5 は MathJax を自分で持たず、プラグインを足さないと数式を文字のまま出す。版を上げたときに気づけるように確かめる。
    const deck = await renderMarpDeck("---\nmarp: true\n---\n# 式\n\n$E=mc^2$\n");
    expect(deck.ok).toBe(true);
    if (deck.ok) {
      expect(deck.deck.slides[0]).toContain("mjx-container");
      expect(deck.deck.slides[0]).not.toContain("$E=mc^2$");
    }
  });
});

describe("URL・画像・Shiki の色付け", () => {
  test("リンクは http と https だけを通し、javascript:・data:・相対パス・# はすべて断る", () => {
    expect(sanitizeLinkHref("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
    expect(sanitizeLinkHref("http://example.com/")).toBe("http://example.com/");
    for (const unsafe of [
      "",
      "javascript:alert(1)",
      "  JAVASCRIPT:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "mailto:test@example.com",
      "./other.md",
      "/api/unregister",
      "//evil.example/x",
      "#heading",
    ]) {
      expect(sanitizeLinkHref(unsafe)).toBeNull();
    }
  });

  test("画像は相対パスを local、http/https を remote、data: や絶対パスを blocked に仕分ける", () => {
    const base = path("/home/me/docs/readme.md");
    expect(classifyImageSrc("./shots/a.png", base)).toEqual({ kind: "local", path: "/home/me/docs/shots/a.png" });
    expect(classifyImageSrc("../b.svg", base)).toEqual({ kind: "local", path: "/home/me/b.svg" });
    expect(classifyImageSrc("https://img.example.com/a.png", base)).toEqual({
      kind: "remote",
      url: "https://img.example.com/a.png",
    });
    for (const blocked of [
      "",
      "data:image/png;base64,AAAA",
      "javascript:alert(1)",
      "/etc/passwd",
      "//evil.example/a.png",
      "#img",
    ]) {
      expect(classifyImageSrc(blocked, base)).toEqual({ kind: "blocked" });
    }
  });

  test("Shiki が JavaScript の正規表現エンジンでコードを色付けし、文字をつなぐと元のコードと一致する", async () => {
    expect(extractLang("language-TS:src/app.ts")).toBe("ts");
    const sample = 'const answer: number = 42;\nconsole.log("ok");\n';
    const lines = await highlightCodeTokens(sample, "language-ts");
    expect(lines).not.toBeNull();
    const rebuilt = `${lines?.map((line) => line.map((span) => span.content).join("")).join("\n")}\n`;
    expect(rebuilt).toBe(sample);
    const allSpans = lines?.flat() ?? [];
    expect(allSpans.some((span) => span.color !== null)).toBe(true);
    // FontStyle.NotSet (-1) を誤ってビット展開していないこと。
    expect(allSpans.every((span) => span.bold && span.italic && span.underline)).toBe(false);

    expect(await highlightCodeTokens("plain", "text")).toBeNull();
    expect(await highlightCodeTokens("unknown", "no-such-language-xyz")).toBeNull();
  });
});

class FakeViewerFiles implements ViewerFiles {
  readonly files = new Map<string, { bytes: Uint8Array<ArrayBuffer>; stamp: string }>();
  readonly remote = new Map<string, Uint8Array<ArrayBuffer>>();
  readonly reads: string[] = [];
  readonly stamps: string[] = [];
  readonly remotes: string[] = [];
  offline = false;
  #online: (() => void)[] = [];

  stampFails = 0;
  holding = false;
  readonly held: (() => void)[] = [];

  put(
    filePath: string,
    content: string | Uint8Array<ArrayBuffer>,
    // 本物の STAT と同じ、空白で区切った「大きさ inode 時刻」。
    stamp = `${typeof content === "string" ? encode(content).length : content.length} 1 1`,
  ): void {
    const bytes = typeof content === "string" ? encode(content) : content;
    this.files.set(filePath, { bytes, stamp });
  }

  async read(
    target: AbsolutePath,
    _signal?: unknown,
    _onProgress?: unknown,
    maxBytes: number = MAX_READ_BYTES,
  ): Promise<Uint8Array<ArrayBuffer> | null> {
    this.reads.push(target);
    if (this.holding) await new Promise<void>((resolve) => this.held.push(resolve));
    if (this.offline) throw new DisconnectedError("切れている");
    const entry = this.files.get(target);
    if (!entry) throw new FileError("missing");
    if (entry.bytes.length > maxBytes) throw new FileError("tooBig");
    return entry.bytes;
  }

  /** 読みを、テストが答えるまで待たせる。 */
  release(): void {
    for (const resolve of this.held.splice(0)) resolve();
  }

  async list(): Promise<readonly string[]> {
    return [];
  }

  async entries(): Promise<FolderListing> {
    return { entries: [], limited: false };
  }

  async stamp(target: AbsolutePath): Promise<string> {
    this.stamps.push(target);
    if (this.stampFails > 0) {
      this.stampFails--;
      throw new FileError("failed");
    }
    if (this.offline) throw new DisconnectedError("切れている");
    const entry = this.files.get(target);
    if (!entry) throw new FileError("missing");
    return entry.stamp;
  }

  async fetchRemote(url: HttpUrl): Promise<Uint8Array<ArrayBuffer>> {
    this.remotes.push(url);
    if (this.offline) throw new DisconnectedError("切れている");
    const bytes = this.remote.get(url);
    if (!bytes) throw new FileError("failed");
    return bytes;
  }

  whenOnline(then: () => void): () => void {
    this.#online.push(then);
    return () => {
      this.#online = this.#online.filter((item) => item !== then);
    };
  }

  connect(): void {
    this.offline = false;
    for (const then of this.#online.splice(0)) then();
  }
}

describe("MarkdownViewer", () => {
  let files: FakeViewerFiles;
  let made: Blob[];
  let revoked: string[];

  beforeEach(() => {
    vi.useFakeTimers();
    files = new FakeViewerFiles();
    made = [];
    revoked = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      made.push(blob as Blob);
      return `blob:md-${made.length}`;
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => void revoked.push(url));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const flush = () => vi.advanceTimersByTimeAsync(0);

  test("UTF-8 の本文を読み、UTF-8 でないバイト列は notText で断る", async () => {
    files.put("/docs/a.md", "# 見出し\n");
    const viewer = new MarkdownViewer(files, path("/docs/a.md"));
    viewer.open();
    await flush();
    expect(viewer.state.get().load).toEqual({ kind: "read", value: "# 見出し\n", bytes: encode("# 見出し\n").length });
    viewer.dispose();

    const binary = new Uint8Array(3);
    binary.set([0xff, 0xfe, 0xfd]);
    files.put("/docs/bad.md", binary);
    const bad = new MarkdownViewer(files, path("/docs/bad.md"));
    bad.open();
    await flush();
    expect(bad.state.get().load).toEqual({ kind: "failed", problem: "notText" });
    bad.dispose();
  });

  test("見えている間だけ 5 秒ごとに指紋を確かめ、変わったときだけ今の表示を保ったまま読み直す", async () => {
    files.put("/docs/a.md", "# 初め\n", "10 1 100");
    files.put("/docs/pic.png", png(), "4 1 100");
    const viewer = new MarkdownViewer(files, path("/docs/a.md"));
    viewer.open();
    const stopWatch = viewer.watch();
    await flush();
    viewer.requestLocalImage(path("/docs/pic.png"));
    await flush();
    expect(viewer.state.get().localImages.get(path("/docs/pic.png"))).toEqual({ kind: "read", url: "blob:md-1" });

    const readsBefore = files.reads.length;
    await vi.advanceTimersByTimeAsync(WATCH_MS);
    expect(files.reads.length).toBe(readsBefore);

    files.put("/docs/a.md", "# 二度め\n", "13 1 101");
    await vi.advanceTimersByTimeAsync(WATCH_MS);
    expect(viewer.state.get().load).toEqual({ kind: "read", value: "# 二度め\n", bytes: encode("# 二度め\n").length });
    expect(revoked).toEqual(["blob:md-1"]);

    stopWatch();
    files.put("/docs/a.md", "# 三度め\n", "13 1 102");
    await vi.advanceTimersByTimeAsync(WATCH_MS * 2);
    expect(viewer.state.get().load).toMatchObject({ kind: "read", value: "# 二度め\n" });
    viewer.dispose();
  });

  test("4 MB を超える本文は、中身を読まずに、大きすぎると伝える", async () => {
    const big = new Uint8Array(MAX_MARKDOWN_BYTES + 1).fill(0x61);
    files.put("/docs/big.md", big);
    const viewer = new MarkdownViewer(files, path("/docs/big.md"));
    viewer.open();
    await flush();
    expect(viewer.state.get().load).toEqual({ kind: "failed", problem: "tooBig" });
    viewer.dispose();
  });

  test("ローカルの画像は、一度に 4 枚までしか読まない。終わった分から、順に残りを読む", async () => {
    files.put("/docs/a.md", "本文");
    const shots = Array.from({ length: 6 }, (_, at) => path(`/docs/p${at}.png`));
    for (const [at, shot] of shots.entries()) files.put(shot, png(at));
    const viewer = new MarkdownViewer(files, path("/docs/a.md"));
    viewer.open();
    await flush();

    const pngReads = () => files.reads.filter((each) => each.endsWith(".png")).length;
    files.holding = true;
    for (const shot of shots) viewer.requestLocalImage(shot);
    await flush();
    expect(pngReads()).toBe(4);
    // 待っている分も、画面では「読んでいます」になっている。
    expect([...viewer.state.get().localImages.values()].map(({ kind }) => kind)).toEqual(Array(6).fill("reading"));

    files.release();
    await flush();
    expect(pngReads()).toBe(6);
    files.holding = false;
    files.release();
    await flush();
    expect([...viewer.state.get().localImages.values()].every(({ kind }) => kind === "read")).toBe(true);
    viewer.dispose();
  });

  test("もう一度読み直すと、解放した blob の URL は localImages に残らない", async () => {
    files.put("/docs/a.md", "![a](pic.png)\n");
    files.put("/docs/pic.png", png());
    const viewer = new MarkdownViewer(files, path("/docs/a.md"));
    viewer.open();
    await flush();
    viewer.requestLocalImage(path("/docs/pic.png"));
    await flush();
    expect(viewer.state.get().localImages.get(path("/docs/pic.png"))).toEqual({ kind: "read", url: "blob:md-1" });

    viewer.retry();
    await flush();
    expect(revoked).toEqual(["blob:md-1"]);
    expect([...viewer.state.get().localImages]).toEqual([]);
    viewer.dispose();
  });

  test("時刻だけ変わって本文が同じなら、読み込み済みのローカルの画像をそのまま出し続ける", async () => {
    const body = "![a](pic.png)\n";
    files.put("/docs/a.md", body, "14 1 100");
    files.put("/docs/pic.png", png(), "4 1 100");
    const viewer = new MarkdownViewer(files, path("/docs/a.md"));
    viewer.open();
    const stopWatch = viewer.watch();
    await flush();
    viewer.requestLocalImage(path("/docs/pic.png"));
    await flush();
    expect(viewer.state.get().localImages.get(path("/docs/pic.png"))).toEqual({ kind: "read", url: "blob:md-1" });

    // touch や、同じ中身での上書き保存。指紋は変わるが、本文は変わらない。
    files.put("/docs/a.md", body, "14 1 200");
    await vi.advanceTimersByTimeAsync(WATCH_MS);
    expect(revoked).toEqual([]);
    expect(viewer.state.get().localImages.get(path("/docs/pic.png"))).toEqual({ kind: "read", url: "blob:md-1" });

    // 本文が変われば、これまでどおり画像も読み直す。
    files.put("/docs/a.md", `${body}新しい行\n`, "30 1 300");
    await vi.advanceTimersByTimeAsync(WATCH_MS);
    expect(revoked).toEqual(["blob:md-1"]);
    expect(viewer.state.get().localImages.size).toBe(0);
    stopWatch();
    viewer.dispose();
  });

  test("指紋の大きさは空白で区切って読む。初めに指紋を見られなくても、大きさが同じなら読み直さない", async () => {
    // 8 バイト。STAT は「大きさ inode 時刻」を空白で区切って出す。
    files.put("/docs/a.md", "# aiueo\n", "8 12345 1700000000");
    // 開いたときの #primeStamp を 1 度だけ失敗させる。
    files.stampFails = 1;
    const viewer = new MarkdownViewer(files, path("/docs/a.md"));
    viewer.open();
    await flush();
    expect(viewer.state.get().load).toMatchObject({ kind: "read", bytes: 8 });

    const stopWatch = viewer.watch();
    const reads = files.reads.length;
    await vi.advanceTimersByTimeAsync(WATCH_MS);
    expect(files.reads.length).toBe(reads);
    stopWatch();
    viewer.dispose();
  });

  test("ネットの画像は押すまで取らず、押したときだけマシンで取って blob にし、捨てるときに解放する", async () => {
    files.put("/docs/a.md", "本文");
    const remoteUrl = httpUrl("https://img.example.com/diagram.svg");
    // 名前は .svg でも、種類は中身で決まる。
    files.remote.set(remoteUrl, png());
    const viewer = new MarkdownViewer(files, path("/docs/a.md"));
    viewer.open();
    await flush();
    expect(files.remotes).toEqual([]);

    viewer.loadRemoteImage(remoteUrl);
    await flush();
    expect(files.remotes).toEqual([remoteUrl]);
    expect(made[0]?.type).toBe("image/png");
    expect(viewer.state.get().remoteImages.get(remoteUrl)).toEqual({ kind: "read", url: "blob:md-1" });

    viewer.dispose();
    expect(revoked).toEqual(["blob:md-1"]);
  });

  test("ローカルの画像が画像でなければ、blob にせず notImage で断る", async () => {
    files.put("/docs/a.md", "![a](pic.png)\n");
    // .png と名乗る HTML。
    files.put("/docs/pic.png", "<html><script>window.pwned = 1</script></html>");
    const viewer = new MarkdownViewer(files, path("/docs/a.md"));
    viewer.open();
    await flush();
    viewer.requestLocalImage(path("/docs/pic.png"));
    await flush();
    expect(viewer.state.get().localImages.get(path("/docs/pic.png"))).toEqual({ kind: "failed", problem: "notImage" });
    expect(made).toEqual([]);
    viewer.dispose();
  });

  test("ネットから取ったものが画像でなければ、blob にせず notImage で断る", async () => {
    files.put("/docs/a.md", "本文");
    const remoteUrl = httpUrl("https://img.example.com/badge.png");
    files.remote.set(remoteUrl, encode("<!DOCTYPE html>\n<html><body>hi</body></html>\n"));
    const viewer = new MarkdownViewer(files, path("/docs/a.md"));
    viewer.open();
    await flush();

    viewer.loadRemoteImage(remoteUrl);
    await flush();
    expect(viewer.state.get().remoteImages.get(remoteUrl)).toEqual({ kind: "failed", problem: "notImage" });
    expect(made).toEqual([]);
    viewer.dispose();
  });

  test("Marp スライドの番号・前後移動・モード切り替えと、枚数が減ったときの収め方", () => {
    const viewer = new MarkdownViewer(files, path("/docs/slides.md"));
    expect(viewer.state.get()).toMatchObject({ slideCount: 0, slide: 0, marpMode: "slides" });

    viewer.setSlides(3);
    viewer.stepSlide(1);
    expect(viewer.state.get().slide).toBe(1);
    viewer.stepSlide(10);
    expect(viewer.state.get().slide).toBe(2);
    viewer.stepSlide(-10);
    expect(viewer.state.get().slide).toBe(0);
    viewer.goSlide(2);
    expect(viewer.state.get().slide).toBe(2);

    // 書き換えでスライド枚数が減ったら、最後のスライドに収める。
    viewer.setSlides(2);
    expect(viewer.state.get().slide).toBe(1);

    // scroll モードでは stepSlide で slideJump が更新され、atSlide では更新されない。
    viewer.setMarpMode("scroll");
    const firstJump = viewer.state.get().slideJump;
    expect(firstJump).toEqual({ slide: 1 });
    viewer.atSlide(0);
    expect(viewer.state.get().slide).toBe(0);
    expect(viewer.state.get().slideJump).toBe(firstJump);
    viewer.stepSlide(1);
    expect(viewer.state.get().slide).toBe(1);
    expect(viewer.state.get().slideJump).not.toBe(firstJump);

    // ふつうの Markdown に戻ったら 0 に戻る。
    viewer.setSlides(0);
    expect(viewer.state.get()).toMatchObject({ slideCount: 0, slide: 0 });
    viewer.dispose();
  });
});
