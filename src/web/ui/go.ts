import { options } from "preact";
import type { Panes } from "../panes.ts";
import { focusesTerminal, isTyping } from "./focus.ts";

/** 人が端末やタブを選んだ。選んだものを開いて、続けて打てるようにする。 */
export type Go = (choose: () => void) => void;

/**
 * 端末か入力欄に打っているところで替えたら、替えた先の同じほうにフォーカスする。指で使う端末では、ソフトキーボードが
 * 出たままになる。打っていなければ、出さない。
 */
export function goIn(panes: Panes): Go {
  return (choose) => {
    const focused = document.activeElement;
    const wasWriting = Boolean(focused?.closest(".write"));
    const wasInTerminal = Boolean(focused?.closest(".xterm"));
    // 替える前にキーボードが出ていたときだけ、替えた先でも出す。
    const wasTyping = wasInTerminal && isTyping(focused);
    // iPhone の Safari は、押したその場でフォーカスしないと、キーボードをしまう。
    drawNow(choose);
    if (wasWriting) document.querySelector<HTMLElement>(".write textarea")?.focus();
    else if (wasInTerminal || focusesTerminal()) panes.active?.focus(wasTyping);
  };
}

/** `act` で変わったものを、戻る前に描く。 */
function drawNow(act: () => void): void {
  const later = options.debounceRendering;
  let draw: (() => void) | undefined;
  options.debounceRendering = (render) => {
    draw = render;
  };
  try {
    act();
    draw?.();
  } finally {
    if (later) options.debounceRendering = later;
    else delete options.debounceRendering;
  }
}
