import type { BufferLike } from "../terminal-links.ts";

/**
 * 全角文字（幅 2）と折り返しを模擬する簡易バッファ。
 * `cols` を渡すと、各行をその幅まで空きセルで埋める（折り返した行のセル番号が、本物と同じく続きになる）。
 */
export function makeBuffer(rows: readonly { readonly text: string; readonly wrapped?: boolean }[], cols?: number): BufferLike {
  const lines = rows.map(({ text, wrapped = false }) => {
    const cells: { chars: string; width: number }[] = [];
    for (const ch of text) {
      const wide = /[^\x00-\x7f]/.test(ch);
      cells.push({ chars: ch, width: wide ? 2 : 1 });
      if (wide) cells.push({ chars: "", width: 0 });
    }
    while (cols !== undefined && cells.length < cols) cells.push({ chars: " ", width: 1 });
    return {
      isWrapped: wrapped,
      length: cells.length,
      getCell: (x: number) => {
        const cell = cells[x];
        return cell ? { getChars: () => cell.chars, getWidth: () => cell.width } : undefined;
      },
    };
  });
  return { length: lines.length, getLine: (y: number) => lines[y] };
}
