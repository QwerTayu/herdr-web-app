/** 帯のボタンのうち、文字ではないもの。 */
export type NamedKey = "esc" | "tab" | "up" | "down" | "right" | "left";

const ARROW = { up: "A", down: "B", right: "C", left: "D" } as const;

/** `applicationCursor` は、プログラムが矢印の別の形（DECCKM）を頼んでいるとき。 */
export function encodeKey(key: NamedKey, ctrl: boolean, applicationCursor: boolean): string {
  if (key === "esc") return "\x1b";
  if (key === "tab") return "\t";
  if (ctrl) return `\x1b[1;5${ARROW[key]}`;
  return `\x1b${applicationCursor ? "O" : "["}${ARROW[key]}`;
}

/** Ctrl と 1 文字を合わせた制御文字。合わせられる文字でなければ null。 */
export function controlCharacter(character: string): string | null {
  if (character === " ") return "\0";
  if (character === "?") return "\x7f";
  // 多くの端末が、Ctrl+_ と同じものを送る。エディターの「元に戻す」や「コメントにする」に使われる。
  if (character === "/" || character === "-") return "\x1f";
  return /^[@-_a-z]$/.test(character) ? String.fromCharCode(character.charCodeAt(0) & 0x1f) : null;
}

/**
 * 貼り付けるバイト列。`bracketed` は、プログラムが貼り付けの印（bracketed paste）を頼んでいるとき。
 * ESC は落とす。貼り付けの中の文字で印を終わらせて、続きを打鍵に見せることができてしまうため。
 */
export function encodePaste(text: string, bracketed: boolean): string {
  const body = text.replaceAll("\x1b", "").replace(/\r?\n/g, "\r");
  return bracketed ? `\x1b[200~${body}\x1b[201~` : body;
}
