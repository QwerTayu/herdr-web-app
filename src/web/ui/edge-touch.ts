/**
 * iPhone の Safari は、画面の左端から始まった指で、前のページ（端末の一覧）に戻る。
 * シミュレーターでは端の 1 ピクセルから始めたときだけ戻ったが、指は太いので広く取る。
 */
const EDGE_PX = 20;
/** これだけ横に動いたら、めくる。 */
const TURN_PX = 30;

/** 左端から始まった指を、Safari に渡さない。渡さないと、めくることも押すこともされないので、代わりにする。 */
export function takeEdgeTouch(event: TouchEvent, pages: HTMLElement): void {
  const { target, touches } = event;
  const start = touches[0];
  if (!start || touches.length > 1 || start.clientX >= EDGE_PX || !(target instanceof Element)) return;
  // めくれている途中の指は、もうブラウザのもの。
  if (!event.cancelable) return;
  event.preventDefault();

  const finger = new AbortController();
  // 指が動いても、知らせは触れ始めた要素に届く。
  const on = (type: "touchmove" | "touchend" | "touchcancel", listener: (touch: Touch) => void) =>
    target.addEventListener(type, (event) => listener((event as TouchEvent).changedTouches[0] ?? start), { signal: finger.signal });
  on("touchmove", ({ clientX }) => {
    const moved = clientX - start.clientX;
    if (Math.abs(moved) < TURN_PX) return;
    finger.abort();
    pages.scrollBy({ left: moved > 0 ? -pages.clientWidth : pages.clientWidth });
  });
  on("touchend", ({ clientX, clientY }) => {
    finger.abort();
    const button = target.closest("button");
    if (button?.contains(document.elementFromPoint(clientX, clientY))) button.click();
  });
  on("touchcancel", () => finger.abort());
}
