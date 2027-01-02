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
  let top: number | undefined;
  let height: number | undefined;
  let keyboard = root.classList.contains("keyboard");
  const update = (settled: boolean) => {
    if (viewport.scale > 1.01) return;
    if (top !== viewport.offsetTop) {
      top = viewport.offsetTop;
      root.style.setProperty("--view-top", `${top}px`);
    }
    if (height !== viewport.height) {
      height = viewport.height;
      root.style.setProperty("--view-height", `${height}px`);
    }
    const shown = root.clientHeight - height > KEYBOARD_MIN_PX;
    // 回転途中に一度だけ画面全体の高さが返っても、入力を止めない。
    if (keyboard === shown || (!shown && !settled)) return;
    keyboard = shown;
    root.classList.toggle("keyboard", shown);
    if (!shown) leaveTyping();
  };
  let timers: number[] = [];
  const measure = () => {
    for (const timer of timers) clearTimeout(timer);
    timers = [100, 350, 600, 1000, 1500].map((ms) => setTimeout(() => update(ms === 1500), ms));
    update(false);
  };
  viewport.addEventListener("resize", measure);
  viewport.addEventListener("scroll", measure);
  for (const event of ["orientationchange", "resize", "pageshow"]) window.addEventListener(event, measure);
  window.screen?.orientation?.addEventListener("change", measure);
  document.addEventListener("focusin", measure);
  document.addEventListener("focusout", measure);
  // コントロールセンターや別のアプリから戻ると、iPhone はキーボードを出し直さないが、欄のフォーカスは残す。
  // PC では、タブを替えて戻ったら、そのまま打てるように残す。
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden" && !focusesTerminal()) leaveTyping();
  });
  measure();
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
