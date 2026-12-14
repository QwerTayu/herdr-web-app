// HTML のファイルを、`sandbox` の iframe（allow-scripts も allow-same-origin もなし）の `srcdoc` に渡す文書にする。
// iframe の中の文書は、画面の DOM・Cookie・接続に届かず、スクリプトも動かない。そのうえで、中にも CSP を置き、
// 読み込み（相対パスの CSS・画像、外の画像・フォント、文書に埋めた data: の画像・フォント）を全部止める。
// 書いた人の `<style>` と `style` 属性は効く。
// ここで落とすものは二重の守り。落とし損ねても、sandbox と CSP が止める。

/**
 * iframe の中の CSP。画像とフォントは、文書に埋めたもの（data:）も読まない。srcdoc の iframe は画面の CSP
 * （public/_headers）も受け継ぎ、画面の CSP が data: の画像とフォントを止めるので、ここで許しても描けない。
 */
export const HTML_FRAME_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; font-src 'none'; script-src 'none'; connect-src 'none'; frame-src 'none'; object-src 'none'; media-src 'none'; base-uri 'none'; form-action 'none';";

/**
 * 中身ごと落とすもの。スクリプト、ほかの文書を埋めるもの、移動や行き先を変えるもの。template も落とす。
 * DOMParser は template の中身を querySelectorAll に見せず、iframe は `shadowrootmode` の template を shadow root にして描く。
 */
const DROPPED = "script, noscript, iframe, frame, frameset, object, embed, portal, base, meta[http-equiv], link, template";

/** 動きにかかわる属性。`on…` のほかに。 */
const DROPPED_ATTRS: ReadonlySet<string> = new Set(["srcdoc", "formaction", "action", "ping", "srcset"]);

/** `srcdoc` に渡す文書。 */
export function htmlFrameDocument(source: string): string {
  const doc = new DOMParser().parseFromString(source, "text/html");
  for (const element of doc.querySelectorAll(DROPPED)) element.remove();
  for (const element of doc.querySelectorAll("*")) {
    const tag = element.localName.toLowerCase();
    const isLink = tag === "a" || tag === "area";
    for (const attr of [...element.attributes]) {
      const name = attr.localName.toLowerCase();
      // リンクは押せないようにする。iframe が自分を移ろうとすると、画面の CSP に止められ、ブラウザのエラーの画面に置き換わる。
      // 行き先は title で見せる。ページの中の `#…` へのリンクも、移ると同じになるので外す。SVG の xlink:href も同じ。
      const isHref = isLink && name === "href";
      if (isHref) element.setAttribute("title", attr.value);
      if (isHref || name.startsWith("on") || DROPPED_ATTRS.has(name)) element.removeAttributeNS(attr.namespaceURI, attr.localName);
    }
  }
  const csp = doc.createElement("meta");
  csp.setAttribute("http-equiv", "Content-Security-Policy");
  csp.setAttribute("content", HTML_FRAME_CSP);
  doc.head.prepend(csp);
  return `<!doctype html>${doc.documentElement.outerHTML}`;
}
