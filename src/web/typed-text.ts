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
    /** アクセントなどのキーを押した。true の間、次のキーを送らずに、文字が入るのを待つ。 */
    _unprocessedDeadKey: boolean;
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

/**
 * 開いた xterm の入力欄に入った文字を、xterm の代わりに、打ったものとして送る。
 * 返した関数は、帯のキーのように、入力欄を通さずに端末に打ったときに呼ぶ。入力欄に残る文字は、もう端末の終わりにない。
 */
export function takeTypedText(xterm: Xterm, element: HTMLElement, field: HTMLTextAreaElement): () => void {
  const core = (xterm as unknown as XtermInternals)._core;
  let edit: Edit | null = null;
  /** 入力欄の終わりの、端末の終わりにも打ってある文字。この中が書き換わったら、端末でも打ち直す。 */
  let shared = "";

  const start = (composing: boolean) => {
    const { value, selectionStart, selectionEnd } = field;
    // 前と同じ所を選び直すと、onSelectionChange は来ない。
    if (xterm.hasSelection() || !value.endsWith(shared)) shared = "";
    // 選ばれている文字は、打つと置き換わる。端末の終わりにあるとは限らなければ、初めからないものとして比べる。
    const replaces = selectionStart < value.length - shared.length;
    edit = { before: replaces ? value.slice(0, selectionStart) + value.slice(selectionEnd) : value, composing };
  };
  const finish = ({ before }: Edit) => {
    edit = null;
    core._unprocessedDeadKey = false;
    const { removed, inserted, tail } = difference([...before], [...field.value]);
    const known = before.endsWith(shared) ? [...shared] : [];
    const back = removed + tail.length;
    // 途中に入っただけなら、入れた文字だけを打つ。端末のカーソルは、いつも終わりにある。
    const retypes = back <= known.length && (removed > 0 || tail.length === 0);
    const typed = (retypes ? [...inserted, ...tail] : inserted).join("");
    const text = (retypes ? DELETE.repeat(back) : "") + typed;
    if (!text) return;
    // この中で選択が外れ、shared は空になる。
    xterm.input(text.replaceAll("\n", "\r"));
    if (retypes) shared = known.slice(0, known.length - back).join("") + typed;
    else shared = tail.length > 0 ? "" : typed;
    // Enter の前は、もう打ち直せない。
    shared = shared.slice(shared.lastIndexOf("\n") + 1);
  };
  // 端末の文字を選ぶと、xterm は、それを入力欄に置いて選ぶことがある。Cmd+A では、入力欄の中身もすべて選ばれる。
  xterm.onSelectionChange(() => {
    shared = "";
  });

  // 入力欄より先に受け取る。
  const listen = <Type extends keyof HTMLElementEventMap>(type: Type, listener: (event: HTMLElementEventMap[Type]) => void) =>
    element.addEventListener(type, listener, { capture: true });
  listen("compositionstart", () => start(true));
  listen("beforeinput", (event) => {
    // 変換中に xterm が入力欄を書き換えると、Chrome は、compositionend を起こさずに変換をやめる。
    if (!edit?.composing || !event.isComposing) start(false);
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
  xterm.onKey(({ domEvent }) => {
    shared = "";
    // xterm が keypress で送った文字（大文字など）を、入力欄にも入れない。
    domEvent.preventDefault();
  });
  // xterm は charCode の 1 文字だけを送るので、iPhone の「❤️」などが欠ける。入力欄に入れて受け取る。
  listen("keypress", (event) => {
    if (event.key !== String.fromCharCode(event.charCode)) event.stopPropagation();
  });

  const blur = core._handleTextAreaBlur;
  // iPad の Safari は、フォーカスが離れても変換をやめない。欄を空にすると、変換中の文字も、次のキーも消えるので、
  // 変換中は、xterm に別のものを空にさせる。
  core._handleTextAreaBlur = () => blur.call(edit?.composing ? Object.create(core, { textarea: { value: {} } }) : core);
  const helper = core._compositionHelper;
  helper._coreService = { triggerDataEvent() {} };
  const keydown = helper.keydown.bind(helper);
  // 変換中のキーは、どれも IME のもの。xterm は、番号が 229 でなければ端末に送る。
  helper.keydown = (event) => !event.isComposing && keydown(event);
  return () => {
    shared = "";
  };
}

type Difference = { readonly removed: number; readonly inserted: readonly string[]; readonly tail: readonly string[] };

/** `before` の 1 か所を書き換えて `after` にしたときの、消えた文字の数と、入った文字と、その後ろの変わらない文字。 */
function difference(before: readonly string[], after: readonly string[]): Difference {
  const shorter = Math.min(before.length, after.length);
  let head = 0;
  while (head < shorter && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < shorter - head && before.at(-1 - tail) === after.at(-1 - tail)) tail++;
  const end = after.length - tail;
  return { removed: before.length - head - tail, inserted: after.slice(head, end), tail: after.slice(end) };
}
