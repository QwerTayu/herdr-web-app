export type Arrow = "up" | "down" | "right" | "left";

/** 帯のボタンのうち、文字ではないもの。`backtab` は Shift+Tab。 */
export type NamedKey = Arrow | "esc" | "tab" | "backtab" | "enter" | "shiftEnter" | "backspace" | "pageUp" | "pageDown";

/** キーに付けて押しているもの。 */
export type Modifiers = { readonly ctrl: boolean; readonly alt: boolean };

const ARROWS: Readonly<Record<Arrow, string>> = { up: "A", down: "B", right: "C", left: "D" };

/** `applicationCursor` は、プログラムが矢印の別の形（DECCKM）を頼んでいるとき。 */
export function encodeKey(key: NamedKey, { ctrl, alt }: Modifiers, applicationCursor: boolean): string {
  /** xterm の形で、矢印と PageUp・PageDown に付いた Alt と Ctrl を表す数。 */
  const held = 1 + (alt ? 2 : 0) + (ctrl ? 4 : 0);
  switch (key) {
    case "esc":
      return withAlt("\x1b", alt);
    case "tab":
      return withAlt("\t", alt);
    case "enter":
      return withAlt("\r", alt);
    case "backspace":
      // xterm と同じ。Ctrl を付けると BS、付けなければ DEL。
      return withAlt(ctrl ? "\b" : "\x7f", alt);
    case "shiftEnter":
      // PC の Shift+Enter と同じ。xterm が \r で送る代わりに、Alt+Enter と同じ形にしている（screen.ts）。Alt や Ctrl は付けない。
      return "\x1b\r";
    case "backtab":
      // Alt の付いた形は決まっていない。前に ESC を足すと、Esc を押したと読んで、仕事を止めるプログラムがある。
      return "\x1b[Z";
    case "pageUp":
      return held > 1 ? `\x1b[5;${held}~` : "\x1b[5~";
    case "pageDown":
      return held > 1 ? `\x1b[6;${held}~` : "\x1b[6~";
    default:
      if (held > 1) return `\x1b[1;${held}${ARROWS[key]}`;
      return `\x1b${applicationCursor ? "O" : "["}${ARROWS[key]}`;
  }
}

/**
 * 打った文字に、Ctrl と Alt を付ける。合わせられない Ctrl は付けない。
 * 日本語と、予測変換で 1 度に入った語は、そのまま送る。ESC を前に足すと、Esc を押したと読まれるため。
 */
export function encodeText(text: string, { ctrl, alt }: Modifiers): string {
  if (!/^[\0-\x7f]$/.test(text)) return text;
  return withAlt(ctrl ? (controlCharacter(text) ?? text) : text, alt);
}

const withAlt = (key: string, alt: boolean) => (alt ? `\x1b${key}` : key);

/** Ctrl と 1 文字を合わせた制御文字。合わせられる文字でなければ null。 */
function controlCharacter(character: string): string | null {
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
