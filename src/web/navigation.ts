/** 開いている端末。ブラウザの履歴に残すので、「戻る」で一覧に戻り、再読み込みでは同じ端末に戻る。 */
export type Place = { readonly machine: string; readonly address: string };

export function currentPlace(): Place | null {
  const state: unknown = history.state;
  if (typeof state !== "object" || state === null || !("machine" in state) || !("address" in state)) return null;
  const { machine, address } = state;
  return typeof machine === "string" && typeof address === "string" ? { machine, address } : null;
}

/** 端末から端末へ移るときは履歴を増やさず、「戻る」1 回で一覧に戻れるようにする。 */
export function goTo(place: Place): void {
  if (currentPlace()) history.replaceState(place, "");
  else history.pushState(place, "");
}

export function goToList(): void {
  if (currentPlace()) history.back();
}

/** 履歴にある端末をもう開けないとき、今の場所を一覧にする。 */
export function forgetPlace(): void {
  history.replaceState(null, "");
}
