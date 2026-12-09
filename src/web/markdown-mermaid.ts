import DOMPurify from "dompurify";
import { MAX_MERMAID_CHARS } from "./markdown-frontmatter.ts";

// ```mermaid のコードの塊を SVG にして、DOMPurify（SVG のプロファイル）で無害化してから返す。
// このファイルは、Mermaid の塊がある Markdown を開いたときにだけ `await import` で読み込む。

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

/** 1 つの Mermaid の図の辺の数の上限。 */
export const MAX_MERMAID_EDGES = 500;

type MermaidApi = (typeof import("mermaid"))["default"];

let mermaidPromise: Promise<MermaidApi> | null = null;
/** `mermaid.render` は内部の描画先を共有するため、同時に 1 つずつ順に進める。 */
let renderQueue: Promise<unknown> = Promise.resolve();
let nextDiagramId = 0;

function loadMermaid(): Promise<MermaidApi> {
  mermaidPromise ??= import("mermaid").then(({ default: mermaid }) => {
    mermaid.initialize({
      startOnLoad: false,
      theme: "dark",
      securityLevel: "strict",
      suppressErrorRendering: true,
      maxTextSize: MAX_MERMAID_CHARS,
      maxEdges: MAX_MERMAID_EDGES,
      // 図の中の %%{init: ...}%% から安全設定や、CSS の値になる設定を上書きさせない。
      secure: [
        "secure",
        "securityLevel",
        "startOnLoad",
        "maxTextSize",
        "themeCSS",
        "themeVariables",
        "fontFamily",
        "altFontFamily",
        "legacyMathML",
        "forceLegacyMathML",
      ],
      // <foreignObject> を使わず SVG の文字だけで描く。DOMPurify で foreignObject を落としても文字が残る。
      htmlLabels: false,
      flowchart: { htmlLabels: false },
      class: { htmlLabels: false },
    });
    return mermaid;
  });
  return mermaidPromise;
}

export type MermaidResult =
  | { readonly ok: true; readonly svg: SVGSVGElement }
  | { readonly ok: false; readonly reason: string };

/**
 * Mermaid のコードを SVG 要素にして返す。
 * 失敗したときは、わけを文字列で返す。図の中のクリックやリンクの動作（`bindFunctions`）は使わない。
 * `signal` が中止になっていたら描かない。描画は 1 つずつ順に進むので、捨てた図で後ろをつかえさせない。
 */
export function renderMermaidDiagram(code: string, doc: Document, signal: AbortSignal): Promise<MermaidResult> {
  const trimmed = code.trim();
  if (trimmed === "") return Promise.resolve({ ok: false, reason: "Empty diagram." });
  if (code.length > MAX_MERMAID_CHARS) {
    return Promise.resolve({ ok: false, reason: `Diagram is too large (limit ${MAX_MERMAID_CHARS} characters).` });
  }
  if (hasUnsafeMermaidStyle(trimmed)) {
    return Promise.resolve({ ok: false, reason: "External CSS references in Mermaid styles are not allowed." });
  }
  const run = async (): Promise<MermaidResult> => {
    if (signal.aborted) return { ok: false, reason: "Diagram was discarded." };
    const id = `herdr-mermaid-${++nextDiagramId}`;
    // アプリの .row などが Mermaid の計測用 `<tspan class="row">` に当たらないよう、
    // style.css の `.mermaid-measure * { all: revert; }` で既定に戻した仮の箱で計測する。
    const sandboxHost = doc.createElement("div");
    sandboxHost.className = "mermaid-measure";
    doc.body.append(sandboxHost);
    try {
      const mermaid = await loadMermaid();
      const { svg } = await mermaid.render(id, trimmed, sandboxHost);
      const safe = sanitizeMermaidSvg(svg, doc);
      if (!safe) return { ok: false, reason: "Diagram SVG couldn't be made safe to show." };
      return { ok: true, svg: safe };
    } catch (error: unknown) {
      return { ok: false, reason: errorReason(error) };
    } finally {
      sandboxHost.remove();
      // 失敗時に Mermaid が一時要素を残していれば片付ける。
      doc.getElementById(`d${id}`)?.remove();
    }
  };
  const task = renderQueue.then(run, run);
  renderQueue = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
}

/**
 * Mermaid が返した SVG を DOMPurify の SVG プロファイルで無害化し、`doc` に取り込んだ `<svg>` を返す。
 * 図の中のリンク（`<a>`）・`<script>`・`<foreignObject>`・`on*` 属性・外への参照をすべて落とす。
 */
export function sanitizeMermaidSvg(source: string, doc: Document): SVGSVGElement | null {
  if (!DOMPurify.isSupported) return null;
  const fragment = DOMPurify.sanitize(source, {
    USE_PROFILES: { svg: true, svgFilters: true },
    FORBID_TAGS: ["script", "foreignObject", "a", "iframe", "object", "embed"],
    ADD_FORBID_CONTENTS: ["script", "foreignObject", "iframe", "object", "embed"],
    ALLOWED_NAMESPACES: [SVG_NAMESPACE],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    // Shadow DOM の中に入れるため、id を書き換えない（#herdr-mermaid-N の <style> と矢印マーカーの url(#...) を保つ）。
    SANITIZE_DOM: true,
    RETURN_DOM_FRAGMENT: true,
  }) as DocumentFragment | null;
  const root = fragment?.firstElementChild;
  if (!root || root.namespaceURI !== SVG_NAMESPACE || root.localName !== "svg") return null;
  scrubMermaidSvg(root);
  return doc.adoptNode(root) as SVGSVGElement;
}

/** 外への参照・イベント属性・危険な `<style>` を落とす。 */
function scrubMermaidSvg(root: Element): void {
  for (const element of [root, ...root.querySelectorAll("*")]) {
    for (const attribute of [...element.attributes]) {
      const lower = attribute.localName.toLowerCase();
      if (lower.startsWith("on")) {
        element.removeAttributeNS(attribute.namespaceURI, attribute.localName);
        continue;
      }
      // href と xlink:href は、同じ SVG の中の参照（#…）だけを残す。
      if (lower === "href") {
        if (!attribute.value.trimStart().startsWith("#")) {
          element.removeAttributeNS(attribute.namespaceURI, attribute.localName);
        }
        continue;
      }
      if (readsOutside(attribute.value)) {
        element.removeAttributeNS(attribute.namespaceURI, attribute.localName);
      }
    }
    if (element.localName === "style" && readsOutside(element.textContent ?? "")) {
      element.remove();
    }
  }
}

const STYLE_LINE = /^\s*(?:classDef|style|linkStyle)\b/i;
/** `%%{init: ...}%%` の指示。`fontFamily` などで、CSS の値になる文字列を渡せる。 */
const DIRECTIVE_OPEN = /^\s*%%\{/;
const DIRECTIVE_CLOSE = /\}%%/;

/**
 * `mermaid.render` が計測のために一時的にライブ DOM へ入れる前に、`style` / `classDef` / `linkStyle` と
 * `%%{...}%%` の指示に、外を読む CSS（`url(https://...)`・`@import`・逃げ文字）が紛れていないかを確かめる。
 */
export function hasUnsafeMermaidStyle(code: string): boolean {
  let inDirective = false;
  for (const line of code.split(/\r?\n/)) {
    const opens = DIRECTIVE_OPEN.test(line);
    if ((inDirective || opens || STYLE_LINE.test(line)) && readsOutside(line)) return true;
    if (opens) inDirective = true;
    if (inDirective && DIRECTIVE_CLOSE.test(line)) inDirective = false;
  }
  return false;
}

/**
 * CSS として読まれる値が、外を読むかもしれない。`url(#…)` だけは同じ SVG の中を指すので通す。
 * CSS の逃げ文字（`\`）は `url(` や `@import` を隠せるため、`\` を含む値も落とす。
 */
export function readsOutside(text: string): boolean {
  if (text.includes("\\") || /@import/i.test(text)) return true;
  return [...text.matchAll(/url\(/gi)].some((match) => !/^\s*["']?#/.test(text.slice(match.index + 4)));
}

function errorReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const firstLine = message.split(/\r?\n/, 1)[0]?.trim() ?? "";
  return firstLine || "Couldn't draw this Mermaid diagram.";
}
