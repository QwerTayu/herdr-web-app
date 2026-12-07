/** 開いているもの。ブラウザの履歴に残すので、「戻る」で一覧に戻り、再読み込みでは同じ端末に戻る。 */
export type Selection = {
  /** 選んだマシン。タブの id と端末の住所は、このマシンから見たもの。 */
  readonly machine: string;
  /** どのタブにもない端末なら null。 */
  readonly tab: string | null;
  /** 打つ先。まだ決めていないか、端末のないタブなら null。 */
  readonly address: string | null;
  /** 打つ先がビューアーなら、そのタブの中の場所の id。そのとき `address` は null。 */
  readonly viewer: string | null;
};

/** 最後に見ていたものを残す名前。ページを閉じても残る。 */
const LAST = "herdr-web-app.last";

export function currentSelection(): Selection | null {
  return readSelection(history.state);
}

/** 新しく開いたページなら、前に見ていたものを開く。読み直したページは、見ていた端末か、一覧のまま。 */
export function resumeLast(): void {
  if (history.state !== null) return;
  const last = readStored();
  if (last) goTo(last);
  else history.replaceState(LIST, "");
}

/** 端末から端末へ移るときは履歴を増やさず、「戻る」1 回で一覧に戻れるようにする。 */
export function goTo(selection: Selection): void {
  if (currentSelection()) {
    history.replaceState(selection, "");
  } else {
    history.replaceState(LIST, "");
    history.pushState(selection, "");
  }
  store(selection);
}

export function goToList(): void {
  if (currentSelection()) history.back();
}

/** 履歴にある端末をもう開けないとき、今の場所を一覧にする。 */
export function forgetSelection(): void {
  history.replaceState(LIST, "");
  forgetLast();
}

/** 前に見ていたものを忘れる。 */
export function forgetLast(): void {
  store(null);
}

/** 一覧を見ていた場所。新しく開いたページ（null）と見分ける。 */
const LIST = "list";

function readSelection(value: unknown): Selection | null {
  if (typeof value !== "object" || value === null || !("machine" in value) || typeof value.machine !== "string") return null;
  const tab = "tab" in value && typeof value.tab === "string" ? value.tab : null;
  const address = "address" in value && typeof value.address === "string" ? value.address : null;
  const viewer = tab !== null && address === null && "viewer" in value && typeof value.viewer === "string" ? value.viewer : null;
  return tab === null && address === null ? null : { machine: value.machine, tab, address, viewer };
}

// 設定で記録を禁じたブラウザでは、`localStorage` に触れるだけで例外になる。前に見ていたものに戻れないだけなので、続ける。

function readStored(): Selection | null {
  try {
    return readSelection(JSON.parse(localStorage.getItem(LAST) ?? "null"));
  } catch {
    return null;
  }
}

function store(selection: Selection | null): void {
  try {
    if (selection) localStorage.setItem(LAST, JSON.stringify(selection));
    else localStorage.removeItem(LAST);
  } catch {}
}
