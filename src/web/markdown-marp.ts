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

/**
 * Marp の CSS から、外を読む `@import` と `url(...)`（`#…` 以外）を取り除き、`</style>` での脱出を防ぐ。
 * `gaia` テーマの外部フォント `@import` や、`default`/`uncover` の `data:image/svg+xml` による
 * CSP 違反と外部通信をどちらも止める。
 */
export function sanitizeMarpCss(rawCss: string): string {
  // CSS のコメントを落としてから検査する。逃げ文字（\）で @import や url( を隠せないようにする。
  let css = rawCss.replace(/\/\*[\s\S]*?\*\//g, "");
  // @import ルールを丸ごと落とす（文字列の中身やカッコを含んでも終端の ; か改行まで消す）。
  css = css.replace(/@(?:\\|[a-z0-9_-])*import\b[^;\n]*(?:;|$)/gi, "");
  // 文字列（url("...")）を含む url(...) を安全に走査して、`#` 始まり以外を none に置き換える。
  css = stripExternalCssUrls(css);
  // 逃げ文字で `url(` を隠した宣言（`\75 rl(` 等）を残さないため、バックスラッシュを伴う関数呼び出しを落とす。
  css = css.replace(/\\[0-9a-f]{1,6}\s*[a-z0-9_-]*\s*\([^)]*\)/gi, "none");
  // `<style>` タグを閉じられないようにエスケープする。
  css = css.replace(/<\/style/gi, "<\\/style");
  return css;
}

/** CSS の `url(...)` をパースし、引数が `#` で始まる SVG 内部参照だけを残し、他は `none` にする。 */
function stripExternalCssUrls(css: string): string {
  let out = "";
  let i = 0;
  const lower = css.toLowerCase();
  while (i < css.length) {
    const at = lower.indexOf("url(", i);
    if (at < 0) {
      out += css.slice(i);
      break;
    }
    // 識別子の途中（例: `my-url(`）ならそのまま進める。
    const prev = at > 0 ? css[at - 1] ?? "" : "";
    if (/[a-z0-9_-]/i.test(prev)) {
      out += css.slice(i, at + 4);
      i = at + 4;
      continue;
    }
    out += css.slice(i, at);
    let j = at + 4;
    while (j < css.length && /\s/.test(css[j] ?? "")) j++;
    const quote = css[j] === '"' || css[j] === "'" ? css[j] : null;
    let valueStart = j;
    let valueEnd = j;
    let end = css.length;
    if (quote) {
      valueStart = j + 1;
      j++;
      while (j < css.length) {
        if (css[j] === "\\") {
          j += 2;
          continue;
        }
        if (css[j] === quote) {
          valueEnd = j;
          j++;
          break;
        }
        j++;
      }
      while (j < css.length && css[j] !== ")") j++;
      end = j < css.length ? j + 1 : css.length;
    } else {
      while (j < css.length && css[j] !== ")") {
        if (css[j] === "\\") {
          j += 2;
          continue;
        }
        j++;
      }
      valueEnd = j;
      end = j < css.length ? j + 1 : css.length;
    }
    const inner = css.slice(valueStart, valueEnd).trim();
    if (inner.startsWith("#") && !inner.includes("\\")) {
      out += css.slice(at, end);
    } else {
      out += "none";
    }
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
