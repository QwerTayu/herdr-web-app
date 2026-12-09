import { MAX_MARP_SLIDES } from "./markdown-frontmatter.ts";

// `marp: true` の Markdown を @marp-team/marp-core でスライドごとの HTML と CSS に変換し、
// `sandbox` の iframe（allow-scripts なし・allow-same-origin なし）に `srcdoc` で渡せる形にする。
// このファイルは、Marp のファイルを開いたときにだけ `await import` で読み込む。

/** 1 つの Marp 文書の文字数の上限。極端に大きな文書でブラウザを止めない。 */
export const MAX_MARP_CHARS = 500_000;

/** スライド 1 枚の既定の縦横比（Marp の既定 16:9）。 */
export const DEFAULT_SLIDE_SIZE = { width: 1280, height: 720 } as const;

export type SlideSize = { readonly width: number; readonly height: number };

export type MarpDeck = {
  readonly slides: readonly string[];
  readonly totalSlides: number;
  readonly truncated: boolean;
  readonly size: SlideSize;
};

export type MarpRenderResult =
  | { readonly ok: true; readonly deck: MarpDeck }
  | { readonly ok: false; readonly reason: string };

type MarpInstance = InstanceType<(typeof import("@marp-team/marp-core"))["Marp"]>;

let marpPromise: Promise<MarpInstance> | null = null;

function loadMarp(): Promise<MarpInstance> {
  marpPromise ??= import("@marp-team/marp-core").then(({ Marp }) => {
    return new Marp({
      inlineSVG: true,
      // sandbox iframe ではスクリプトを動かさない。Marp のポリフィル script も入れない。
      script: false,
      // 書いた人の <style> やレイアウト用 HTML は残し、危険な要素・属性・外への参照はこのあと落とす。
      html: true,
      // twemoji CDN へ取りに行かせず、Unicode の絵文字をそのまま使う。
      emoji: { shortcode: true, unicode: true },
      // KaTeX の外部フォントを避け、inline SVG で完結する MathJax を使う。
      math: "mathjax",
    });
  });
  return marpPromise;
}

/**
 * Marp の Markdown を、1 枚ごとの安全な `srcdoc` HTML の配列に変換する。
 * 相対パスの画像や外部画像・外部 CSS は読まない。
 */
export async function renderMarpDeck(source: string): Promise<MarpRenderResult> {
  if (source.length > MAX_MARP_CHARS) {
    return { ok: false, reason: `Deck is too large (limit ${MAX_MARP_CHARS} characters).` };
  }
  try {
    const marp = await loadMarp();
    const { html, css } = marp.render(source, { htmlAsArray: true });
    const rawSlides = Array.isArray(html) ? html : [html];
    const totalSlides = rawSlides.length;
    const truncated = totalSlides > MAX_MARP_SLIDES;
    const limited = truncated ? rawSlides.slice(0, MAX_MARP_SLIDES) : rawSlides;
    const size = extractSlideSize(limited[0] ?? "");
    const safeCss = sanitizeMarpCss(css);
    const slides = limited.map((slideHtml) => buildSlideSrcdoc(sanitizeMarpSlideHtml(slideHtml), safeCss));
    return { ok: true, deck: { slides, totalSlides, truncated, size } };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    const firstLine = message.split(/\r?\n/, 1)[0]?.trim() ?? "";
    return { ok: false, reason: firstLine || "Couldn't render Marp slides." };
  }
}

/** Marpit が吐く `<svg data-marpit-svg viewBox="0 0 W H">` から、スライドの縦横比を取り出す。 */
export function extractSlideSize(slideHtml: string): SlideSize {
  const match = slideHtml.match(/<svg\b[^>]*\bviewBox\s*=\s*["']\s*[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+([\d.]+)\s*["']/i);
  const width = Number(match?.[1]);
  const height = Number(match?.[2]);
  if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
    return { width, height };
  }
  return DEFAULT_SLIDE_SIZE;
}

/** 外のファイルを読む CSS の関数。`url(...)` は `#…` の内部参照だけ残し、ほかは丸ごと `none` にする。 */
const EXTERNAL_CSS_FUNCTIONS: ReadonlySet<string> = new Set(["url", "src", "image-set", "-webkit-image-set"]);

/**
 * Marp の CSS を、スライドの iframe に入れられる形にする。
 * - 逃げ文字（`\`）のある宣言・規則は丸ごと落とす。CSS の逃げ文字は `@\69 mport` のように名前を隠せるので、
 *   隠された名前を見つけようとせず、逃げ文字そのものを残さない。
 * - `@import` の規則を落とす。`gaia` テーマの外部フォントがこれに当たる。
 * - 外のファイルを読む関数（`url()`・`src()`・`image-set()`）を `none` にする。`url(#…)` だけ残す。
 *   `default`/`uncover` の `data:image/svg+xml` も、これで止まる。
 * - `</style>` で脱出できないようにする。
 */
export function sanitizeMarpCss(rawCss: string): string {
  // CSS のコメントを落としてから検査する。コメントの中身で判断を変えないため。
  let css = rawCss.replace(/\/\*[\s\S]*?\*\//g, "");
  css = dropEscapedCss(css);
  // @import ルールを丸ごと落とす（文字列の中身やカッコを含んでも終端の ; か改行まで消す）。
  css = css.replace(/@import\b[^;\n]*(?:;|$)/gi, "");
  css = stripExternalCssUrls(css);
  // `<style>` タグを閉じられないようにエスケープする。
  css = css.replace(/<\/style/gi, "<\\/style");
  return css;
}

/** 文字列（`"…"`・`'…'`）の終わりの次の位置。`from` は開き引用符の位置。 */
function afterCssString(css: string, from: number): number {
  const quote = css[from];
  let at = from + 1;
  while (at < css.length && css[at] !== quote) at += css[at] === "\\" ? 2 : 1;
  return at + 1;
}

/**
 * 逃げ文字を含む宣言・規則を丸ごと落とす。`}` で終わる塊だったときは、かっこの数が合うように `}` だけ残す。
 */
function dropEscapedCss(css: string): string {
  let out = "";
  let piece = "";
  let at = 0;
  const flush = () => {
    if (!piece.includes("\\")) out += piece;
    else if (piece.endsWith("}")) out += "}";
    piece = "";
  };
  while (at < css.length) {
    const ch = css[at] ?? "";
    if (ch === '"' || ch === "'") {
      const end = Math.min(afterCssString(css, at), css.length);
      piece += css.slice(at, end);
      at = end;
      continue;
    }
    piece += ch;
    at++;
    if (ch === ";" || ch === "}") flush();
    else if (ch === "{") {
      // セレクタや @ルールの前置きに逃げ文字があれば、中のブロックごと落とす。
      if (piece.includes("\\")) {
        at = skipCssBlock(css, at);
        piece = "";
      } else flush();
    }
  }
  flush();
  return out;
}

/** `{` の次（`from`）から、釣り合う `}` の次までの位置。 */
function skipCssBlock(css: string, from: number): number {
  let depth = 1;
  let at = from;
  while (at < css.length && depth > 0) {
    const ch = css[at];
    if (ch === '"' || ch === "'") {
      at = afterCssString(css, at);
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    at++;
  }
  return at;
}

/** `(` の中身（外側の引用符を外したもの）と、閉じかっこの次の位置。 */
function readCssCall(css: string, from: number): { readonly value: string; readonly end: number } {
  let depth = 1;
  let at = from;
  while (at < css.length && depth > 0) {
    const ch = css[at];
    if (ch === '"' || ch === "'") {
      at = afterCssString(css, at);
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    at++;
  }
  const end = Math.min(at, css.length);
  const inner = css.slice(from, depth === 0 ? end - 1 : end).trim();
  return { value: inner.replace(/^["']|["']$/g, "").trim(), end };
}

/**
 * 外のファイルを読む CSS の関数を潰す。`url(#…)` の内部参照だけを残し、ほかは `none` にする。
 * 関数の名前は `(` の前の識別子から読むので、`image-set(` と `-webkit-image-set(` の両方に当たる。
 */
function stripExternalCssUrls(css: string): string {
  let out = "";
  let i = 0;
  while (i < css.length) {
    const open = css.indexOf("(", i);
    if (open < 0) {
      out += css.slice(i);
      break;
    }
    let nameAt = open;
    while (nameAt > 0 && /[a-z0-9_-]/i.test(css[nameAt - 1] ?? "")) nameAt--;
    const name = css.slice(nameAt, open).toLowerCase();
    if (!EXTERNAL_CSS_FUNCTIONS.has(name)) {
      out += css.slice(i, open + 1);
      i = open + 1;
      continue;
    }
    out += css.slice(i, nameAt);
    const { value, end } = readCssCall(css, open + 1);
    out += name === "url" && value.startsWith("#") ? css.slice(nameAt, end) : "none";
    i = end;
  }
  return out;
}

const FORBIDDEN_MARP_TAGS: ReadonlySet<string> = new Set([
  "script",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "applet",
  "base",
  "link",
  "meta",
  "form",
  "input",
  "textarea",
  "select",
  "button",
  "noscript",
  "audio",
  "video",
  "source",
  "track",
  "portal",
]);

const FORBIDDEN_MARP_ATTRS: ReadonlySet<string> = new Set([
  "srcdoc",
  "formaction",
  "action",
  "ping",
  "poster",
  "srcset",
]);

/**
 * 1 枚分の Marp スライド HTML を不活性な文書の中で浄化する。
 * `<script>`・`<iframe>`・`on*` 属性・画像読み込み・外部参照をすべて落とす。
 * 最終的には `sandbox` の iframe に入れるので二重の守りになる。
 */
export function sanitizeMarpSlideHtml(slideHtml: string): string {
  if (typeof DOMParser === "undefined") {
    // テスト環境（Node）など DOMParser がない場合のフォールバック。
    return slideHtml
      .replace(/<script\b[\s\S]*?<\/script>/gi, "")
      .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");
  }
  const parsed = new DOMParser().parseFromString(`<body>${slideHtml}</body>`, "text/html");
  const { body } = parsed;

  for (const element of [...body.querySelectorAll("*")]) {
    const tag = element.localName.toLowerCase();
    if (FORBIDDEN_MARP_TAGS.has(tag)) {
      element.remove();
      continue;
    }
    if (tag === "style") {
      element.textContent = sanitizeMarpCss(element.textContent ?? "");
      continue;
    }
    if (tag === "img") {
      const alt = element.getAttribute("alt")?.trim() ?? "";
      const rawSrc = element.getAttribute("src")?.trim() ?? "";
      const label = alt || rawSrc || "image";
      const placeholder = parsed.createElement("span");
      placeholder.className = "herdr-marp-img-blocked";
      placeholder.textContent = `[Image not loaded: ${label}]`;
      element.replaceWith(placeholder);
      continue;
    }
    for (const attr of [...element.attributes]) {
      const lower = attr.localName.toLowerCase();
      if (lower.startsWith("on") || FORBIDDEN_MARP_ATTRS.has(lower)) {
        element.removeAttributeNS(attr.namespaceURI, attr.localName);
        continue;
      }
      if (lower === "style") {
        element.setAttribute("style", sanitizeMarpCss(attr.value));
        continue;
      }
      if (lower === "href") {
        const val = attr.value.trim();
        if (tag !== "a") {
          if (!val.startsWith("#")) element.removeAttributeNS(attr.namespaceURI, attr.localName);
          continue;
        }
        // リンクは押せないようにする。sandbox の iframe が自分を移ろうとして親の CSP に止められ、
        // スライドがブラウザのエラー画面に置き換わる（CSP がなければ、外のページが iframe に開く）。
        // 代わりに、行き先を title と文字で見せる。
        element.removeAttributeNS(attr.namespaceURI, attr.localName);
        if (/^https?:\/\//i.test(val)) {
          element.setAttribute("title", val);
          element.append(parsed.createTextNode(` (${val})`));
        }
        continue;
      }
      if (lower === "src" || lower === "data") {
        element.removeAttributeNS(attr.namespaceURI, attr.localName);
      }
    }
  }
  return body.innerHTML;
}

const IFRAME_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; img-src 'none'; font-src 'none'; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';";

const IFRAME_BASE_CSS = `
html, body, .marpit {
  margin: 0;
  padding: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: transparent;
}
svg[data-marpit-svg] {
  display: block;
  width: 100%;
  height: 100%;
}
.herdr-marp-img-blocked {
  display: inline-block;
  padding: 4px 10px;
  border: 1px dashed #888888;
  border-radius: 6px;
  font: 16px / 1.4 system-ui, sans-serif;
  color: #666666;
  background: rgb(128 128 128 / 0.1);
}
`;

/** 1 枚分のスライドを `sandbox` iframe の `srcdoc` に渡す完全な HTML 文書にする。 */
export function buildSlideSrcdoc(safeSlideHtml: string, safeCss: string): string {
  // Marpit の CSS は `div.marpit > svg > foreignObject > section` に掛かるため、1 枚ずつでも `.marpit` で包む。
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${IFRAME_CSP}"><style>${IFRAME_BASE_CSS}</style><style>${safeCss}</style></head><body><div class="marpit">${safeSlideHtml}</div></body></html>`;
}
