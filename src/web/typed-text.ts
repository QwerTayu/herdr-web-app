// IME・絵文字の一覧・音声入力の文字は、キーではなく、xterm の隠れた入力欄に入る。
// xterm はそれを 3 つの所（compositionend のあと、番号 229 の keydown のあと、insertText の input）で送り、
// どこが送るかを、イベントの順番から決める。順番はブラウザと IME で違うので、同じ文字を 2 度送ったり、落としたりする。
//
// ここでは、入力欄の中身だけを見る。文字が入り始める前と、決まったあとを比べて、増えた分を、決まったその場で 1 度だけ送る。
import type { Terminal as Xterm } from "@xterm/xterm";

/**
 * 公開の API では替えられない、xterm の中の動き。
 * package.json で版を固定し、tools/dev-bridge/ime.test.ts で確かめる。
 */
type XtermInternals = {
  readonly _core: {
    /** フォーカスが離れたときに、入力欄を空にし、カーソルの形を変える。 */
    _handleTextAreaBlur(): void;
    /** 変換中の文字を見せ、決まった文字を送る。 */
    readonly _compositionHelper: {
      _coreService: { triggerDataEvent(data: string, byUser: boolean): void };
      /** false を返すと、xterm はそのキーを何もせずに捨てる。 */
      keydown(event: KeyboardEvent): boolean;
    };
  };
};

/** 入力欄に文字が入り始めてから、決まるまで。`before` は、入り始める前の中身。 */
type Edit = { readonly before: string; readonly composing: boolean };

/** 人が打ったのではない変わり方。 */
const NOT_TYPED = /^(history|deleteBy|insertFrom(Paste|Drop|Yank))/;

const DELETE = "\x7f";

/** 開いた xterm の入力欄に入った文字を、xterm の代わりに、打ったものとして送る。 */
export function takeTypedText(xterm: Xterm, element: HTMLElement, field: HTMLTextAreaElement): void {
  let edit: Edit | null = null;
  /** 最後に送ったあとの中身。そのあとに、人が打つほかのことで変わったかもしれなければ null。 */
  let sent: string | null = "";

  const start = (composing: boolean) => {
    const { value, selectionStart, selectionEnd } = field;
    // 前と同じ所を選び直すと、onSelectionChange は来ない。
    if (xterm.hasSelection()) sent = null;
    // 選ばれている文字は、打つと置き換わる。端末に打ったものとは限らなければ、初めからないものとして比べる。
    edit = { before: sent === null ? value.slice(0, selectionStart) + value.slice(selectionEnd) : value, composing };
  };
  const finish = ({ before }: Edit) => {
    edit = null;
    const after = field.value;
    const { removed, inserted } = difference([...before], [...after]);
    const text = (before === sent ? DELETE.repeat(removed) : "") + inserted;
    if (!text) return;
    // この中で選択が外れ、sent は null になる。
    xterm.input(text);
    sent = after;
  };
  // 端末の文字を選ぶと、xterm は、それを入力欄に置いて選ぶことがある。Cmd+A では、入力欄の中身もすべて選ばれる。
  xterm.onSelectionChange(() => {
    sent = null;
  });

  // 入力欄より先に受け取る。
  const listen = <Type extends keyof HTMLElementEventMap>(type: Type, listener: (event: HTMLElementEventMap[Type]) => void) =>
    element.addEventListener(type, listener, { capture: true });
  listen("compositionstart", () => start(true));
  listen("beforeinput", () => {
    if (!edit?.composing) start(false);
  });
  listen("input", (event) => {
    // xterm に見せると、xterm も送る。
    event.stopPropagation();
    if (edit && !edit.composing && !NOT_TYPED.test((event as InputEvent).inputType)) finish(edit);
  });
  // iPad の外付けキーボードでライブ変換を使うと、Safari は、決まったあとに、変換していないのにもう 1 度 compositionend を送る。
  listen("compositionend", () => {
    if (edit?.composing) finish(edit);
  });
  // xterm が keypress で送った文字（大文字など）を、入力欄にも入れない。
  xterm.onKey(({ domEvent }) => domEvent.preventDefault());
  // xterm は charCode の 1 文字だけを送るので、iPhone の「❤️」などが欠ける。入力欄に入れて受け取る。
  listen("keypress", (event) => {
    if (event.key !== String.fromCharCode(event.charCode)) event.stopPropagation();
  });

  const core = (xterm as unknown as XtermInternals)._core;
  const blur = core._handleTextAreaBlur;
  // iPad の Safari は、フォーカスが離れても変換をやめない。欄を空にすると、変換中の文字も、次のキーも消えるので、
  // 変換中は、xterm に別のものを空にさせる。
  core._handleTextAreaBlur = () => blur.call(edit?.composing ? Object.create(core, { textarea: { value: {} } }) : core);
  const helper = core._compositionHelper;
  helper._coreService = { triggerDataEvent() {} };
  const keydown = helper.keydown.bind(helper);
  // 変換中のキーは、どれも IME のもの。xterm は、番号が 229 でなければ端末に送る。
  helper.keydown = (event) => !event.isComposing && keydown(event);
}

/** `before` の 1 か所を書き換えて `after` にしたときの、消えた文字の数と、入った文字。 */
function difference(before: readonly string[], after: readonly string[]): { removed: number; inserted: string } {
  const shorter = Math.min(before.length, after.length);
  let head = 0;
  while (head < shorter && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < shorter - head && before.at(-1 - tail) === after.at(-1 - tail)) tail++;
  return { removed: before.length - head - tail, inserted: after.slice(head, after.length - tail).join("") };
}
