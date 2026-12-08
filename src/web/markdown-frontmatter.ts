// 依存ゼロの frontmatter 判定と、Markdown / Mermaid / Marp の上限定数。
// メインの塊に markdown-it や Marp・Mermaid を引き込まずに、入口から参照できるように分離している。

export type ParsedFrontmatter = {
  readonly frontmatter: string | null;
  readonly body: string;
};

/** 1 つの Markdown 文書で描く Mermaid の図の上限。これより後は、コードのまま出す。 */
export const MAX_MERMAID_DIAGRAMS = 30;
/** 1 つの Mermaid の図の文字数の上限。極端に大きな図でページを止めない。 */
export const MAX_MERMAID_CHARS = 50_000;
/** 1 つの Marp 文書で描くスライドの枚数の上限。 */
export const MAX_MARP_SLIDES = 200;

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

/** 先頭の frontmatter に `marp: true` があれば Marp のスライドとして扱う。本文途中の `---` や `marp: true` は見ない。 */
export function isMarpMarkdown(source: string): boolean {
  const { frontmatter } = splitFrontmatter(source);
  return frontmatter !== null && /^[ \t]*marp[ \t]*:[ \t]*true[ \t]*(?:#.*)?$/m.test(frontmatter);
}
