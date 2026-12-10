import { type Readable, Store } from "./store.ts";
import { focusesTerminal, isTyping } from "./ui/focus.ts";

/** 画面の高さとの差がこれより大きければ、ソフトキーボードが出ている。アドレスバーの伸び縮みはこれより小さい。 */
const KEYBOARD_MIN_PX = 150;

/**
 * 見えている範囲に合わせて、`--view-top` と `--view-height` を付ける。
 * iPhone の Safari は、ソフトキーボードが出てもページの大きさを変えず、上にずらして見せる。
 */
export function followVisualViewport(root: HTMLElement): void {
  const viewport = window.visualViewport;
  if (!viewport) return;
  const update = () => {
    // 指で拡大している間は、拡大した範囲に合わせない。
    if (viewport.scale > 1.01) return;
    root.style.setProperty("--view-top", `${viewport.offsetTop}px`);
    root.style.setProperty("--view-height", `${viewport.height}px`);
    const shown = root.clientHeight - viewport.height > KEYBOARD_MIN_PX;
    const hidden = root.classList.contains("keyboard") && !shown;
    root.classList.toggle("keyboard", shown);
    if (hidden) leaveTyping();
  };
  viewport.addEventListener("resize", update);
  viewport.addEventListener("scroll", update);
  // コントロールセンターや別のアプリから戻ると、iPhone はキーボードを出し直さないが、欄のフォーカスは残す。
  // PC では、タブを替えて戻ったら、そのまま打てるように残す。
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden" && !focusesTerminal()) leaveTyping();
  });
  update();
}

/**
 * ソフトキーボードが、欄のフォーカスを残したまま消えたら、欄も離す。残すと、帯のキーボードのボタンが
 * 出ていると思ってしまい、1 度目の押しでしまう側に回って、キーボードが出ない。
 */
function leaveTyping(): void {
  const { activeElement } = document;
  if (isTyping(activeElement)) (activeElement as HTMLElement).blur();
}

/** iPad と PC。横向きの iPhone は高さが足りないので、一覧と端末を並べず、端末も 1 つずつ見せる。style.css と同じ値。 */
export function followWidth(): Readable<boolean> {
  const query = matchMedia("(min-width: 700px) and (min-height: 500px)");
  const wide = new Store(query.matches);
  query.addEventListener("change", () => wide.set(query.matches));
  return wide;
}
