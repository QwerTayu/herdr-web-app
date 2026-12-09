import DOMPurify from "dompurify";
import type { AbsolutePath, HttpUrl } from "../protocol/index.ts";
import type { LoadProblem } from "./file-load.ts";
import {
  classifyImageSrc,
  extractLang,
  highlightCodeTokens,
  MAX_MERMAID_CHARS,
  MAX_MERMAID_DIAGRAMS,
  renderMarkdownHtml,
  type StyledSpan,
  sanitizeLinkHref,
  splitFrontmatter,
} from "./markdown-parse.ts";

// Markdown から作った HTML を、DOMPurify で決めたタグと属性だけにして Shadow DOM の中に組む。
// 外の画像は、活性な DOM に入る前に枠とボタンに置き換え、ブラウザから外のホストへは何も出さない。

export type AssetState =
  | { readonly kind: "reading" }
  | { readonly kind: "read"; readonly url: string }
  | { readonly kind: "failed"; readonly problem: LoadProblem };

const ALLOWED_TAGS = [
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "br",
  "hr",
  "blockquote",
  "pre",
  "code",
  "ul",
  "ol",
  "li",
  "dl",
  "dt",
  "dd",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "th",
  "td",
  "a",
  "img",
  "strong",
  "b",
  "em",
  "i",
  "del",
  "s",
  "ins",
  "u",
  "mark",
  "small",
  "sub",
  "sup",
  "kbd",
  "abbr",
  "cite",
  "q",
  "dfn",
  "var",
  "samp",
  "time",
  "details",
  "summary",
  "div",
  "span",
  "figure",
  "figcaption",
] as const;

const ALLOWED_ATTR = [
  "href",
  "src",
  "alt",
  "title",
  "open",
  "colspan",
  "rowspan",
  "align",
  "scope",
  "start",
  "reversed",
  "id",
  "class",
  "dir",
  "lang",
  "width",
  "height",
] as const;

/** Shiki で色を付けるコードの塊の数。これより後は、色を付けずにそのまま出す。 */
export const MAX_HIGHLIGHTS = 200;

/** 手元から読む画像のファイル数。これより多い分は読まずに、知らせだけを出す。 */
export const MAX_MARKDOWN_IMAGES = 200;

const TAG_SET: ReadonlySet<string> = new Set(ALLOWED_TAGS);
const ATTR_SET: ReadonlySet<string> = new Set(ALLOWED_ATTR);
/** Markdown の側から持ち込んでよいクラス名。内部の UI クラスを偽装させない。 */
const SAFE_CLASS = /^(?:md-alert(?:-(?:note|tip|important|warning|caution|title))?|language-[a-z0-9_+#.-]+)$/i;

const FORBID_CONTENTS = [
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "form",
  "button",
  "select",
  "textarea",
  "option",
  "svg",
  "math",
  "template",
  "noscript",
];

export type MarkdownDomOptions = {
  readonly doc: Document;
  readonly source: string;
  readonly markdownPath: AbsolutePath;
  readonly copyText: (text: string) => void;
  readonly requestRemoteImage: (url: HttpUrl) => void;
};

export type BuiltMarkdownDom = {
  readonly article: HTMLElement;
  readonly localImagePaths: readonly AbsolutePath[];
  updateImages(localImages: ReadonlyMap<AbsolutePath, AssetState>, remoteImages: ReadonlyMap<HttpUrl, AssetState>): void;
  dispose(): void;
};

type LocalSlot = {
  readonly holder: HTMLElement;
  readonly alt: string;
  readonly label: string;
  rendered: string | null;
};

type RemoteSlot = {
  readonly holder: HTMLElement;
  readonly alt: string;
  readonly url: HttpUrl;
  rendered: string | null;
};

export function buildMarkdownDom({ doc, source, markdownPath, copyText, requestRemoteImage }: MarkdownDomOptions): BuiltMarkdownDom {
  const { frontmatter, body } = splitFrontmatter(source);
  const rawHtml = renderMarkdownHtml(body);

  // DOMPurify は不活性な <template> 文書の中で解析する。活性な文書に移す前に、危ない属性と外の画像の src をすべて外す。
  // 中の DOMParser は、不活性な文書でも開始タグの on* 属性を見つけると securitypolicyviolation (script-src-attr) を
  // 出すが、スクリプトは動かず、on* 属性もここで落ちる。
  const fragment =
    DOMPurify.sanitize(rawHtml, {
      ALLOWED_TAGS: [...ALLOWED_TAGS],
      ALLOWED_ATTR: [...ALLOWED_ATTR],
      ALLOWED_NAMESPACES: ["http://www.w3.org/1999/xhtml"],
      ALLOW_DATA_ATTR: false,
      ALLOW_ARIA_ATTR: false,
      ADD_FORBID_CONTENTS: FORBID_CONTENTS,
      SANITIZE_DOM: true,
      SANITIZE_NAMED_PROPS: true,
      RETURN_DOM_FRAGMENT: true,
    }) ?? doc.createDocumentFragment();

  const inertDoc = fragment.ownerDocument ?? doc;
  scrubAttributes(fragment);
  scrubLinks(fragment);

  const localSlots = new Map<AbsolutePath, LocalSlot[]>();
  const remoteSlots = new Map<HttpUrl, RemoteSlot[]>();
  replaceImages(fragment, inertDoc, markdownPath, localSlots, remoteSlots);

  const adopted = doc.adoptNode(fragment);
  const article = doc.createElement("article");
  article.className = "md";

  if (frontmatter !== null) {
    const box = doc.createElement("aside");
    box.className = "md-frontmatter";
    box.setAttribute("aria-label", "frontmatter");
    const pre = doc.createElement("pre");
    pre.textContent = frontmatter;
    box.append(pre);
    article.append(box);
  }

  article.append(adopted);

  // href のないリンクや、万一残った http/https 以外のリンクを押しても、このページの中では何も動かさない。
  article.addEventListener("click", (event) => {
    const target = event.target;
    const anchor = target instanceof Element ? target.closest("a") : null;
    if (!anchor) return;
    const safe = sanitizeLinkHref(anchor.getAttribute("href") ?? "");
    if (!safe) event.preventDefault();
  });

  // 捨てたときに、順番待ちの Mermaid と、あとから返る処理をまとめて止める。
  const aborter = new AbortController();
  let highlights = 0;
  let mermaids = 0;
  const timers = new Set<ReturnType<typeof setTimeout>>();

  // 本文のコードブロックにコピーボタンを添え、Mermaid は図に、ほかは Shiki で色付けする（frontmatter の <pre> は除く）。
  for (const pre of [...article.querySelectorAll("pre")]) {
    // 入れ子の <pre> は、外側だけを囲む。内側まで囲むと、コピーボタンも色付けも二重になる。
    if (pre.closest(".md-frontmatter, .md-code-block")) continue;
    const code = pre.querySelector("code");
    const langClass = [...(code?.classList ?? [])].find((name) => name.toLowerCase().startsWith("language-")) ?? "";
    const lang = extractLang(langClass);
    const rawCode = (code ?? pre).textContent ?? "";

    const wrapper = doc.createElement("div");
    wrapper.className = lang === "mermaid" ? "md-code-block md-mermaid-block" : "md-code-block";
    const bar = doc.createElement("div");
    bar.className = "md-code-bar";
    const langLabel = doc.createElement("span");
    langLabel.className = "md-code-lang";
    langLabel.textContent = lang;
    const copyButton = doc.createElement("button");
    copyButton.type = "button";
    copyButton.className = "md-copy-btn";
    copyButton.setAttribute("aria-label", "Copy code");
    copyButton.textContent = "Copy";
    copyButton.addEventListener("click", (event) => {
      event.stopPropagation();
      copyText(rawCode);
      copyButton.textContent = "Copied";
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (!aborter.signal.aborted) copyButton.textContent = "Copy";
      }, 1_500);
      timers.add(timer);
    });
    bar.append(langLabel, copyButton);
    pre.replaceWith(wrapper);
    wrapper.append(bar, pre);

    if (code && lang === "mermaid") {
      if (mermaids >= MAX_MERMAID_DIAGRAMS) {
        showMermaidNote(doc, wrapper, pre, `Too many Mermaid diagrams (limit ${MAX_MERMAID_DIAGRAMS}). Showing code instead.`, "skipped");
      } else if (rawCode.length > MAX_MERMAID_CHARS) {
        showMermaidNote(doc, wrapper, pre, `Diagram is too large (limit ${MAX_MERMAID_CHARS} characters). Showing code instead.`, "skipped");
      } else {
        mermaids++;
        wrapper.dataset.mermaid = "rendering";
        const status = doc.createElement("div");
        status.className = "md-mermaid-status";
        status.textContent = "Rendering diagram…";
        pre.hidden = true;
        wrapper.insertBefore(status, pre);
        void import("./markdown-mermaid.ts")
          .then(({ renderMermaidDiagram }) => renderMermaidDiagram(rawCode, doc, aborter.signal))
          .then(
            (result) => {
              if (aborter.signal.aborted) return;
              if (result.ok) {
                status.remove();
                pre.remove();
                const stage = doc.createElement("div");
                stage.className = "md-mermaid-stage";
                const stageShadow = stage.attachShadow({ mode: "open" });
                stageShadow.adoptedStyleSheets = [mermaidStageStyleSheet()];
                stageShadow.replaceChildren(result.svg);
                wrapper.append(stage);
                wrapper.dataset.mermaid = "rendered";
              } else {
                status.remove();
                pre.hidden = false;
                showMermaidNote(doc, wrapper, pre, `Couldn't draw Mermaid diagram: ${result.reason}`, "failed");
              }
            },
            () => {
              if (aborter.signal.aborted) return;
              status.remove();
              pre.hidden = false;
              showMermaidNote(doc, wrapper, pre, "Couldn't load the Mermaid renderer.", "failed");
            },
          );
      }
      continue;
    }

    if (code && lang && highlights < MAX_HIGHLIGHTS) {
      highlights++;
      const trailingNewline = rawCode.endsWith("\n");
      void highlightCodeTokens(rawCode, lang).then((lines) => {
        if (aborter.signal.aborted || !lines) return;
        applyHighlightedTokens(doc, code, lines, lang, trailingNewline);
      });
    }
  }

  const updateImages = (
    localImages: ReadonlyMap<AbsolutePath, AssetState>,
    remoteImages: ReadonlyMap<HttpUrl, AssetState>,
  ): void => {
    for (const [path, slots] of localSlots) {
      const state = localImages.get(path) ?? { kind: "reading" };
      const key = state.kind === "read" ? `read:${state.url}` : state.kind === "failed" ? `failed:${state.problem}` : "reading";
      for (const slot of slots) {
        if (slot.rendered === key) continue;
        slot.rendered = key;
        renderLocalSlot(doc, slot, state);
      }
    }
    for (const [url, slots] of remoteSlots) {
      const state = remoteImages.get(url) ?? null;
      const key =
        state === null
          ? "idle"
          : state.kind === "read"
            ? `read:${state.url}`
            : state.kind === "failed"
              ? `failed:${state.problem}`
              : "reading";
      for (const slot of slots) {
        if (slot.rendered === key) continue;
        slot.rendered = key;
        renderRemoteSlot(doc, slot, state, () => requestRemoteImage(url));
      }
    }
  };

  return {
    article,
    localImagePaths: [...localSlots.keys()],
    updateImages,
    dispose() {
      aborter.abort();
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    },
  };
}

function scrubAttributes(fragment: DocumentFragment): void {
  for (const element of [...fragment.querySelectorAll("*")]) {
    const tag = element.tagName.toLowerCase();
    if (!TAG_SET.has(tag)) {
      element.remove();
      continue;
    }
    for (const attr of [...element.attributes]) {
      const name = attr.name.toLowerCase();
      if (name.startsWith("on") || name === "style" || !ATTR_SET.has(name)) {
        element.removeAttribute(attr.name);
      }
    }
    const rawClass = element.getAttribute("class");
    if (rawClass !== null) {
      const kept = rawClass
        .split(/\s+/)
        .filter((token) => token !== "" && SAFE_CLASS.test(token))
        .join(" ");
      if (kept === "") element.removeAttribute("class");
      else element.setAttribute("class", kept);
    }
  }
}

function scrubLinks(fragment: DocumentFragment): void {
  for (const anchor of [...fragment.querySelectorAll("a")]) {
    const safe = sanitizeLinkHref(anchor.getAttribute("href") ?? "");
    if (!safe) {
      anchor.removeAttribute("href");
    } else {
      anchor.setAttribute("href", safe);
      anchor.setAttribute("target", "_blank");
      anchor.setAttribute("rel", "noopener noreferrer");
      // title は、書いた人のものを残さず、いつも本当の行き先にする。別の URL を書いて、行き先を偽れないように。
      anchor.setAttribute("title", safe);
    }
  }
}

function replaceImages(
  fragment: DocumentFragment,
  inertDoc: Document,
  markdownPath: AbsolutePath,
  localSlots: Map<AbsolutePath, LocalSlot[]>,
  remoteSlots: Map<HttpUrl, RemoteSlot[]>,
): void {
  for (const img of [...fragment.querySelectorAll("img")]) {
    const rawSrc = img.getAttribute("src") ?? "";
    const alt = img.getAttribute("alt") ?? "";
    img.removeAttribute("src");
    const target = classifyImageSrc(rawSrc, markdownPath);
    if (target.kind === "blocked") {
      img.remove();
      continue;
    }
    const holder = inertDoc.createElement("span");
    if (target.kind === "local") {
      holder.className = "md-local-image";
      img.replaceWith(holder);
      const list = localSlots.get(target.path);
      // ファイル数が上限を超えたら、読まない。同じファイルを何度も出す分は、読み直さないので数えない。
      if (!list && localSlots.size >= MAX_MARKDOWN_IMAGES) {
        const note = inertDoc.createElement("span");
        note.className = "md-image-note";
        note.textContent = `Image not loaded (limit ${MAX_MARKDOWN_IMAGES} images): ${alt || rawSrc}`;
        holder.append(note);
        continue;
      }
      const slots = list ?? [];
      slots.push({ holder, alt, label: alt || rawSrc, rendered: null });
      localSlots.set(target.path, slots);
    } else {
      holder.className = "md-remote-image";
      img.replaceWith(holder);
      const list = remoteSlots.get(target.url) ?? [];
      list.push({ holder, alt, url: target.url, rendered: null });
      remoteSlots.set(target.url, list);
    }
  }
}

function renderLocalSlot(doc: Document, { holder, alt, label }: LocalSlot, state: AssetState): void {
  if (state.kind === "read") {
    const img = doc.createElement("img");
    img.src = state.url;
    img.alt = alt;
    holder.replaceChildren(img);
    return;
  }
  const note = doc.createElement("span");
  note.className = state.kind === "failed" ? "md-image-note err" : "md-image-note";
  note.textContent = state.kind === "failed" ? `Couldn't load image: ${label}` : `Loading image: ${label}`;
  holder.replaceChildren(note);
}

function renderRemoteSlot(doc: Document, { holder, alt, url }: RemoteSlot, state: AssetState | null, load: () => void): void {
  if (state?.kind === "read") {
    const img = doc.createElement("img");
    img.src = state.url;
    img.alt = alt;
    holder.replaceChildren(img);
    return;
  }
  const box = doc.createElement("span");
  box.className = "md-remote-box";
  if (alt) {
    const title = doc.createElement("span");
    title.className = "md-remote-alt";
    title.textContent = alt;
    box.append(title);
  }
  const code = doc.createElement("code");
  code.className = "md-remote-url";
  code.textContent = url;
  box.append(code);

  if (state?.kind === "reading") {
    const status = doc.createElement("span");
    status.className = "md-remote-status";
    status.textContent = "Reading on the machine…";
    box.append(status);
  } else {
    if (state?.kind === "failed") {
      const err = doc.createElement("span");
      err.className = "md-remote-err";
      err.textContent = "Couldn't read it";
      box.append(err);
    }
    const button = doc.createElement("button");
    button.type = "button";
    button.className = "md-remote-btn";
    button.textContent = state?.kind === "failed" ? "Read again" : "Read image on the machine";
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      load();
    });
    box.append(button);
  }
  holder.replaceChildren(box);
}

function showMermaidNote(doc: Document, wrapper: HTMLElement, pre: HTMLElement, message: string, state: "failed" | "skipped"): void {
  const note = doc.createElement("div");
  note.className = state === "failed" ? "md-mermaid-error" : "md-mermaid-note";
  note.textContent = message;
  wrapper.insertBefore(note, pre);
  wrapper.dataset.mermaid = state;
}

function applyHighlightedTokens(
  doc: Document,
  codeElement: HTMLElement,
  lines: readonly (readonly StyledSpan[])[],
  lang: string,
  trailingNewline: boolean,
): void {
  const fragment = doc.createDocumentFragment();
  lines.forEach((line, index) => {
    if (index > 0) fragment.append("\n");
    for (const token of line) {
      if (!token.color && !token.italic && !token.bold && !token.underline && !token.strike) {
        fragment.append(token.content);
        continue;
      }
      const span = doc.createElement("span");
      span.textContent = token.content;
      if (token.color) span.style.color = token.color;
      if (token.italic) span.style.fontStyle = "italic";
      if (token.bold) span.style.fontWeight = "600";
      if (token.underline && token.strike) span.style.textDecoration = "underline line-through";
      else if (token.underline) span.style.textDecoration = "underline";
      else if (token.strike) span.style.textDecoration = "line-through";
      fragment.append(span);
    }
  });
  if (trailingNewline) fragment.append("\n");
  codeElement.replaceChildren(fragment);
  codeElement.dataset.highlighted = lang;
}

const MARKDOWN_CSS = `
:host {
  display: block;
  color: #cccccc;
  font: 13.5px / 1.65 system-ui, "Hiragino Sans", "Yu Gothic UI", "Noto Sans CJK JP", sans-serif;
  user-select: text;
  -webkit-user-select: text;
}

* {
  box-sizing: border-box;
}

.md {
  max-width: 820px;
  margin: 0 auto;
  padding: 20px 24px 36px;
  overflow-wrap: break-word;
}

@media (any-pointer: coarse) {
  :host {
    font-size: 14.5px;
  }
  .md {
    padding: 16px 16px 28px;
  }
}

.md > :first-child {
  margin-top: 0;
}

.md > :last-child {
  margin-bottom: 0;
}

h1, h2, h3, h4, h5, h6 {
  color: #e6e6e6;
  font-weight: 600;
  line-height: 1.35;
  margin: 1.4em 0 0.55em;
}

h1 {
  font-size: 1.6em;
  padding-bottom: 0.3em;
  border-bottom: 1px solid #2b2b2b;
}

h2 {
  font-size: 1.32em;
  padding-bottom: 0.25em;
  border-bottom: 1px solid #2b2b2b;
}

h3 {
  font-size: 1.14em;
}

h4, h5, h6 {
  font-size: 1em;
}

p, ul, ol, dl, blockquote, table, details, figure {
  margin: 0.8em 0;
}

ul, ol {
  padding-left: 1.6em;
}

li + li {
  margin-top: 0.25em;
}

hr {
  border: 0;
  border-top: 1px solid #2b2b2b;
  margin: 1.5em 0;
}

a {
  color: #3b8eea;
  text-decoration: none;
}

a[href]:hover {
  text-decoration: underline;
}

a:not([href]) {
  color: inherit;
  cursor: default;
}

code, kbd, samp {
  font: 0.9em / 1.45 Menlo, Consolas, "DejaVu Sans Mono", monospace;
}

:not(pre) > code {
  padding: 0.15em 0.4em;
  border-radius: 4px;
  background: #2b2b2b;
  color: #e6e6e6;
}

kbd {
  padding: 0.1em 0.4em;
  border: 1px solid #3c3c3c;
  border-radius: 4px;
  background: #181818;
}

blockquote {
  padding: 0.2em 0 0.2em 1em;
  border-left: 3px solid #3c3c3c;
  color: #9d9d9d;
}

.md-frontmatter {
  margin: 0 0 1.2em;
  padding: 10px 14px;
  border: 1px solid #2b2b2b;
  border-radius: 8px;
  background: #181818;
}

.md-frontmatter pre {
  margin: 0;
  font: 12px / 1.55 Menlo, Consolas, "DejaVu Sans Mono", monospace;
  color: #9d9d9d;
  white-space: pre-wrap;
}

.md-alert {
  margin: 1em 0;
  padding: 10px 14px;
  border-left: 3.5px solid var(--alert, #3b8eea);
  border-radius: 0 7px 7px 0;
  background: #181818;
}

.md-alert-note { --alert: #3b8eea; }
.md-alert-tip { --alert: #3fb950; }
.md-alert-important { --alert: #a371f7; }
.md-alert-warning { --alert: #d29922; }
.md-alert-caution { --alert: #f14c4c; }

.md-alert > :last-child {
  margin-bottom: 0;
}

.md-alert-title {
  margin: 0 0 0.4em;
  font-weight: 600;
  color: var(--alert, #3b8eea);
}

details {
  padding: 8px 12px;
  border: 1px solid #2b2b2b;
  border-radius: 8px;
  background: #181818;
}

summary {
  cursor: pointer;
  font-weight: 600;
  color: #e6e6e6;
}

details[open] > summary {
  margin-bottom: 0.5em;
}

.md-code-block {
  margin: 1em 0;
  border: 1px solid #2b2b2b;
  border-radius: 8px;
  background: #181818;
  overflow: hidden;
}

.md-code-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 28px;
  padding: 2px 8px 2px 12px;
  border-bottom: 1px solid #2b2b2b;
  background: #1b1b1b;
}

.md-code-lang {
  font: 11px Menlo, Consolas, "DejaVu Sans Mono", monospace;
  color: #7d858e;
}

.md-copy-btn, .md-remote-btn {
  font: inherit;
  font-size: 11.5px;
  color: #cccccc;
  background: #2b2b2b;
  border: 0;
  border-radius: 5px;
  padding: 2px 9px;
  min-height: 22px;
  cursor: pointer;
  touch-action: manipulation;
}

.md-copy-btn:hover, .md-remote-btn:hover {
  background: #383838;
}

@media (any-pointer: coarse) {
  .md-copy-btn, .md-remote-btn {
    min-height: 34px;
    padding: 4px 12px;
    font-size: 12.5px;
  }
}

.md-code-block pre {
  margin: 0;
  padding: 12px 14px;
  overflow-x: auto;
  font: 12.5px / 1.55 Menlo, Consolas, "DejaVu Sans Mono", monospace;
  color: #cccccc;
}

.md-code-block pre code {
  background: none;
  padding: 0;
  font: inherit;
  color: inherit;
}

.md-mermaid-status,
.md-mermaid-note,
.md-mermaid-error {
  padding: 8px 14px;
  font-size: 12px;
  line-height: 1.5;
}

.md-mermaid-status,
.md-mermaid-note {
  color: #9d9d9d;
}

.md-mermaid-note,
.md-mermaid-error {
  border-bottom: 1px solid #2b2b2b;
  background: #1c1c1c;
}

.md-mermaid-error {
  color: #f14c4c;
}

.md-mermaid-stage {
  padding: 14px;
  background: #181818;
}

table {
  border-collapse: collapse;
  display: block;
  max-width: 100%;
  overflow-x: auto;
}

th, td {
  padding: 6px 12px;
  border: 1px solid #2b2b2b;
}

th {
  background: #181818;
  font-weight: 600;
}

img {
  display: inline-block;
  max-width: 100%;
  height: auto;
  border-radius: 6px;
  background: #2b2b2b;
}

.md-image-note {
  display: inline-block;
  padding: 4px 8px;
  border: 1px solid #2b2b2b;
  border-radius: 6px;
  background: #181818;
  color: #9d9d9d;
  font-size: 12px;
}

.md-image-note.err, .md-remote-err {
  color: #f14c4c;
}

.md-remote-image {
  display: block;
  margin: 0.6em 0;
}

.md-remote-box {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 10px;
  max-width: 100%;
  padding: 8px 12px;
  border: 1px dashed #3c3c3c;
  border-radius: 8px;
  background: #181818;
  color: #9d9d9d;
  font-size: 12px;
}

.md-remote-alt {
  color: #cccccc;
  font-weight: 500;
}

.md-remote-url {
  color: #7d858e;
  word-break: break-all;
}
`;

let sharedSheet: CSSStyleSheet | null = null;
let sharedMermaidSheet: CSSStyleSheet | null = null;

/** Shadow DOM に当てる共通のスタイルシート。`<style>` 要素を DOM に置かずに済む。 */
export function markdownStyleSheet(): CSSStyleSheet {
  if (!sharedSheet) {
    sharedSheet = new CSSStyleSheet();
    sharedSheet.replaceSync(MARKDOWN_CSS);
  }
  return sharedSheet;
}

/** Mermaid 図 1 つごとの Shadow DOM に当てるスタイル。図の `<style>` が本文に漏れないように分離する。 */
function mermaidStageStyleSheet(): CSSStyleSheet {
  if (!sharedMermaidSheet) {
    sharedMermaidSheet = new CSSStyleSheet();
    sharedMermaidSheet.replaceSync(`
:host {
  display: block;
  overflow-x: auto;
}
svg {
  display: block;
  max-width: 100%;
  height: auto;
  margin: 0 auto;
}
`);
  }
  return sharedMermaidSheet;
}
