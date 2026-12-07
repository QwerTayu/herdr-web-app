import MarkdownIt from "markdown-it";
import { type AbsolutePath, type HttpUrl, readHttpUrl, resolveRelativePath } from "../protocol/index.ts";

// DOM に頼らない Markdown の変換と、URL・画像の仕分け、Shiki の色付け。
// 危険な HTML を削る仕事は、このあとの markdown-dom.ts がブラウザの DOMPurify で行う。

export type AlertKind = "note" | "tip" | "important" | "warning" | "caution";

const ALERT_LABELS: Readonly<Record<AlertKind, string>> = {
  note: "Note",
  tip: "Tip",
  important: "Important",
  warning: "Warning",
  caution: "Caution",
};

const ALERT_HEAD = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\r?\n([\s\S]*))?$/i;

export type ParsedFrontmatter = {
  readonly frontmatter: string | null;
  readonly body: string;
};

/** 先頭に `---` で囲まれた frontmatter があれば切り出し、残りの本文と分ける。閉じがなければ本文のままにする。 */
export function splitFrontmatter(source: string): ParsedFrontmatter {
  const clean = source.startsWith("\uFEFF") ? source.slice(1) : source;
  const firstBreak = clean.indexOf("\n");
  if (firstBreak < 0) return { frontmatter: null, body: clean };
  const firstLine = clean.slice(0, firstBreak).replace(/\r$/, "");
  if (!/^---[ \t]*$/.test(firstLine)) return { frontmatter: null, body: clean };

  let cursor = firstBreak + 1;
  while (cursor <= clean.length) {
    const nextBreak = clean.indexOf("\n", cursor);
    const lineEnd = nextBreak < 0 ? clean.length : nextBreak;
    const line = clean.slice(cursor, lineEnd).replace(/\r$/, "");
    if (/^---[ \t]*$/.test(line)) {
      const frontmatter = clean.slice(firstBreak + 1, cursor).replace(/\r?\n$/, "");
      const body = nextBreak < 0 ? "" : clean.slice(nextBreak + 1);
      return { frontmatter, body };
    }
    if (nextBreak < 0) break;
    cursor = nextBreak + 1;
  }
  return { frontmatter: null, body: clean };
}

function createMarkdownParser() {
  const md = new MarkdownIt({ html: true, linkify: true });
  // inline を展開する前に `> [!NOTE]` の先頭行を切り離すと、2 行目以降の太字やリンクもそのまま展開される。
  md.core.ruler.before("inline", "github_alerts", (state) => {
    const { tokens } = state;
    for (let i = 0; i < tokens.length; i++) {
      const open = tokens[i];
      if (!open || open.type !== "blockquote_open") continue;
      let depth = 1;
      let closeAt = -1;
      for (let j = i + 1; j < tokens.length; j++) {
        const current = tokens[j];
        if (!current) continue;
        if (current.type === "blockquote_open") depth++;
        else if (current.type === "blockquote_close" && --depth === 0) {
          closeAt = j;
          break;
        }
      }
      const close = closeAt >= 0 ? tokens[closeAt] : undefined;
      const firstOpen = tokens[i + 1];
      const firstInline = tokens[i + 2];
      const firstClose = tokens[i + 3];
      if (!close || firstOpen?.type !== "paragraph_open" || firstInline?.type !== "inline" || firstClose?.type !== "paragraph_close") {
        continue;
      }
      const match = ALERT_HEAD.exec(firstInline.content);
      if (!match) continue;
      const kind = (match[1] ?? "note").toLowerCase() as AlertKind;
      const rest = match[2] ?? "";

      open.tag = "div";
      open.attrSet("class", `md-alert md-alert-${kind}`);
      close.tag = "div";

      const titleOpen = new state.Token("paragraph_open", "p", 1);
      titleOpen.attrSet("class", "md-alert-title");
      const titleInline = new state.Token("inline", "", 0);
      titleInline.content = ALERT_LABELS[kind];
      titleInline.children = [];
      const titleClose = new state.Token("paragraph_close", "p", -1);

      if (rest.trim() === "") {
        tokens.splice(i + 1, 3, titleOpen, titleInline, titleClose);
      } else {
        firstInline.content = rest;
        tokens.splice(i + 1, 0, titleOpen, titleInline, titleClose);
      }
    }
  });
  return md;
}

let parser: ReturnType<typeof createMarkdownParser> | null = null;

/** Markdown の本文を HTML に直す。出力はまだ信頼せず、必ず DOMPurify に通してから使う。 */
export function renderMarkdownHtml(body: string): string {
  parser ??= createMarkdownParser();
  return parser.render(body);
}

/**
 * Chromium の DOMParser は、不活性な文書でも開始タグに on* 属性を見つけた瞬間に window へ
 * securitypolicyviolation (script-src-attr) を飛ばす。DOMPurify に渡す前に開始タグ内の on* 属性名を
 * data-on* に変え、直後の DOMPurify（ALLOW_DATA_ATTR: false）で跡形もなく落とす。
 * タグの外の文字や、エスケープ済みのコードブロックの中身は 1 文字も変えない。
 */
export function disarmInlineEventAttrs(html: string): string {
  let out = "";
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) {
      out += html.slice(i);
      break;
    }
    out += html.slice(i, lt);
    if (html.startsWith("<!--", lt)) {
      const endComment = html.indexOf("-->", lt + 4);
      if (endComment < 0) {
        out += html.slice(lt);
        break;
      }
      out += html.slice(lt, endComment + 3);
      i = endComment + 3;
      continue;
    }
    const next = html[lt + 1] ?? "";
    if (!/[a-zA-Z]/.test(next)) {
      out += "<";
      i = lt + 1;
      continue;
    }
    let cursor = lt + 1;
    while (cursor < html.length && /[^\s/>]/.test(html[cursor] ?? "")) cursor++;
    out += html.slice(lt, cursor);

    while (cursor < html.length) {
      const ch = html[cursor] ?? "";
      if (ch === ">") {
        out += ">";
        cursor++;
        break;
      }
      if (/[\s/=]/.test(ch)) {
        out += ch;
        cursor++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        const endQuote = html.indexOf(ch, cursor + 1);
        if (endQuote < 0) {
          out += html.slice(cursor);
          cursor = html.length;
          break;
        }
        out += html.slice(cursor, endQuote + 1);
        cursor = endQuote + 1;
        continue;
      }
      const nameStart = cursor;
      while (cursor < html.length && !/[\s=/>"']/.test(html[cursor] ?? "")) cursor++;
      const attrName = html.slice(nameStart, cursor);
      let afterName = cursor;
      while (afterName < html.length && /\s/.test(html[afterName] ?? "")) afterName++;
      const hasValue = html[afterName] === "=";
      out += hasValue && /^on[a-zA-Z0-9_-]*$/i.test(attrName) ? `data-${attrName}` : attrName;
      if (!hasValue) continue;

      let valueStart = afterName + 1;
      while (valueStart < html.length && /\s/.test(html[valueStart] ?? "")) valueStart++;
      out += html.slice(cursor, valueStart);
      cursor = valueStart;
      const quote = html[cursor];
      if (quote === '"' || quote === "'") {
        const endQuote = html.indexOf(quote, cursor + 1);
        if (endQuote < 0) {
          out += html.slice(cursor);
          cursor = html.length;
          break;
        }
        out += html.slice(cursor, endQuote + 1);
        cursor = endQuote + 1;
      } else {
        while (cursor < html.length && !/[\s>]/.test(html[cursor] ?? "")) cursor++;
        out += html.slice(valueStart, cursor);
      }
    }
    i = cursor;
  }
  return out;
}

/** リンクとして許す URL。http と https のほか（javascript:、data:、相対パス、# など）はすべて null。 */
export function sanitizeLinkHref(rawHref: string): HttpUrl | null {
  const trimmed = rawHref.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return readHttpUrl(parsed.href);
  } catch {
    return null;
  }
}

export type ImageTarget =
  /** 同じマシンから読む、相対パスの画像。 */
  | { readonly kind: "local"; readonly path: AbsolutePath }
  /** 初めは読まず、人が押したときだけマシンが `curl` で取るネットの画像。 */
  | { readonly kind: "remote"; readonly url: HttpUrl }
  /** `data:`・`javascript:`・絶対パスなど、読まないもの。 */
  | { readonly kind: "blocked" };

/** Markdown の中の画像の行き先を仕分ける。 */
export function classifyImageSrc(rawSrc: string, markdownPath: AbsolutePath): ImageTarget {
  const trimmed = rawSrc.trim();
  if (trimmed === "") return { kind: "blocked" };
  if (/^https?:\/\//i.test(trimmed)) {
    const url = sanitizeLinkHref(trimmed);
    return url ? { kind: "remote", url } : { kind: "blocked" };
  }
  if (trimmed.startsWith("/") || trimmed.startsWith("#") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    return { kind: "blocked" };
  }
  const resolved = resolveRelativePath(markdownPath, trimmed);
  return resolved ? { kind: "local", path: resolved } : { kind: "blocked" };
}

const IMAGE_TYPES: Readonly<Record<string, string>> = {
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  tif: "image/tiff",
  tiff: "image/tiff",
  heic: "image/heic",
  heif: "image/heif",
};

/** 拡張子か先頭の文字から画像の MIME 型を決める。SVG は型がないと `<img>` で描かれない。 */
export function sniffImageType(pathOrUrl: string, bytes: Uint8Array): string {
  const clean = pathOrUrl.split(/[?#]/, 1)[0] ?? "";
  const file = clean.slice(clean.lastIndexOf("/") + 1);
  const ext = file.includes(".") ? (file.split(".").at(-1)?.toLowerCase() ?? "") : "";
  const known = IMAGE_TYPES[ext];
  if (known) return known;
  const head = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, 512)).trimStart();
  if (/^(?:<\?xml[\s\S]*?\?>\s*)?(?:<!DOCTYPE\s+svg[\s\S]*?>\s*)?<svg[\s>]/i.test(head)) return "image/svg+xml";
  return "";
}

/** コードブロックのクラスや info から、最初の言語名を取り出す。 */
export function extractLang(raw: string): string {
  const cleaned = raw.trim().replace(/^language-/i, "");
  return cleaned.split(/[\s:{]/, 1)[0]?.toLowerCase() ?? "";
}

export type StyledSpan = {
  readonly content: string;
  readonly color: string | null;
  readonly italic: boolean;
  readonly bold: boolean;
  readonly underline: boolean;
  readonly strike: boolean;
};

const PLAIN_LANGS: ReadonlySet<string> = new Set(["text", "plain", "plaintext", "txt"]);
const THEME = "dark-plus";

type LoadedShiki = {
  readonly core: import("shiki/core").HighlighterCore;
  readonly langs: Readonly<Record<string, import("shiki/core").LanguageInput | undefined>>;
  readonly loading: Map<string, Promise<boolean>>;
};

let shikiPromise: Promise<LoadedShiki> | null = null;

function loadShiki(): Promise<LoadedShiki> {
  shikiPromise ??= (async () => {
    // WebAssembly を使わず、JavaScript の正規表現エンジンだけで動かす。
    const [{ createHighlighterCore }, { createJavaScriptRegexEngine }, { bundledLanguages }, { bundledThemes }] = await Promise.all([
      import("shiki/core"),
      import("shiki/engine/javascript"),
      import("shiki/langs"),
      import("shiki/themes"),
    ]);
    const core = await createHighlighterCore({
      themes: [bundledThemes[THEME]],
      langs: [],
      engine: createJavaScriptRegexEngine({ forgiving: true }),
    });
    const langs = bundledLanguages as Readonly<Record<string, import("shiki/core").LanguageInput | undefined>>;
    return { core, langs, loading: new Map() };
  })();
  return shikiPromise;
}

/**
 * Shiki でコードを行ごとの色付きトークンに分ける。知らない言語や色付け不要の言語なら null。
 * 結果の HTML は使わず、呼び出し側が `textContent` で DOM を組み立てる。
 */
export async function highlightCodeTokens(code: string, rawLang: string): Promise<readonly (readonly StyledSpan[])[] | null> {
  const lang = extractLang(rawLang);
  if (!lang || PLAIN_LANGS.has(lang)) return null;
  try {
    const { core, langs, loading } = await loadShiki();
    const loader = langs[lang];
    if (!loader) return null;
    if (!core.getLoadedLanguages().includes(lang)) {
      let pending = loading.get(lang);
      if (!pending) {
        pending = core
          .loadLanguage(loader)
          .then(() => true)
          .catch(() => false);
        loading.set(lang, pending);
      }
      if (!(await pending)) return null;
    }
    const body = code.endsWith("\n") ? code.slice(0, -1) : code;
    if (body === "") return [];
    const lines = core.codeToTokensBase(body, { lang, theme: THEME });
    return lines.map((line) =>
      line.map((token) => {
        // FontStyle.NotSet は -1 なので、正の値のときだけビットを見る。
        const flags = token.fontStyle !== undefined && token.fontStyle > 0 ? token.fontStyle : 0;
        return {
          content: token.content,
          color: token.color ?? null,
          italic: (flags & 1) !== 0,
          bold: (flags & 2) !== 0,
          underline: (flags & 4) !== 0,
          strike: (flags & 8) !== 0,
        };
      }),
    );
  } catch {
    return null;
  }
}
