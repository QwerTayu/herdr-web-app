// プログラムは kitty keyboard protocol で、Ctrl+Enter などをただの Enter と見分けられる形で送るように頼む。xterm.js 6 は、その頼みを読み捨てる。
// https://sw.kovidgoyal.net/kitty/keyboard-protocol/#progressive-enhancement
import type { Terminal as Xterm } from "@xterm/xterm";

/** 頼みの flags のうち、見分けられる形（disambiguate）。ほかの flags には応えないので、`CSI ? u` の問い合わせにも答えない。 */
const DISAMBIGUATE = 1;

/** 積める数。超えたら、仕様どおり古いものから捨てる。kitty と同じ数。 */
const LIMIT = 8;

/** `xterm` に届く頼みを覚える。返した関数は、プログラムが今、見分けられる形を頼んでいるかを答える。 */
export function watchKeyRequests(xterm: Xterm): () => boolean {
  /** 終わりが、今の flags。空なら 0。 */
  const stacks: Record<"normal" | "alternate", number[]> = { normal: [], alternate: [] };
  // xterm は `buffer` を初めて読んだときに作る。画面を捨てたあとに作ると片付かないので、先に読んでおく。
  const { buffer, parser } = xterm;
  const stack = () => stacks[buffer.active.type];
  parser.registerCsiHandler({ prefix: ">", final: "u" }, ([flags]) => {
    if (stack().push(Number(flags)) > LIMIT) stack().shift();
    return true;
  });
  parser.registerCsiHandler({ prefix: "<", final: "u" }, ([count]) => {
    stack().splice(-(Number(count) || 1));
    return true;
  });
  parser.registerCsiHandler({ prefix: "=", final: "u" }, ([param, mode]) => {
    const flags = Number(param);
    const now = stack().pop() ?? 0;
    stack().push(mode === 2 ? now | flags : mode === 3 ? now & ~flags : flags);
    return true;
  });
  // RIS。つなぎ直すときと、別の端末を写すときにも届く。false を返すと、xterm も端末を初めの状態に戻す。
  parser.registerEscHandler({ final: "c" }, () => {
    stacks.normal = [];
    stacks.alternate = [];
    return false;
  });
  return () => ((stack().at(-1) ?? 0) & DISAMBIGUATE) !== 0;
}
