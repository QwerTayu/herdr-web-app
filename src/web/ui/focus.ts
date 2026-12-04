/** 指で使う端末では、ソフトキーボードが勝手に出ないように、人が端末を押すまでフォーカスしない。 */
export const focusesTerminal = () => !matchMedia("(any-pointer: coarse)").matches;

/** ボタンを押しても端末からフォーカスを移さない。移ると、ソフトキーボードが閉じる。 */
export const keepFocus = (event: Event) => event.preventDefault();
