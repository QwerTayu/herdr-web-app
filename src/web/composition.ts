// iPhone の Safari は、変換中の欄からフォーカスが離れると、15 から 30 ミリ秒ほどあとに、文字を決めるために
// フォーカスをその欄に戻し、戻したままにする。決まる前に欄を空にすると、次に打った文字がどこにも入らなくなる。
// iOS 27 のシミュレーターで確かめた。ほかのブラウザは、離れる前に決める。

type Composition = {
  readonly field: EventTarget | null;
  /** 変換中にフォーカスが離れた先。null は、どこにもフォーカスしない。 */
  goal?: HTMLElement | null;
  /** 決まったあとのことを、待っている人に任せる。 */
  settled?: () => void;
  /** 何度待っても、待った順に先に進む。 */
  finished?: Promise<void>;
};

/** 決まった知らせが来なくても、これだけ待ったら先に進む。 */
const LIMIT_MS = 300;

/** 今の変換。 */
let current: Composition | null = null;

/** 変換中にフォーカスが離れても、離れた先に着くようにする。 */
export function followComposition(): void {
  document.addEventListener("compositionstart", ({ target }) => {
    current = { field: target };
  });
  document.addEventListener("focusout", ({ target, relatedTarget }) => {
    // ほかのアプリに移っただけなら、フォーカスはこの欄に残っている。
    if (current && target === current.field && document.activeElement !== target) current.goal = relatedTarget as HTMLElement | null;
  });
  // 外付けキーボードの iPad は、離れても変換を続け、戻ってから決めることがある。ほかの所を押し直したら、前の行き先には戻さない。
  document.addEventListener(
    "pointerdown",
    ({ target }) => {
      if (!current?.goal?.contains(target as Node)) delete current?.goal;
    },
    { capture: true },
  );
  document.addEventListener("compositionend", () => {
    const ended = current;
    current = null;
    // この知らせの途中で、フォーカスや欄の中身を変えない。
    setTimeout(() => {
      if (!ended) return;
      const { field, goal, settled } = ended;
      if (settled) settled();
      else if (goal !== undefined && document.activeElement === field) goal ? goal.focus() : (field as HTMLElement).blur();
    });
  });
}

/** `field` が変換中なら、`leave` でフォーカスを移して、文字が決まるまで待つ。そのあとのフォーカスは、呼んだ側で決める。 */
export async function finishComposing(field: HTMLElement | null, leave: () => void): Promise<void> {
  const composition = current;
  if (!composition || composition.field !== field) return;
  composition.finished ??= new Promise<void>((resolve) => {
    composition.settled = resolve;
    setTimeout(resolve, LIMIT_MS);
    leave();
  });
  await composition.finished;
}

/** `field` に打っていて変換中なら、文字が決まるのを待って、そうでなければその場で、`act` を呼ぶ。フォーカスは `field` に戻る。 */
export function afterComposing(field: HTMLElement, act: () => void): void {
  // 変換を残したまま離れていたら（外付けキーボードの iPad）、戻さない。
  if (current?.field !== field || !(current.finished || document.activeElement === field)) return act();
  // ほかの欄に移れば、ソフトキーボードは閉じない。16px より小さいと、iPhone の Safari が画面を拡大する。
  const other = document.createElement("textarea");
  other.style.cssText = "position: fixed; top: 0; opacity: 0; font-size: 16px";
  const back = () => {
    field.focus();
    other.remove();
  };
  const leave = () => {
    document.body.append(other);
    other.focus({ preventScroll: true });
    // Chrome は、離れたその場で決める。外付けキーボードの iPad は、離れても決めず、すぐに戻ると決める。
    // その場で戻るか、50 ミリ秒あとに戻ると、決めない。
    if (current?.field === field) setTimeout(back);
    else back();
  };
  void finishComposing(field, leave).then(act);
}
