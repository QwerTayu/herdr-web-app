import { useLayoutEffect, useRef } from "preact/hooks";
import type { Pane } from "../pane.ts";

/** 指で使う端末では、ソフトキーボードが勝手に出ないように、人が端末を押すまでフォーカスしない。 */
export const focusesTerminal = () => !matchMedia("(any-pointer: coarse)").matches;

/** ボタンを押しても端末からフォーカスを移さない。移ると、ソフトキーボードが閉じる。 */
export const keepFocus = (event: Event) => event.preventDefault();

/**
 * 知らせの要素に付ける。キーボードで移ったボタンが、押すか、済むかして消えたら、`back` に打てるようにする。
 * 指とマウスでは、初めからフォーカスは端末か入力欄にあるので、動かさない。
 */
export function useFocusBack(back: Pane | null) {
  const notice = useRef<HTMLDivElement>(null);
  const latest = useRef(back);
  latest.current = back;
  const hasFocus = () => notice.current?.contains(document.activeElement) ?? false;
  const hadFocus = hasFocus();
  const goBack = () => {
    latest.current?.focus();
    ignoreHeldKey();
  };
  useLayoutEffect(() => {
    if (hadFocus && !hasFocus()) goBack();
  });
  // 閉じると、知らせの要素ごと消えるものもある。ここは、要素が外れる前に呼ばれる。
  useLayoutEffect(
    () => () => {
      if (hasFocus()) goBack();
    },
    [],
  );
  return notice;
}

/** ボタンを押した Enter を押したままでも、その繰り返しを、移った先の端末に打たない。 */
function ignoreHeldKey(): void {
  const released = new AbortController();
  const options = { capture: true, signal: released.signal };
  addEventListener("keyup", () => released.abort(), options);
  addEventListener(
    "keydown",
    (event) => {
      if (!event.repeat) return released.abort();
      event.preventDefault();
      event.stopPropagation();
    },
    options,
  );
}
