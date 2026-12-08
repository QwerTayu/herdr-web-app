// 端末のそばに置くファイルの名前と、貼り付けるパス。貼り付けた文字が、一緒に届いたファイルの名前かどうか。
// パスはシェルやプログラムに貼り付くので、どんな名前のファイルを渡されても、貼り付けただけで何かが動いてはならない。

/** ファイルの名前の長さ。どの文字も 1 バイト。core が番号を足しても、多くのファイルシステムの上限（255 バイト）に収まる。 */
const MAX_LENGTH = 100;

/** 名前の終わりの `.pdf` や `.tar.gz`。 */
const EXTENSION = /(\.[A-Za-z0-9]{1,10}){1,2}$/;

/** `20261204-134501` */
export function stampOf(now: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  return `${date}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

/**
 * 元の名前から、英数字と `.`・`_`・`-` だけを残す。ほかの文字は、続いていても 1 つの `_` にする。
 * 日本語を残さないのは、core が 1 文字ずつ `_` に変えて、`___.pdf` のような名前で置くため。
 */
export function safeName(original: string, now: Date): string {
  const plain = original
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[^A-Za-z0-9._-]+/g, "_");
  const extension = EXTENSION.exec(plain)?.[0] ?? "";
  const stem = plain
    .slice(0, plain.length - extension.length)
    .replace(/^[._-]+/, "")
    .slice(0, MAX_LENGTH - extension.length)
    .replace(/[._-]+$/, "");
  return (stem || `file-${stampOf(now)}`) + extension;
}

/**
 * どの行も、`names` のどれかの名前か、そこまでのパスか、file:// の URL か。
 * Finder は、コピーしたファイルの名前を文字としても入れる。Linux には、パスか URL を入れるものがある。
 */
export function listsFiles(text: string, names: readonly string[]): boolean {
  // Finder は、名前の中の : を / と見せる。名前の「が」が、1 文字か、「か」と濁点かは、アプリで違う。
  const plain = (path: string) => `/${path.normalize("NFC").replace(/[:\\]/g, "/")}`;
  const ends = names.map(plain);
  const lines = text.replace(/[\r\n]+$/, "").split(/\r\n|\r|\n/);
  const paths = lines.map((line) => [plain(line), plain(decodeFileUrl(line))]);
  const isFor = (path: readonly string[], end: string) => path.some((form) => form.endsWith(end));
  return paths.every((path) => ends.some((end) => isFor(path, end))) && ends.every((end) => paths.some((path) => isFor(path, end)));
}

function decodeFileUrl(line: string): string {
  if (!/^file:/i.test(line)) return line;
  try {
    return decodeURIComponent(line);
  } catch {
    return line;
  }
}

/**
 * 端末に貼り付ける形のパス。シェルでも 1 つの引数になる。続けて打てるように空白で終え、Enter は付けない。
 * 引用の決まりは herdr-app と同じ。
 */
export function pathToPaste(path: string): string {
  // 貼り付けの印を頼んでいないプログラムには、改行が Enter として届く。引用しても防げない。
  if (path === "" || /\p{Cc}/u.test(path)) throw new Error("The path of the saved file has characters that can't be pasted.");
  const plain = /^[A-Za-z0-9/._+@%,-]+$/.test(path);
  return `${plain ? path : `'${path.replaceAll("'", "'\\''")}'`} `;
}
