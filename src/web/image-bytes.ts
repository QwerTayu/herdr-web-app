import { FileError } from "../protocol/index.ts";

// 読んだバイト列を、画面に出す画像の blob にする。
// 種類は、名前ではなく中身の先頭のバイトで決める。`.png` と名乗る HTML を image/png の blob にすると、
// 名乗りと中身が食い違ったまま画面に渡る。どの形にも合わなければ、blob を作らずに断る。
// SVG は、blob にする前に無害化する。<img> の中ではスクリプトは動かないが、人が画像を新しいタブで
// 開くと、画面と同じ origin の文書になり、守りが CSP の受け継ぎだけになる。

const SVG_TYPE = "image/svg+xml";
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

/**
 * 先頭のバイトで見分ける形。1 文字 1 バイトに直した先頭 32 バイトと比べる。
 * TIFF・HEIC のように、このブラウザでは描けない形も、画像としては見分ける（描けないことは <img> が伝える）。
 */
const SIGNATURES: readonly (readonly [RegExp, string])[] = [
  [/^\x89PNG\r\n\x1a\n/, "image/png"],
  [/^\xff\xd8\xff/, "image/jpeg"],
  [/^GIF8[79]a/, "image/gif"],
  [/^RIFF[\s\S]{4}WEBP/, "image/webp"],
  // ISO BMFF。初めの 4 バイトは箱の長さで、そのあとに ftyp と、どの形かを表す 4 文字が続く。
  [/^[\s\S]{4}ftyp(?:avif|avis)/, "image/avif"],
  [/^[\s\S]{4}ftyp(?:hei[cxms]|hev[cxms]|mif1|msf1)/, "image/heic"],
  // BM のあとに、ファイルの大きさと絵の位置が続く、14 バイトの頭。
  [/^BM[\s\S]{12}/, "image/bmp"],
  // 0 0 1 0 のあとに、入っている絵の枚数が続く。
  [/^\x00\x00\x01\x00[\s\S]{2}/, "image/x-icon"],
  [/^(?:II\x2a\x00|MM\x00\x2a)/, "image/tiff"],
];

/** 先頭の BOM・空白・XML 宣言・DOCTYPE・コメントのあとに <svg> が来る文書。 */
const SVG_HEAD =
  /^﻿?\s*(?:<\?xml[\s\S]*?\?>\s*|<!DOCTYPE[^[>]*(?:\[[\s\S]*?\])?[^>]*>\s*|<!--[\s\S]*?-->\s*)*<svg[\s>/]/i;
/** SVG かどうかを見るために、文字として読む長さ。 */
const SVG_HEAD_BYTES = 1024;

/** 中身から見分けた画像の MIME 型。どの形にも合わなければ null。名前は見ない。 */
export function imageTypeOf(bytes: Uint8Array): string | null {
  const head = String.fromCharCode(...bytes.subarray(0, 32));
  for (const [signature, type] of SIGNATURES) {
    if (signature.test(head)) return type;
  }
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, SVG_HEAD_BYTES));
  return SVG_HEAD.test(text) ? SVG_TYPE : null;
}

/**
 * 画面に出す画像の blob。画像でなければ FileError("notImage")、SVG を無害にできなければ
 * FileError("unsafeSvg")。どちらも、読めなかったものとして画面がわけを出す。
 */
export async function imageBlobOf(bytes: Uint8Array<ArrayBuffer>): Promise<Blob> {
  const type = imageTypeOf(bytes);
  if (type === null) throw new FileError("notImage");
  if (type !== SVG_TYPE) return new Blob([bytes], { type });
  const safe = await safeSvgOf(new TextDecoder("utf-8", { fatal: false }).decode(bytes));
  if (safe === null) throw new FileError("unsafeSvg");
  return new Blob([safe], { type });
}

/**
 * 描くだけに削った SVG の文書。削れなければ null。
 * DOMPurify の svg のプロファイルだけを許し、そのうえで、外を読む参照を落とす。
 * DOMPurify は DOM のあるところでしか動かない。ないところ（Node など）では、無害にできないので null にする。
 */
async function safeSvgOf(source: string): Promise<string | null> {
  const { default: DOMPurify } = await import("dompurify");
  if (!DOMPurify.isSupported) return null;
  const fragment = DOMPurify.sanitize(source, {
    USE_PROFILES: { svg: true, svgFilters: true },
    // script と foreignObject は svg のプロファイルにも入っていないが、はっきり落としておく。
    FORBID_TAGS: ["script", "foreignObject"],
    ALLOWED_NAMESPACES: [SVG_NAMESPACE],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    SANITIZE_DOM: true,
    SANITIZE_NAMED_PROPS: true,
    RETURN_DOM_FRAGMENT: true,
  }) as DocumentFragment | null;
  const root = fragment?.firstElementChild;
  // 中身が SVG でなくなった（壊れた SVG や、削って何も残らなかったもの）。
  if (!root || root.namespaceURI !== SVG_NAMESPACE || root.localName !== "svg") return null;
  dropOutsideReferences(root);
  // 外に出すのは、この文書 1 つ。XMLSerializer が、根に xmlns を付け直す。
  return new XMLSerializer().serializeToString(root);
}

/** 外を読む参照を落とす。DOMPurify は http や https のリンクを残すので、ここで落とす。 */
function dropOutsideReferences(root: Element): void {
  for (const element of [root, ...root.querySelectorAll("*")]) {
    for (const attribute of [...element.attributes]) {
      // href と xlink:href は、同じ文書の中（#…）だけにする。use の外部参照も、これで残らない。
      const keeps = attribute.localName === "href" ? attribute.value.trimStart().startsWith("#") : !readsOutside(attribute.value);
      if (!keeps) element.removeAttributeNS(attribute.namespaceURI, attribute.localName);
    }
    if (element.localName === "style" && readsOutside(element.textContent ?? "")) element.remove();
  }
}

/**
 * CSS として読まれる値が、外を読むかもしれない。`url(#…)` だけは読まない。
 * CSS の逃げ文字（`\`）は `url(` を隠せるので、`url(` が見えなくても、`\` を含む値は外を読むものとして扱う。
 */
function readsOutside(text: string): boolean {
  if (text.includes("\\") || /@import/i.test(text)) return true;
  return [...text.matchAll(/url\(/gi)].some((match) => !/^\s*["']?#/.test(text.slice(match.index + 4)));
}
