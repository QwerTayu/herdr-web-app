import { useLayoutEffect, useRef } from "preact/hooks";
import type { Pane } from "../pane.ts";

/** 指で使う端末では、ソフトキーボードが勝手に出ないように、人が端末を押すまでフォーカスしない。 */
export const focusesTerminal = () => !matchMedia("(any-pointer: coarse)").matches;

/**
 * その欄にソフトキーボードが出ているか。端末の欄は、帯のキーボードのボタンで許されるまで `inputMode` が
 * `none` で、フォーカスされてもキーボードが出ない（`Screen.focus`）。
 */
export const isTyping = (target: EventTarget | null) => target instanceof HTMLTextAreaElement && target.inputMode !== "none";

/** ボタンを押しても端末からフォーカスを移さない。移ると、ソフトキーボードが閉じる。 */
export const keepFocus = (event: Event) => event.preventDefault();

/** 中で止まるフォーカスの行き先。 */
const STOPS = "button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href]";

/**
 * 小窓やメニューが開いている間は、フォーカスを中に閉じ込める。抜けると、後ろの端末に移り、
 * 開いたまま打った文字や Esc が端末に届いてしまう。行き先がなければ、器そのものに戻す。
 * 描かれていない要素（`hidden` のファイルの欄など）は、フォーカスを受けないので飛ばす。
 */
export function trapTab(root: HTMLElement | null, event: KeyboardEvent): void {
  if (event.key !== "Tab" || !root) return;
  event.preventDefault();
  const stops = [...root.querySelectorAll<HTMLElement>(STOPS)].filter((stop) => stop.getClientRects().length > 0);
  if (stops.length === 0) return root.focus({ preventScroll: true });
  const at = stops.indexOf(document.activeElement as HTMLElement);
  const next = event.shiftKey ? (at < 0 ? stops.length - 1 : at - 1) : at + 1;
  stops[(next + stops.length) % stops.length]?.focus();
}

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
